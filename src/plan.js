'use strict';
/**
 * Turns a layout into exact work: which region files of the target world have to
 * be rebuilt, from which chunks, and what the user should know beforehand.
 * Nothing is written here, and regions the layout does not affect never show up.
 *
 * A project, as sent by the browser and stored in project files and backups:
 *
 *   { format: 2,
 *     target: { path },
 *     dims: { "minecraft:overworld": {
 *       policy: "top" | "newest",
 *       layers: [ { id, name, world, ox, oz,          // offsets in chunks, top layer first
 *                   only: null | { "x,z": 1 | mask },  // restrict to these source chunks
 *                   skip: { "x,z": 1 | mask },         // leave out these source chunks
 *                   hidden, newIds: "auto"|true|false } ],
 *       rules: { "x,z": { first: layerId, alone: bool } },  // per destination region
 *       repair: [ "x,z", ... ] } } }
 *
 * The target world itself takes part like any other layer: one whose world is the
 * target and whose offset is zero is "in place". It is added if it is missing.
 */

const fsp = require('fs').promises;
const path = require('path');
const M = require('./mask');
const { regionName } = require('./region');
const { pending } = require('./apply');
const { EXTERNAL_CHUNKS } = require('./compose');
const { WorldError, newDimension, dimLabel, isInUse, OVERWORLD, NETHER, END } = require('./worlds');

const FORMAT = 2;
const EDGE = 58593; // regions further out are beyond the world border
const FAR_LANDS = 4_000_000; // sanity limit for offsets, in chunks
const KEY = /^-?\d{1,8},-?\d{1,8}$/;

// ── Reading a project, trusting nothing ──────────────────────────────────────

function readParts(raw, what) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') throw new WorldError(`The project is damaged (${what}).`);
  const out = new Map();
  for (const [key, v] of Object.entries(raw)) {
    if (!KEY.test(key)) throw new WorldError(`The project is damaged (${what}).`);
    try { out.set(key, v === 1 || v === true ? null : M.decode(v)); } catch { throw new WorldError(`The project is damaged (${what}).`); }
  }
  return out;
}

function readProject(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.dims !== 'object' || !raw.dims) throw new WorldError('This is not a project of this tool.');
  if (raw.format > FORMAT) throw new WorldError('This project was made with a newer version of the tool.');
  if (!raw.target || typeof raw.target.path !== 'string') throw new WorldError('Choose the world to write to first.');
  const dims = new Map();
  for (const [id, d] of Object.entries(raw.dims)) {
    if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(id) || id.includes('..')) throw new WorldError(`Unknown dimension "${id}".`);
    const layers = (Array.isArray(d.layers) ? d.layers : []).map((l) => {
      const ox = Number(l.ox), oz = Number(l.oz);
      if (!Number.isInteger(ox) || !Number.isInteger(oz) || Math.abs(ox) > FAR_LANDS || Math.abs(oz) > FAR_LANDS) throw new WorldError(`The offset of "${l.name}" is not valid.`);
      if (typeof l.world !== 'string' || !l.world) throw new WorldError('A layer has no world.');
      return {
        id: String(l.id), name: String(l.name || 'World').slice(0, 200), world: l.world, ox, oz,
        only: readParts(l.only, 'only'), skip: readParts(l.skip, 'skip') || new Map(),
        hidden: Boolean(l.hidden), newIds: l.newIds === true || l.newIds === false ? l.newIds : 'auto',
      };
    });
    if (new Set(layers.map((l) => l.id)).size !== layers.length) throw new WorldError('The project is damaged (duplicate layers).');
    const rules = new Map(Object.entries(d.rules || {}).filter(([k]) => KEY.test(k)).map(([k, r]) => [k, { first: String(r.first), alone: Boolean(r.alone) }]));
    dims.set(id, { id, layers, rules, policy: d.policy === 'newest' ? 'newest' : 'top', repair: new Set((d.repair || []).filter((k) => KEY.test(k))) });
  }
  return { target: raw.target.path, dims };
}

// ── Planning ─────────────────────────────────────────────────────────────────

/** Small stable number from a string, never zero. */
function saltOf(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h | 1;
}

