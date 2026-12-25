'use strict';
/**
 * Finding worlds on this computer and reading what is in them.
 * Nothing in this file writes to disk.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { T, parse, get } = require('./nbt');
const { readHeader, regionName, REGION_NAME } = require('./region');
const { versionName, LAST_CLASSIC_LAYOUT } = require('./versions');

const fsp = fs.promises;
const KINDS = ['region', 'entities', 'poi'];
const MAX_LEVEL_DAT = 64 * 1024 * 1024;
const TOOL_DIR = 'region-tool'; // this tool's folder inside a world: backups and staging

class WorldError extends Error {
  constructor(message) { super(message); this.name = 'WorldError'; }
}

// ── Small file helpers ───────────────────────────────────────────────────────

const isDir = async (p) => { try { return (await fsp.stat(p)).isDirectory(); } catch { return false; } };
const isFile = async (p) => { try { return (await fsp.stat(p)).isFile(); } catch { return false; } };
const list = async (p) => { try { return await fsp.readdir(p, { withFileTypes: true }); } catch { return []; } };

/** Runs fn over items, a limited number at a time, keeping the order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// ── level.dat ────────────────────────────────────────────────────────────────

function unpack(buf) {
  return buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf, { maxOutputLength: MAX_LEVEL_DAT }) : buf;
}

/** Reads level.dat, or the copy the game keeps if that one is damaged. */
async function readLevel(dir) {
  for (const name of ['level.dat', 'level.dat_old']) {
    try {
      const file = path.join(dir, name);
      if ((await fsp.stat(file)).size > MAX_LEVEL_DAT) continue;
      return parse(unpack(await fsp.readFile(file)));
    } catch { /* try the next one */ }
  }
  return null;
}

function describeLevel(tree) {
  const val = (...keys) => { const t = get(tree, 'Data', ...keys); return t ? t.value : undefined; };
  const dataVersion = val('DataVersion') ?? null;
  const seed = val('WorldGenSettings', 'seed') ?? val('RandomSeed') ?? null;
  let spawn = null;
  const modern = get(tree, 'Data', 'spawn');
  if (modern && modern.type === T.COMPOUND && modern.value.get('pos')) {
    const [x, y, z] = modern.value.get('pos').value;
    spawn = { x, y, z, dim: modern.value.get('dimension')?.value || 'minecraft:overworld' };
  } else if (typeof val('SpawnX') === 'number') {
    spawn = { x: val('SpawnX'), y: val('SpawnY') ?? 64, z: val('SpawnZ') ?? 0, dim: 'minecraft:overworld' };
  }
  const played = val('LastPlayed');
  const brands = val('ServerBrands');
  return {
    levelName: val('LevelName') || null,
    dataVersion,
    versionName: val('Version', 'Name') || versionName(dataVersion),
    lastPlayed: played === undefined ? 0 : Number(played),
    seed: seed === null ? null : String(seed),
    spawn,
    blockIds: blockIds(tree),
    modded: val('WasModded') === 1 || (Array.isArray(brands) && brands.some((b) => b !== 'vanilla')),
  };
}

/**
 * Up to 1.12.2 blocks were stored by number, and Forge handed out the numbers of mod
 * blocks separately in each world. Returns name -> number, or null for other worlds.
 */
function blockIds(tree) {
  const all = get(tree, 'FML', 'Registries', 'minecraft:blocks', 'ids') || get(tree, 'FML', 'ItemData');
  if (!all || all.type !== T.LIST || all.elementType !== T.COMPOUND) return null;
  const ids = new Map();
  for (const e of all.value) {
    const name = e.get('K')?.value, id = e.get('V')?.value;
    if (typeof name !== 'string' || typeof id !== 'number' || name.startsWith('\u0002')) continue; // 1.7.10 marks items this way,
    const plain = name.replace(/^\u0001/, ''); // and blocks like this
    if (!plain.startsWith('minecraft:')) ids.set(plain, id);
  }
  return ids.size ? ids : null;
}

