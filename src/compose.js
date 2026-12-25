'use strict';
/**
 * Builds one destination region out of chunks from any number of worlds.
 *
 * For each of the 1024 chunk slots the layers are asked from top to bottom, and
 * the first one with a usable chunk there wins. Mobs and points of interest are
 * then taken from that same world, so terrain never ends up with another world's
 * villagers. Runs inside a worker thread, hence the synchronous file access.
 *
 * @typedef {object} JobLayer
 * @property {string} id
 * @property {string} name        for messages
 * @property {boolean} inPlace    true for the target world's own, unmoved chunks
 * @property {number} ox          offset in chunks
 * @property {number} oz
 * @property {string} dim         source dimension id
 * @property {{region?:string, entities?:string, poi?:string}} dirs
 * @property {Object<string, string|null>} parts source regions this job may use:
 *           "x,z" -> base64 chunk mask, or null for the whole region
 * @property {number} [salt]      give entities new UUIDs
 * @property {Object} [elsewhere] shifts for positions in other dimensions
 *
 * @typedef {object} RegionJob
 * @property {number} rx
 * @property {number} rz
 * @property {JobLayer[]} layers  highest priority first
 * @property {'top'|'newest'} policy
 * @property {{region:string, entities:string, poi:string}} out staging folders
 * @property {{region:string, entities:string, poi:string}} current the target's own folders
 * @property {string} [known]     mask of the chunks the plan saw in the target's file
 * @property {string} [without]   mask of the chunks that were taken away from the target on purpose
 * @property {string} dim         the dimension
 * @property {boolean} repair     heal the target's own chunks as well
 * @property {boolean|null} old   is the target from before 1.15? null if unknown. See build() in region.js
 */

const fs = require('fs');
const path = require('path');
const { RegionFile, build, compress, decompress, isOversized, regionName, externalName } = require('./region');
const { relocate, positionOf, newStats } = require('./relocate');
const { NbtCursor, T } = require('./nbt');

const KINDS = ['region', 'entities', 'poi'];
const LEVEL = 6; // what the game itself uses
const EXTERNAL_CHUNKS = 2203; // since 19w36a chunks over 1 MB have files of their own

// "full" since 1.14; 1.13 used other words. Older chunks have no status at all.
const COMPLETE = new Set(['full', 'minecraft:full', 'fullchunk', 'postprocessed']);

/** Has the game finished generating this chunk? */
function isComplete(nbt) {
  const c = new NbtCursor(nbt);
  c.enterRoot();
  let status = null;
  const walk = () => {
    for (let t; status === null && (t = c.u8()) !== T.END;) {
      const k = c.key();
      if (t === T.STRING && (k === 'Status' || k === 'status')) status = c.string();
      else if (t === T.COMPOUND && k === 'Level') { walk(); return; }
      else c.skip(t);
    }
  };
  walk();
  return status === null || COMPLETE.has(status);
}

class Sources {
  constructor() { this.files = new Map(); }

  open(layer, kind, x, z) {
    const dir = layer.dirs[kind];
    if (!dir) return null;
    const file = path.join(dir, regionName(x, z));
    if (!this.files.has(file)) this.files.set(file, new RegionFile(file, x, z));
    return this.files.get(file);
  }
}

/** Lists, for one slot, every layer that has a chunk there. Highest priority first. */
function candidates(job, sources, masks, slot) {
  const cx = job.rx * 32 + (slot & 31), cz = job.rz * 32 + (slot >> 5);
  const found = [];
  for (const layer of job.layers) {
    const sx = cx - layer.ox, sz = cz - layer.oz;
    const x = sx >> 5, z = sz >> 5;
    const key = `${x},${z}`;
    if (!(key in layer.parts)) continue;
    const i = (sx & 31) + (sz & 31) * 32;
    const mask = masks(layer, key);
    if (mask && !(mask[i >> 3] & (1 << (i & 7)))) continue;
    const file = sources.open(layer, 'region', x, z);
    if (file && file.has(i)) found.push({ layer, file, x, z, i, cx, cz });
  }
  return found;
}