/** The chunks of one source region this layer contributes, or null for none. */
function allowed(layer, info, key) {
  let mask = info.mask;
  if (layer.only) {
    if (!layer.only.has(key)) return null;
    const m = layer.only.get(key);
    if (m) mask = M.and(mask, m);
  }
  if (layer.skip.has(key)) {
    const m = layer.skip.get(key);
    if (!m) return null;
    mask = M.minus(mask, m);
  }
  return M.isEmpty(mask) ? null : mask;
}

/**
 * @param {object} raw project
 * @param {(path:string) => Promise<object>} getWorld opens (or returns an opened) world
 */
async function buildPlan(raw, getWorld) {
  const project = readProject(raw);
  const target = await getWorld(project.target);
  if ([...target.dims.values()].some((d) => !d.dirs.entities)) {
    throw new WorldError('That is a loose folder of region files. Choose a whole world to write to, so mobs and villages have a place to go.');
  }
  const warnings = [];
  const warn = (level, code, text, extra) => { if (!warnings.some((w) => w.code === code && w.text === text)) warnings.push({ level, code, text, ...extra }); };

  const worlds = new Map([[target.path, target]]);
  for (const d of project.dims.values()) {
    for (const l of d.layers) {
      if (l.hidden) continue;
      let w;
      try { w = await getWorld(l.world); } catch (e) { throw new WorldError(`"${l.name}" cannot be read: ${e.message}`); }
      l.from = w;
      worlds.set(w.path, w);
    }
  }

  const plan = { target, dims: [], conflicts: [], warnings, totals: { write: 0, remove: 0, added: 0, replaced: 0, removed: 0, moved: 0, regionsUntouched: 0, bytes: 0 } };
  const used = new Map(); // world|dim|region -> chunks already placed somewhere

  for (const d of project.dims.values()) {
    const layers = d.layers.filter((l) => !l.hidden);
    const existing = target.dims.get(d.id);
    const tdim = existing || await newDimension(target, d.id);
    for (const l of layers) {
      l.inPlace = l.from.path === target.path && l.ox === 0 && l.oz === 0;
      l.source = l.from.dims.get(d.id) || null;
      if (!l.source) warn('warn', 'missing-dim', `"${l.name}" has no ${dimLabel(d.id)}.`);
    }
    // The world being edited always takes part, below everything else.
    if (existing && !layers.some((l) => l.inPlace && !l.only)) {
      layers.push({ id: 'home', name: target.name, world: target.path, from: target, source: existing, ox: 0, oz: 0, only: null, skip: new Map(), inPlace: true, newIds: false });
    }

    // Where does every layer put its chunks?
    const spots = new Map(); // destination region -> Map(layer -> mask)
    const touched = new Set(d.repair);
    for (const l of [...layers].sort((a, b) => b.inPlace - a.inPlace)) {
      if (!l.source) continue;
      l.allowed = new Map();
      l.duplicate = false;
      for (const [key, info] of l.source.regions) {
        const mask = allowed(l, info, key);
        // Chunks taken away from the world being edited change its files too.
        if (l.inPlace && !l.only && (!mask || M.count(mask) !== info.count)) touched.add(key);
        if (!mask) continue;
        l.allowed.set(key, mask);
        const id = `${l.from.path}|${d.id}|${key}`;
        const before = used.get(id);
        if (before && M.overlap(before, mask)) l.duplicate = true;
        used.set(id, before ? M.or(before, mask) : mask);
        if (l.inPlace) { put(spots, key, l, mask); if (l.only) touched.add(key); continue; }
        for (const [to, m] of M.project(mask, info.x, info.z, l.ox, l.oz)) { put(spots, to, l, m); touched.add(to); }
      }
      for (const key of l.only ? l.only.keys() : []) if (!l.source.regions.has(key)) warn('info', 'missing-region', `Some of the chosen areas of "${l.name}" no longer exist and are left out.`);
    }

    // Areas of the target that go somewhere else, as opposed to being copied.
    const kept = new Map(), leaving = new Map();
    const collect = (into, l) => { for (const [key, m] of l.allowed) into.set(key, into.has(key) ? M.or(into.get(key), m) : m); };
    for (const l of layers) if (l.source && l.inPlace) collect(kept, l);
    for (const l of layers) {
      l.moves = Boolean(l.source) && !l.inPlace && l.from.path === target.path && ![...l.allowed].some(([key, m]) => kept.has(key) && M.overlap(kept.get(key), m));
      if (l.moves) collect(leaving, l);
    }

    const jobs = [];
    for (const key of touched) {
      const [rx, rz] = key.split(',').map(Number);
      const here = spots.get(key) || new Map();
      const old = existing && existing.regions.get(key);
      if (existing && existing.unreadable.includes(regionName(rx, rz))) warn('block', 'locked', `${regionName(rx, rz)} of "${target.name}" would change, but it cannot be opened. Close other programs that use it, or check the permissions of the folder.`);
      const rule = d.rules.get(key);
      const present = layers.filter((l) => here.has(l));

      // Overlaps, whatever was decided about them, so that a decision can be changed.
      // Once nothing overlaps here any more, an old decision has no effect.
      let seen = M.empty(), overlapping = 0;
      for (const l of present) { overlapping += M.overlap(seen, here.get(l)); seen = M.or(seen, here.get(l)); }
      const first = overlapping && rule ? present.find((l) => l.id === rule.first) : undefined;
      // Pieces of the target that were cut out but not moved belong to it.
      const chosen = (l) => l === first || (first.inPlace && l.inPlace);
      const order = !first ? present : rule.alone ? present.filter(chosen) : [...present.filter(chosen), ...present.filter((l) => !chosen(l))];
      if (!order.length && !old) continue;
      if (Math.abs(rx) > EDGE || Math.abs(rz) > EDGE) warn('block', 'too-far', 'Part of the layout lies beyond the world border, 30 million blocks from the centre. Move it closer.');

      // What becomes of the chunks that are there now, and where do the others come from?
      const byTime = d.policy === 'newest' && !first && overlapping;
      let covered = M.empty(), stays = M.empty(), arrives = M.empty();
      for (const [l, m] of byTime ? await newestWins(order, here, rx, rz) : topWins(order, here)) {
        covered = M.or(covered, m);
        if (l.inPlace) stays = M.or(stays, m); else if (l.moves) arrives = M.or(arrives, m);
      }
      const t = plan.totals;
      const now = old ? old.mask : M.empty();
      const lost = M.minus(M.minus(now, stays), leaving.get(key) || M.empty());
      t.removed += M.count(M.minus(lost, covered));
      t.replaced += M.overlap(lost, covered);
      t.moved += M.count(arrives);
      t.added += M.count(M.minus(M.minus(covered, now), arrives));
      if (order.length) t.write++; else t.remove++;
      if (overlapping) {
        plan.conflicts.push({
          dim: d.id, key, x: rx, z: rz, chunks: overlapping,
          rule: first ? { first: first.id, alone: rule.alone } : null,
          existing: present.some((l) => l.inPlace),
          options: present.map((l) => describe(l, here.get(l), rx, rz)),
        });
      }
      const parts = order.map((l) => jobLayer(l, rx, rz, d, project, target));
      for (const l of order) if (!(l.inPlace && order.length === 1 && !d.repair.has(key))) t.bytes += weight(l, here.get(l), rx, rz);
      // A decision about this very region outranks "whichever was saved last".
      const base = layers.find((l) => l.inPlace && !l.only), all = Buffer.alloc(M.BYTES, 255);
      const without = first && rule.alone && !first.inPlace ? all : base && base.skip.has(key) ? base.skip.get(key) || all : null;
      jobs.push({ rx, rz, dim: d.id, without: without && without.toString('base64'), policy: first ? 'top' : d.policy, layers: parts, repair: d.repair.has(key), known: now.toString('base64'), old: target.dataVersion === null ? null : target.dataVersion < EXTERNAL_CHUNKS });
    }
    if (d.repair.size) for (const j of jobs) if (j.repair) for (const l of j.layers) if (l.inPlace) l.heal = true;

    // Work from the middle outwards; it makes progress easier to follow.
    jobs.sort((a, b) => Math.hypot(a.rx, a.rz) - Math.hypot(b.rx, b.rz));
    plan.totals.regionsUntouched += existing ? [...existing.regions.keys()].filter((k) => !touched.has(k)).length : 0;
    if (jobs.length) plan.dims.push({ id: d.id, label: tdim.label, base: tdim.base, dirs: tdim.dirs, create: !existing, jobs });

    if (d.id === END && jobs.some((j) => j.rx >= -1 && j.rx <= 0 && j.rz >= -1 && j.rz <= 0)) {
      warn('warn', 'end-island', 'This changes the main island of the End. The dragon fight remembers its portal and gateways separately, so test it before relying on it.');
    }
  }

  await checkWorlds(plan, project, worlds, warn);
  plan.conflicts.sort((a, b) => b.chunks - a.chunks);
  return plan;
}