// ── Dimensions ───────────────────────────────────────────────────────────────

const OVERWORLD = 'minecraft:overworld', NETHER = 'minecraft:the_nether', END = 'minecraft:the_end';
const LABELS = { [OVERWORLD]: 'Overworld', [NETHER]: 'Nether', [END]: 'The End' };
const CLASSIC = { [OVERWORLD]: '', [NETHER]: 'DIM-1', [END]: 'DIM1' };
const ORDER = [OVERWORLD, NETHER, END];

function dimLabel(id) {
  if (LABELS[id]) return LABELS[id];
  const [ns, name] = id.split(':');
  if (ns === 'dim') return `DIM${name}`;
  const words = name.split('/').pop().replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const subdirs = (base) => ({ region: path.join(base, 'region'), entities: path.join(base, 'entities'), poi: path.join(base, 'poi') });

async function hasRegions(base) {
  return (await list(path.join(base, 'region'))).some((e) => REGION_NAME.test(e.name));
}

/**
 * Finds every dimension of a world:
 *   up to 1.21.11      region/, DIM-1/region/, DIM1/region/
 *   26.1 and later     dimensions/minecraft/<name>/region/
 *   mods, datapacks    dimensions/<namespace>/<path>/region/, or DIM<n>/ on old versions
 *   Spigot and Paper   the Nether and End in sibling folders world_nether/, world_the_end/
 * @returns {Promise<Map<string, {id, label, layout, base, dirs}>>}
 */
async function findDimensions(dir, dataVersion) {
  const found = new Map();
  const add = (id, layout, base) => {
    if (!found.has(id)) found.set(id, { id, label: dimLabel(id), layout, base, dirs: subdirs(base) });
  };

  const modern = [];
  const walk = async (base, parts, depth) => {
    if (depth > 6) return;
    for (const e of await list(base)) {
      if (!e.isDirectory() && !(e.isSymbolicLink() && await isDir(path.join(base, e.name)))) continue; // a link to another drive counts
      if (e.name === 'region' && parts.length >= 2) modern.push({ id: `${parts[0]}:${parts.slice(1).join('/')}`, base });
      else if (!KINDS.includes(e.name) && e.name !== 'data') await walk(path.join(base, e.name), [...parts, e.name], depth + 1);
    }
  };
  await walk(path.join(dir, 'dimensions'), [], 0);

  // A world upgraded to 26.1 can still have its old folders lying around.
  const preferModern = dataVersion === null || dataVersion > LAST_CLASSIC_LAYOUT;
  const classic = [];
  for (const id of ORDER) if (await hasRegions(path.join(dir, CLASSIC[id]))) classic.push({ id, base: path.join(dir, CLASSIC[id]) });
  for (const [entries, layout] of preferModern ? [[modern, 'modern'], [classic, 'classic']] : [[classic, 'classic'], [modern, 'modern']]) {
    for (const { id, base } of entries) if (layout === 'classic' || !LABELS[id] || await hasRegions(base)) add(id, layout, base);
  }

  for (const e of await list(dir)) {
    const m = /^DIM(-?\d{1,6})$/.exec(e.name);
    if (m && m[1] !== '-1' && m[1] !== '1' && await hasRegions(path.join(dir, e.name))) add(`dim:${m[1]}`, 'classic', path.join(dir, e.name));
  }

  for (const id of [NETHER, END]) {
    const sibling = folderOf(dir, id, 'split');
    if (!found.has(id) && await hasRegions(sibling)) add(id, 'split', sibling);
  }

  // Vanilla dimensions first, in the order people think of them.
  return new Map([...found].sort(([a], [b]) => rankOf(a) - rankOf(b) || a.localeCompare(b)));
}

const rankOf = (id) => { const i = ORDER.indexOf(id); return i < 0 ? ORDER.length : i; };

const SIBLING = { [NETHER]: '_nether', [END]: '_the_end' };

/** The folder of a dimension in one of the three layouts, or null if there is none. */
function folderOf(dir, id, layout) {
  const [ns, name] = id.split(':');
  if (layout === 'modern') return ns === 'dim' ? null : path.join(dir, 'dimensions', ns, ...name.split('/'));
  if (layout === 'split') return SIBLING[id] ? path.join(dir + SIBLING[id], CLASSIC[id]) : null;
  if (layout === 'classic') return ns === 'dim' ? path.join(dir, `DIM${name}`) : LABELS[id] ? path.join(dir, CLASSIC[id]) : null;
  return null;
}

/** Where a dimension that does not exist in this world yet should be created. */
async function newDimension(world, id) {
  const anyModern = [...world.dims.values()].some((d) => d.layout === 'modern' && LABELS[d.id]);
  let layout = 'classic';
  if (id.startsWith('dim:')) layout = 'classic';
  else if (!LABELS[id]) layout = 'modern';
  else if (SIBLING[id] && await isDir(world.path + SIBLING[id])) layout = 'split';
  else if (anyModern || world.dataVersion > LAST_CLASSIC_LAYOUT) layout = 'modern';
  const base = folderOf(world.path, id, layout);
  return { id, label: dimLabel(id), layout, base, dirs: subdirs(base), regions: new Map(), unreadable: [] };
}

/**
 * The folders a dimension had when a change was made, for putting files back. After
 * a dimension was emptied completely it might otherwise be looked for elsewhere.
 * Null once the game has moved it, as the upgrade to 26.1 does.
 */
async function sameFolders(world, id, layout) {
  const base = folderOf(world.path, id, layout);
  return base && await isDir(path.join(base, 'region')) ? subdirs(base) : null;
}

// ── Opening a world ──────────────────────────────────────────────────────────

/** Accepts what people actually paste: a world, its region folder, level.dat, a server folder... */
async function locate(input) {
  let dir = path.resolve(String(input).trim().replace(/^"(.*)"$/, '$1'));
  if (path.basename(dir).toLowerCase() === 'level.dat') dir = path.dirname(dir);
  if (!await isDir(dir)) throw new WorldError('That folder does not exist.');

  if (await isFile(path.join(dir, 'level.dat'))) return { dir, kind: 'world' };

  // A server folder names its world in server.properties.
  try {
    const props = await fsp.readFile(path.join(dir, 'server.properties'), 'utf8');
    const name = (/^level-name=(.*)$/m.exec(props) || [])[1]?.trim() || 'world';
    const inner = path.resolve(dir, name);
    if (await isFile(path.join(inner, 'level.dat'))) return { dir: inner, kind: 'world' };
  } catch { /* not a server folder */ }

  // Somewhere inside a world.
  for (let up = path.dirname(dir), i = 0; i < 6 && up !== path.dirname(up); i++, up = path.dirname(up)) {
    if (await isFile(path.join(up, 'level.dat'))) return { dir: up, kind: 'world' };
  }

  const names = (await list(dir)).map((e) => e.name);
  if (names.some((n) => REGION_NAME.test(n))) return { dir, kind: 'regions' };
  if (await hasRegions(dir)) return { dir, kind: 'folder' };
  if (names.includes('db') || names.includes('levelname.txt')) throw new WorldError(BEDROCK);
  if (names.some((n) => /\.mcr$/.test(n)) || (await list(path.join(dir, 'region'))).some((e) => /\.mcr$/.test(e.name))) {
    throw new WorldError('This world is from before Minecraft 1.2. Open it once in 1.2 or later so the game converts it, then try again.');
  }
  throw new WorldError('There is no world in that folder. Pick the folder that contains level.dat.');
}

const BEDROCK = 'This is a Bedrock Edition world. The tool works with Java Edition worlds only.';

/** Reads a whole world: level.dat plus the header of every region file. */
async function openWorld(input) {
  const { dir, kind } = await locate(input);
  if (kind === 'world' && await isDir(path.join(dir, 'db')) && !await isDir(path.join(dir, 'region')) && !await isDir(path.join(dir, 'dimensions'))) {
    throw new WorldError(BEDROCK);
  }
  const tree = kind === 'world' ? await readLevel(dir) : null;
  const level = tree ? describeLevel(tree) : {
    levelName: null, dataVersion: null, versionName: null, lastPlayed: 0, seed: null, spawn: null, modded: false, blockIds: null,
  };
  const world = {
    path: dir, folder: path.basename(dir), kind, ...level,
    name: level.levelName || path.basename(dir),
    hasIcon: await isFile(path.join(dir, 'icon.png')),
    dims: new Map(),
  };
  if (level.seed === null && level.dataVersion > LAST_CLASSIC_LAYOUT) world.seed = await seedOf(dir);

  if (kind === 'regions') { // a loose folder full of .mca files
    const isRegionDir = path.basename(dir) === 'region';
    const base = path.dirname(dir);
    world.dims.set(OVERWORLD, {
      id: OVERWORLD, label: LABELS[OVERWORLD], layout: 'loose', base: dir,
      dirs: isRegionDir ? subdirs(base) : { region: dir, entities: null, poi: null },
    });
  } else world.dims = await findDimensions(dir, world.dataVersion);

  for (const dim of world.dims.values()) Object.assign(dim, await scanRegions(dim.dirs));
  return world;
}

/** Since 26.1 the seed has its own file. */
async function seedOf(dir) {
  try {
    const tree = parse(unpack(await fsp.readFile(path.join(dir, 'data', 'minecraft', 'world_gen_settings.dat'))));
    const tag = get(tree, 'data', 'seed') || get(tree, 'seed');
    return tag ? String(tag.value) : null;
  } catch { return null; }
}

/**
 * @returns {Promise<{regions: Map<string, {x,z,size,mtime,count,mask,newest,entities,poi}>, unreadable: string[]}>}
 *          regions are keyed "x,z"; unreadable are files that exist but could not be opened
 */
async function scanRegions(dirs) {
  const sizes = {}, unreadable = [];
  for (const kind of ['entities', 'poi']) {
    sizes[kind] = new Map();
    if (!dirs[kind]) continue;
    const names = (await list(dirs[kind])).filter((e) => REGION_NAME.test(e.name)).map((e) => e.name);
    await mapLimit(names, 32, async (n) => { try { sizes[kind].set(n, (await fsp.stat(path.join(dirs[kind], n))).size); } catch { /* gone */ } });
  }
  const names = (await list(dirs.region)).filter((e) => REGION_NAME.test(e.name)).map((e) => e.name);
  const rows = await mapLimit(names, 32, async (name) => {
    const [x, z] = REGION_NAME.exec(name).slice(1).map(Number);
    if (regionName(x, z) !== name) return null; // r.00.0.mca means nothing to the game
    try {
      const file = path.join(dirs.region, name);
      const [st, head] = await Promise.all([fsp.stat(file), readHeader(file)]);
      if (!head.count) return null; // the game leaves empty files behind
      return {
        x, z, size: st.size, mtime: Math.round(st.mtimeMs), ...head,
        entities: sizes.entities.get(name) || 0, poi: sizes.poi.get(name) || 0,
      };
    } catch (e) { if (e.code !== 'ENOENT') unreadable.push(name); return null; }
  });
  const regions = new Map(rows.filter(Boolean).sort((a, b) => a.z - b.z || a.x - b.x).map((r) => [`${r.x},${r.z}`, r]));
  return { regions, unreadable };
}

// ── Is the game using this world right now? ──────────────────────────────────

/** @returns {Promise<boolean>} true only when that can be established for sure */
async function isInUse(dir) {
  const lock = path.join(dir, 'session.lock');
  if (!await isFile(lock)) return false;
  if (process.platform === 'win32') { // the lock also blocks reading
    try { await fsp.readFile(lock); return false; } catch (e) { return e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES'; }
  }
  if (process.platform === 'linux') {
    try {
      const { ino } = await fsp.stat(lock);
      const held = await fsp.readFile('/proc/locks', 'utf8');
      return held.split('\n').some((line) => (/ [0-9a-f]+:[0-9a-f]+:(\d+) /.exec(line) || [])[1] === String(ino));
    } catch { return false; }
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      execFile('/usr/sbin/lsof', ['-t', '--', lock], { timeout: 5000 }, (_err, out) => resolve(Boolean(out && out.trim())));
    });
  }
  return false;
}