/** Orders the candidates by the job's policy; unfinished chunks always go last. */
function rank(list, policy, report) {
  if (list.length < 2) return list;
  return list
    .map((p, order) => {
      let done = false;
      try { done = isComplete(p.file.nbt(p.i)); } catch (e) {
        if (!p.layer.inPlace) { report('region', p, e); return null; }
        // One that is already in the target stays: as a last resort if it is damaged, in
        // its normal place if it is merely stored in a way this tool does not know.
        done = e.code === 'UNSUPPORTED';
      }
      return { p, order, done, time: p.file.timestamp(p.i) };
    })
    .filter(Boolean)
    .sort((a, b) => (b.done - a.done) || (policy === 'newest' ? b.time - a.time : 0) || (a.order - b.order))
    .map((e) => e.p);
}

/** Produces the stored form of one chunk at its destination. */
function produce(kind, pick, file, stats, report, old) {
  const { layer, i, cx, cz } = pick;
  const raw = file.raw(i);
  const timestamp = file.timestamp(i);
  if (layer.inPlace && !layer.heal) return { ...raw, timestamp, untouched: true };

  const move = { cx, cz, dx: layer.ox * 16, dz: layer.oz * 16, dim: layer.dim, elsewhere: layer.elsewhere, salt: layer.salt };
  let moved;
  try { moved = relocate(kind, decompress(raw), move); } catch (e) {
    if (!layer.inPlace) throw e;
    report(kind, pick, e, true); // a repair never removes what it cannot read
    return { ...raw, timestamp, untouched: true };
  }
  const { nbt, stats: s } = moved;
  for (const k of ['blockEntities', 'entities', 'ticks', 'structures', 'points', 'modded', 'unsure', 'healed']) stats[k] += s[k];
  for (const at of s.clashes) stats.clashes.push(at);
  // Same place, nothing to heal: keep the original bytes.
  if (!layer.ox && !layer.oz && !layer.salt && !s.healed) return { ...raw, timestamp, untouched: layer.inPlace };
  const out = { ...compress(nbt, LEVEL), timestamp, check: true };
  if (isOversized(out.data)) out.inline = old ?? versionOf(nbt) < EXTERNAL_CHUNKS;
  return out;
}

function versionOf(nbt) {
  const c = new NbtCursor(nbt);
  c.enterRoot();
  for (let t; (t = c.u8()) !== T.END;) if (c.key() === 'DataVersion' && t === T.INT) return c.i32(); else c.skip(t);
  return 0;
}

function composeRegion(job) {
  const sources = new Sources();
  const before = {}; // chunks in the target's current files, 0 where there is none
  for (const kind of KINDS) {
    const file = new RegionFile(path.join(job.current[kind], regionName(job.rx, job.rz)), job.rx, job.rz);
    before[kind] = file.count();
    // The plan was made for exactly these chunks. If others are there now, it would lose them.
    if (kind === 'region' && job.known && file.mask().toString('base64') !== job.known) throw new Error(`${regionName(job.rx, job.rz)} was changed by another program just now`);
  }
  const decoded = new Map();
  const masks = (layer, key) => {
    const text = layer.parts[key];
    if (text === null) return null;
    const id = `${layer.id}/${key}`;
    if (!decoded.has(id)) decoded.set(id, Buffer.from(text, 'base64'));
    return decoded.get(id);
  };

  const stats = newStats();
  const problems = [];
  /** kept: the chunk is still there as it was; otherwise it was left out. */
  const report = (kind, p, e, kept = false) => problems.push({ kind, cx: p.cx, cz: p.cz, layer: p.layer.id, name: p.layer.name, inPlace: p.layer.inPlace, kept, message: e.message });

  const picks = new Array(1024).fill(null);
  const chunks = { region: new Map(), entities: new Map(), poi: new Map() };
  const from = {}; // layer id -> chunks used

  for (let slot = 0; slot < 1024; slot++) {
    for (const p of rank(candidates(job, sources, masks, slot), job.policy, report)) {
      try {
        chunks.region.set(slot, produce('region', p, p.file, stats, report, job.old));
        picks[slot] = p;
        from[p.layer.id] = (from[p.layer.id] || 0) + 1;
        break;
      } catch (e) { report('region', p, e); } // unreadable: try the next world
    }
  }

  const own = ownLeftovers(job);
  for (const kind of ['entities', 'poi']) {
    for (let slot = 0; slot < 1024; slot++) {
      const p = picks[slot] || own(slot);
      const file = p && sources.open(p.layer, kind, p.x, p.z);
      if (!file || !file.has(p.i)) continue;
      try { chunks[kind].set(slot, produce(kind, p, file, stats, report, job.old)); } catch (e) { report(kind, p, e); }
    }
  }

  const files = {};
  for (const kind of KINDS) files[kind] = writeKind(job, kind, chunks[kind], before[kind]);
  return { rx: job.rx, rz: job.rz, files, from, stats, problems };
}