function put(spots, key, layer, mask) {
  let at = spots.get(key);
  if (!at) spots.set(key, at = new Map());
  at.set(layer, at.has(layer) ? M.or(at.get(layer), mask) : mask);
}

/** When each chunk of a region file was last saved: the second half of its header. */
async function saveTimes(file) {
  const times = Buffer.alloc(4096);
  let fh;
  try { fh = await fsp.open(file, 'r'); await fh.read(times, 0, 4096, 4096); } catch { /* counts as never */ } finally { if (fh) await fh.close(); }
  return times;
}

/** Which chunks each layer gets if the uppermost wins. */
function topWins(order, here) {
  const wins = new Map();
  let covered = M.empty();
  for (const l of order) { wins.set(l, M.minus(here.get(l), covered)); covered = M.or(covered, here.get(l)); }
  return wins;
}

/** Which chunks each layer gets if the one saved last wins. Decides like rank() in compose.js. */
async function newestWins(order, here, rx, rz) {
  const files = new Map(), wins = new Map(order.map((l) => [l, M.empty()]));
  for (const l of order) for (const key of sourcesFor(l, rx, rz)) files.set(`${l.id}/${key}`, await saveTimes(path.join(l.source.dirs.region, regionName(...key.split(',')))));
  for (let i = 0; i < 1024; i++) {
    const bit = 1 << (i & 7);
    let best = null, time = -1;
    for (const l of order) {
      if (!(here.get(l)[i >> 3] & bit)) continue;
      const x = rx * 32 + (i & 31) - l.ox, z = rz * 32 + (i >> 5) - l.oz;
      const t = files.get(`${l.id}/${x >> 5},${z >> 5}`).readUInt32BE(((x & 31) + (z & 31) * 32) * 4);
      if (t > time) { time = t; best = l; }
    }
    if (best) wins.get(best)[i >> 3] |= bit;
  }
  return wins;
}