// ── Finding worlds: launchers, quick lists, folder browser ───────────────────

function launcherRoots() {
  const home = os.homedir();
  const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const xdg = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const mac = path.join(home, 'Library', 'Application Support');
  const flat = (id, ...rest) => path.join(home, '.var', 'app', id, ...rest);
  const p = path.join;
  const by = {
    win32: {
      saves: [['Minecraft Launcher', p(appdata, '.minecraft', 'saves')]],
      instances: [
        ['Prism Launcher', p(appdata, 'PrismLauncher', 'instances')],
        ['CurseForge', p(home, 'curseforge', 'minecraft', 'Instances')],
        ['Modrinth App', p(appdata, 'ModrinthApp', 'profiles')], ['Modrinth App', p(appdata, 'com.modrinth.theseus', 'profiles')],
        ['ATLauncher', p(appdata, 'ATLauncher', 'instances')],
        ['GDLauncher', p(appdata, 'gdlauncher_carbon', 'data', 'instances')],
        ['MultiMC', p(home, 'MultiMC', 'instances')],
      ],
    },
    darwin: {
      saves: [['Minecraft Launcher', p(mac, 'minecraft', 'saves')]],
      instances: [
        ['Prism Launcher', p(mac, 'PrismLauncher', 'instances')],
        ['CurseForge', p(home, 'Documents', 'curseforge', 'minecraft', 'Instances')], ['CurseForge', p(home, 'curseforge', 'minecraft', 'Instances')],
        ['Modrinth App', p(mac, 'ModrinthApp', 'profiles')], ['Modrinth App', p(mac, 'com.modrinth.theseus', 'profiles')],
        ['ATLauncher', p(mac, 'ATLauncher', 'instances')],
        ['GDLauncher', p(mac, 'gdlauncher_carbon', 'data', 'instances')],
        ['MultiMC', p(mac, 'multimc', 'instances')],
      ],
    },
    linux: {
      saves: [
        ['Minecraft Launcher', p(home, '.minecraft', 'saves')],
        ['Minecraft Launcher (Flatpak)', flat('com.mojang.Minecraft', '.minecraft', 'saves')],
      ],
      instances: [
        ['Prism Launcher', p(xdg, 'PrismLauncher', 'instances')],
        ['Prism Launcher (Flatpak)', flat('org.prismlauncher.PrismLauncher', 'data', 'PrismLauncher', 'instances')],
        ['CurseForge', p(home, 'Documents', 'curseforge', 'minecraft', 'Instances')], ['CurseForge', p(home, 'curseforge', 'minecraft', 'Instances')],
        ['Modrinth App', p(xdg, 'ModrinthApp', 'profiles')], ['Modrinth App', p(xdg, 'com.modrinth.theseus', 'profiles')],
        ['Modrinth App (Flatpak)', flat('com.modrinth.ModrinthApp', 'data', 'ModrinthApp', 'profiles')],
        ['ATLauncher', p(xdg, 'atlauncher', 'instances')], ['ATLauncher (Flatpak)', flat('com.atlauncher.ATLauncher', 'data', 'instances')],
        ['GDLauncher', p(xdg, 'gdlauncher_carbon', 'data', 'instances')],
        ['MultiMC', p(xdg, 'multimc', 'instances')],
      ],
    },
  };
  return by[process.platform] || by.linux;
}