/**
 * The world being edited can hold mobs for a chunk whose terrain is missing. That is
 * unusual but not ours to throw away, unless that very place was deleted on purpose.
 */
function ownLeftovers(job) {
  const gone = job.without ? Buffer.from(job.without, 'base64') : Buffer.alloc(128);
  const layer = { id: 'home', name: 'this world', inPlace: true, heal: job.repair, dirs: job.current, ox: 0, oz: 0, dim: job.dim };
  return (slot) => (gone[slot >> 3] & (1 << (slot & 7)) ? null
    : { layer, x: job.rx, z: job.rz, i: slot, cx: job.rx * 32 + (slot & 31), cz: job.rz * 32 + (slot >> 5) });
}

/**
 * Writes one staged file and reads it back to make sure it is sound.
 * action: "keep" the file in the target, "write" the staged one, or "remove" it.
 */
function writeKind(job, kind, chunks, before) {
  const total = chunks.size;
  if (!total) return { action: before ? 'remove' : 'keep', chunks: 0, bytes: 0, externals: [] };
  if (total === before && [...chunks.values()].every((c) => c.untouched)) {
    return { action: 'keep', chunks: total, bytes: 0, externals: [] };
  }

  const { buffer, externals } = build(chunks, job.rx, job.rz);
  const dir = job.out[kind];
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, regionName(job.rx, job.rz));
  writeDurably(file, buffer);
  let bytes = buffer.length;
  for (const { name, data } of externals) { writeDurably(path.join(dir, name), data); bytes += data.length; }
  verify(file, kind, job, chunks);
  return { action: 'write', chunks: total, bytes, externals: externals.map((e) => e.name) };
}

function writeDurably(file, data) {
  const fd = fs.openSync(file, 'w');
  try {
    for (let at = 0; at < data.length;) at += fs.writeSync(fd, data, at, data.length - at);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

/** Every rewritten chunk must read back intact and claim the position it is stored at. */
function verify(file, kind, job, chunks) {
  const back = new RegionFile(file, job.rx, job.rz);
  if (back.count() !== chunks.size) throw new Error(`${path.basename(file)}: wrote ${chunks.size} chunks but read back ${back.count()}`);
  for (const [slot, chunk] of chunks) {
    if (!chunk.check) continue;
    const cx = job.rx * 32 + (slot & 31), cz = job.rz * 32 + (slot >> 5);
    const at = positionOf(kind, back.nbt(slot));
    if (kind !== 'poi' && (!at || at[0] !== cx || at[1] !== cz)) {
      throw new Error(`${path.basename(file)}: chunk ${cx}, ${cz} failed verification`);
    }
  }
}

/**
 * Looks for chunks whose contents point somewhere else, without changing anything.
 * @returns {{ chunks:number, damaged:number, things:number, broken:Array }}
 */
function inspectRegion({ rx, rz, dirs, dim }) {
  const result = { rx, rz, chunks: 0, damaged: 0, things: 0, broken: [], mask: Buffer.alloc(128) };
  for (const kind of KINDS) {
    if (!dirs[kind]) continue;
    const file = new RegionFile(path.join(dirs[kind], regionName(rx, rz)), rx, rz);
    for (let i = 0; i < 1024; i++) {
      if (!file.has(i)) continue;
      if (kind === 'region') result.chunks++;
      const cx = rx * 32 + (i & 31), cz = rz * 32 + (i >> 5);
      try {
        const { stats } = relocate(kind, file.nbt(i), { cx, cz, dx: 0, dz: 0, dim });
        if (stats.healed) {
          if (!(result.mask[i >> 3] & (1 << (i & 7)))) result.damaged++;
          result.mask[i >> 3] |= 1 << (i & 7);
          result.things += stats.healed;
        }
      } catch (e) { result.broken.push({ kind, cx, cz, message: e.message }); }
    }
  }
  return { ...result, mask: result.mask.toString('base64') };
}

module.exports = { composeRegion, inspectRegion, isComplete, KINDS, externalName, EXTERNAL_CHUNKS };