/** The source regions that can reach destination region (rx, rz) with this layer's offset. */
function sourcesFor(l, rx, rz) {
  const keys = [];
  const x0 = (rx * 32 - l.ox) >> 5, x1 = (rx * 32 + 31 - l.ox) >> 5;
  const z0 = (rz * 32 - l.oz) >> 5, z1 = (rz * 32 + 31 - l.oz) >> 5;
  for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) if (l.allowed.has(`${x},${z}`)) keys.push(`${x},${z}`);
  return keys;
}

function describe(l, mask, rx, rz) {
  const infos = sourcesFor(l, rx, rz).map((k) => l.source.regions.get(k));
  return {
    layer: l.id, name: l.name, inPlace: l.inPlace, chunks: M.count(mask),
    size: infos.reduce((a, i) => a + i.size, 0), newest: Math.max(0, ...infos.map((i) => i.newest)),
  };
}

/** Rough size of what this layer adds to the file, for the free space check. */
function weight(l, mask, rx, rz) {
  const infos = sourcesFor(l, rx, rz).map((k) => l.source.regions.get(k));
  const chunks = infos.reduce((a, i) => a + i.count, 0) || 1;
  const size = infos.reduce((a, i) => a + i.size + i.entities + i.poi, 0);
  return Math.round(size * Math.min(1, M.count(mask) / chunks));
}