/** @returns {Promise<Array<{launcher, label, path}>>} saves folders that exist and contain something */
async function findSaves() {
  const { saves, instances } = launcherRoots();
  const out = [];
  const add = async (launcher, label, dir) => {
    if (out.some((o) => o.path === dir)) return;
    if ((await list(dir)).some((e) => e.isDirectory())) out.push({ launcher, label, path: dir });
  };
  for (const [launcher, dir] of saves) await add(launcher, 'Default saves', dir);
  for (const [launcher, root] of instances) {
    for (const e of await list(root)) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('_')) continue;
      for (const inner of ['.minecraft', 'minecraft', 'instance', '']) await add(launcher, e.name, path.join(root, e.name, inner, 'saves'));
    }
  }
  return out;
}

/** A quick look at one folder, cheap enough to do for a whole list of worlds. */
async function peek(dir) {
  const row = { path: dir, folder: path.basename(dir), name: path.basename(dir), edition: 'java', version: null, lastPlayed: 0, regions: 0, hasIcon: false, modded: false };
  if (await isDir(path.join(dir, 'db')) && !await isDir(path.join(dir, 'region'))) return { ...row, edition: 'bedrock' };
  const tree = await readLevel(dir);
  if (tree) {
    const level = describeLevel(tree);
    Object.assign(row, { name: level.levelName || row.name, version: level.versionName, lastPlayed: level.lastPlayed, modded: level.modded });
  }
  for (const base of [dir, path.join(dir, 'dimensions', 'minecraft', 'overworld')]) {
    row.regions = Math.max(row.regions, (await list(path.join(base, 'region'))).filter((e) => REGION_NAME.test(e.name)).length);
  }
  row.hasIcon = await isFile(path.join(dir, 'icon.png'));
  return row;
}

/** All worlds directly inside a folder, most recently played first. */
async function listWorlds(root) {
  const dirs = (await list(root)).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => path.join(root, e.name));
  const rows = await mapLimit(dirs, 8, async (d) => ((await isFile(path.join(d, 'level.dat'))) ? peek(d) : null));
  return rows.filter(Boolean).sort((a, b) => b.lastPlayed - a.lastPlayed || a.name.localeCompare(b.name));
}

/** One level of the folder browser. */
async function browse(input) {
  if (process.platform === 'win32' && !input) {
    const drives = [];
    for (let c = 65; c <= 90; c++) { const d = `${String.fromCharCode(c)}:\\`; if (await isDir(d)) drives.push({ name: d, path: d, world: false }); }
    return { path: '', parent: null, folders: drives, world: false };
  }
  const dir = path.resolve(input || os.homedir());
  if (!await isDir(dir)) throw new WorldError('That folder does not exist.');
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { throw new WorldError('That folder cannot be opened. You may not have permission.'); }
  const folders = [];
  for (const e of entries) {
    if (e.name === TOOL_DIR || e.name.startsWith('$')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory() || (e.isSymbolicLink() && await isDir(full))) folders.push({ name: e.name, path: full, hidden: e.name.startsWith('.') });
  }
  await mapLimit(folders, 16, async (f) => { f.world = await isFile(path.join(f.path, 'level.dat')); });
  folders.sort((a, b) => (b.world - a.world) || (a.hidden - b.hidden) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const up = path.dirname(dir);
  return {
    path: dir,
    parent: up === dir ? (process.platform === 'win32' ? '' : null) : up,
    folders,
    world: entries.some((e) => e.name === 'level.dat') || entries.some((e) => REGION_NAME.test(e.name)),
  };
}

module.exports = {
  openWorld, listWorlds, findSaves, browse, peek, isInUse, newDimension, sameFolders, scanRegions, readLevel, describeLevel, unpack,
  dimLabel, WorldError, mapLimit, isDir, isFile, OVERWORLD, NETHER, END, KINDS, TOOL_DIR,
};