function jobLayer(l, rx, rz, d, project, target) {
  const parts = {};
  for (const key of sourcesFor(l, rx, rz)) {
    const mask = l.allowed.get(key);
    parts[key] = M.count(mask) === l.source.regions.get(key).count ? null : mask.toString('base64');
  }
  // Another world with the target's seed is almost always an older copy of it.
  const twin = l.from.path !== target.path && l.from.seed !== null && l.from.seed === target.seed;
  const fresh = l.inPlace ? false : l.newIds === 'auto' ? l.duplicate || twin : l.newIds;
  const elsewhere = {};
  for (const other of project.dims.values()) {
    if (other.id === d.id) continue;
    const same = other.layers.find((o) => !o.hidden && o.from === l.from && !o.only);
    if (same) elsewhere[other.id] = { dx: same.ox * 16, dz: same.oz * 16 };
  }
  return {
    id: l.id, name: l.name, inPlace: l.inPlace, ox: l.ox, oz: l.oz, dim: d.id, dirs: l.source.dirs, parts, elsewhere,
    salt: fresh ? saltOf(`${l.from.path}|${l.ox}|${l.oz}`) : 0,
  };
}

async function checkWorlds(plan, project, worlds, warn) {
  const { target } = plan;
  if (await isInUse(target.path)) warn('block', 'in-use', `"${target.name}" is open in Minecraft right now. Close it first, or the game will overwrite the changes.`);
  if (target.kind !== 'world') warn('warn', 'no-level', 'The target folder has no level.dat, so Minecraft will not list it as a world.');
  for (const w of worlds.values()) {
    if (await pending(w)) warn('block', 'interrupted', `The last change to "${w.name}" was interrupted, so parts of it are missing at the moment. Open it in the tool and put everything back first.`);
    for (const id of project.dims.keys()) {
      const names = w.dims.get(id)?.unreadable || [], one = names.length === 1;
      if (names.length) warn('warn', 'unreadable', `${one ? 'One region file' : `${names.length} region files`} of "${w.name}" cannot be opened: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ' and more' : ''}. ${w === target ? `${one ? 'It stays as it is' : 'They stay as they are'}` : `${one ? 'It' : 'They'} will be left out`}. Close other programs that use ${one ? 'it' : 'them'}, or check the permissions of the folder.`);
    }
    if (w === target) continue;
    if (await isInUse(w.path)) warn('warn', 'source-in-use', `"${w.name}" is open in Minecraft. Close it to be sure its latest changes are included.`);
    if (w.dataVersion && target.dataVersion && w.dataVersion > target.dataVersion) {
      warn('warn', 'newer-source', `"${w.name}" was saved by Minecraft ${w.versionName}, which is newer than the target world (${target.versionName}). Open the result with ${w.versionName} or later; older versions cannot read those chunks.`);
    }
    const mixed = differentIds(w.blockIds, target.blockIds);
    if (mixed.count) warn('warn', 'block-ids', `${mixed.count === 1 ? 'One modded block has' : `${mixed.count} modded blocks have`} another number in "${w.name}" than in "${target.name}", for example ${mixed.example}. Before 1.13, worlds store blocks by number, so ${mixed.count === 1 ? 'it' : 'they'} would turn into other blocks. Only merge these worlds if none of them were built with.`);
    if (w.modded && !target.modded) warn('info', 'modded-source', `"${w.name}" was played with mods. Blocks from mods that are missing in the target will disappear when the game loads them.`);
  }
  const moved = [...project.dims.values()].flatMap((d) => d.layers.filter((l) => !l.hidden && l.from && !l.inPlace).map((l) => ({ l, dim: d.id })));
  for (const { l } of moved.filter((m) => m.dim === OVERWORLD)) {
    const nether = moved.find((m) => m.dim === NETHER && m.l.from === l.from && !m.l.only);
    if (l.only || !nether) continue;
    if (nether.l.ox * 8 !== l.ox || nether.l.oz * 8 !== l.oz) {
      warn('info', 'portals', `The Nether of "${l.name}" is not at one eighth of its Overworld offset, so its portals will lead to different places than before.`);
    }
  }
}

/** Mod blocks whose number means something else, or nothing, in the other world. */
function differentIds(from, to) {
  let count = 0, example = '';
  if (from && to) for (const [name, id] of from) if (to.get(name) !== id) { count++; example = example || name; }
  return { count, example };
}

module.exports = { buildPlan, readProject, FORMAT };
