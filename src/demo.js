'use strict';
/**
 * Three small practice worlds, generated from scratch. They exist so people can
 * try every feature without touching a real save, and so the tests have complete
 * worlds to work on: terrain, chests, signs, villagers, beds, scheduled ticks,
 * structures and a Nether, all in the 1.21.4 format.
 *
 * The terrain is this tool's own invention and meant for this tool only.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { build, compress, regionName } = require('./region');
const { T, serialize } = require('./nbt');

const DATA_VERSION = 4189;
const GAME_VERSION = '1.21.4';
const SEA = 62;

const WORLDS = [
  {
    key: 'harbour', name: 'Harbour Town', seed: 1201, nether: true,
    blobs: [[0, 0, 26], [22, -14, 17], [-20, 16, 15], [34, 10, 9]], town: { x: 40, z: -24, size: 7, roofs: ['bricks', 'dark_oak_planks', 'cut_copper'], wall: 'oak_planks' },
  },
  {
    key: 'frost', name: 'Frostpeak', seed: 77, nether: true,
    blobs: [[8, 6, 20], [-14, -10, 13], [26, 22, 10]], town: { x: 150, z: 70, size: 4, roofs: ['spruce_planks', 'stone_bricks'], wall: 'spruce_planks' },
  },
  {
    key: 'mesa', name: 'Red Mesa', seed: 4040, nether: false,
    blobs: [[4, -4, 19], [24, 12, 12], [-18, 14, 9]], town: { x: 90, z: 60, size: 5, roofs: ['smooth_sandstone', 'orange_terracotta'], wall: 'sandstone' },
  },
];

// ── Noise ────────────────────────────────────────────────────────────────────

function hash(x, z, seed) {
  let h = Math.imul(x, 374761393) ^ Math.imul(z, 668265263) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noise(x, z, scale, seed) {
  const fx = x / scale, fz = z / scale;
  const ix = Math.floor(fx), iz = Math.floor(fz);
  const s = (t) => t * t * (3 - 2 * t);
  const u = s(fx - ix), v = s(fz - iz);
  const a = hash(ix, iz, seed), b = hash(ix + 1, iz, seed), c = hash(ix, iz + 1, seed), d = hash(ix + 1, iz + 1, seed);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
}

const fractal = (x, z, scale, seed) => noise(x, z, scale, seed) * 0.55 + noise(x, z, scale / 2.3, seed + 1) * 0.28 + noise(x, z, scale / 5, seed + 2) * 0.17;

// ── Terrain ──────────────────────────────────────────────────────────────────

/** @returns {{h:number, top:string, under:string, tree:?string, density:number}} */
function column(w, x, z) {
  const n = fractal(x, z, 190, w.seed);
  const detail = noise(x, z, 23, w.seed + 9) * 5;
  if (w.key === 'frost') {
    const ridge = 1 - Math.abs(2 * fractal(x, z, 240, w.seed + 5) - 1);
    const h = Math.round(56 + n * 26 + ridge ** 4 * 74 + detail);
    if (h > 112 + detail) return { h, top: 'snow_block', under: 'stone', density: 0 };
    if (h > 96) return { h, top: hash(x, z, 3) < 0.4 ? 'snow_block' : 'stone', under: 'stone', tree: 'spruce', density: 0.004 };
    return { h, top: h <= SEA + 1 ? 'gravel' : n > 0.52 ? 'snow_block' : 'grass_block', under: 'dirt', tree: 'spruce', density: n > 0.45 ? 0.03 : 0.012 };
  }
  if (w.key === 'mesa') {
    const terrace = fractal(x, z, 130, w.seed + 5);
    const river = Math.abs(noise(x, z, 260, w.seed + 7) - 0.5);
    const steps = Math.floor(terrace * 7) * 9;
    const h = Math.round(river < 0.025 ? 55 : 62 + Math.min(1, (river - 0.025) * 9) * Math.max(0, steps - 18) + detail * 0.5);
    if (river < 0.05) return { h: Math.min(h, 66), top: h <= SEA ? 'clay' : 'grass_block', under: 'dirt', tree: 'acacia', density: 0.012 };
    if (h > 74) return { h, top: ['terracotta', 'orange_terracotta', 'red_sandstone', 'yellow_terracotta', 'brown_terracotta'][Math.floor(h / 3) % 5], under: 'terracotta', density: 0 };
    return { h, top: noise(x, z, 60, w.seed + 8) > 0.55 ? 'red_sand' : 'sand', under: 'sandstone', density: 0 };
  }
  const h = Math.round(38 + n * 58 + detail);
  if (h <= SEA + 1) return { h, top: h > SEA - 4 ? 'sand' : 'gravel', under: 'sand', density: 0 };
  if (h <= SEA + 3) return { h, top: 'sand', under: 'sand', density: 0 };
  const woods = noise(x, z, 90, w.seed + 4);
  return { h, top: 'grass_block', under: 'dirt', tree: woods > 0.62 ? 'birch' : 'oak', density: woods > 0.5 ? 0.026 : 0.003 };
}

const PATHS = { harbour: 'dirt_path', frost: 'gravel', mesa: 'smooth_sandstone' };

/** Houses stand on a grid of 18 block plots. Returns the plot a block belongs to. */
function plotAt(w, x, z) {
  const { town } = w;
  const gx = Math.floor((x - town.x) / 18), gz = Math.floor((z - town.z) / 18);
  if (gx < 0 || gz < 0 || gx >= town.size || gz >= town.size) return null;
  const px = x - town.x - gx * 18, pz = z - town.z - gz * 18;
  const kind = hash(gx, gz, w.seed + 31);
  const cx = town.x + gx * 18 + 10, cz = town.z + gz * 18 + 10;
  const ground = Math.max(SEA + 2, column(w, cx, cz).h);
  return { gx, gz, px, pz, kind: kind < 0.62 ? 'house' : kind < 0.85 ? 'field' : 'green', cx, cz, ground, roof: town.roofs[Math.floor(hash(gx, gz, 5) * town.roofs.length)] };
}

function explored(w, cx, cz) {
  return w.blobs.some(([bx, bz, r]) => Math.hypot(cx - bx, cz - bz) < r * (0.82 + noise(cx, cz, 6, w.seed + 50) * 0.36));
}

const names = ['air'];
const ids = new Map([['air', 0]]);
const idOf = (name) => { if (!ids.has(name)) { ids.set(name, names.length); names.push(name); } return ids.get(name); };

const LOW = 32, HIGH = 192; // the part of the column that is worked out block by block

function surfaceChunk(w, cx, cz) {
  const blocks = new Uint8Array(256 * (HIGH - LOW));
  const set = (x, y, z, name) => { if (x >= 0 && x < 16 && z >= 0 && z < 16 && y >= LOW && y < HIGH) blocks[((y - LOW) << 8) | (z << 4) | x] = idOf(name); };
  const things = { blockEntities: [], entities: [], points: [], ticks: [], house: false };
  const X = cx * 16, Z = cz * 16;

  for (let z = 0; z < 16; z++) {
    for (let x = 0; x < 16; x++) {
      const wx = X + x, wz = Z + z;
      const c = column(w, wx, wz);
      const plot = plotAt(w, wx, wz);
      let { h, top, under } = c;
      if (plot) { h = plot.ground; under = 'dirt'; top = plot.px < 3 || plot.pz < 3 ? PATHS[w.key] : w.key === 'mesa' ? 'sand' : 'grass_block'; }
      for (let y = LOW; y < h - 3; y++) set(x, y, z, 'stone');
      for (let y = Math.max(LOW, h - 3); y < h; y++) set(x, y, z, under);
      set(x, h, z, top);
      for (let y = h + 1; y <= SEA; y++) set(x, y, z, w.key === 'frost' && y === SEA ? 'ice' : 'water');
      if (plot) buildPlot(w, plot, x, z, h, set);
    }
  }

  // Trees reach two blocks past their trunk, so look a little beyond the chunk.
  for (let z = -2; z < 18; z++) {
    for (let x = -2; x < 18; x++) {
      const wx = X + x, wz = Z + z;
      if (plotAt(w, wx, wz)) continue;
      const c = column(w, wx, wz);
      if (!c.tree || c.h <= SEA || hash(wx, wz, w.seed + 21) >= c.density) continue;
      const tall = 4 + Math.floor(hash(wx, wz, 8) * 3);
      for (let y = 1; y <= tall; y++) set(x, c.h + y, z, `${c.tree}_log`);
      for (let dy = -1; dy <= 1; dy++) {
        const r = dy === 1 ? 1 : 2;
        for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) if (Math.abs(dx) + Math.abs(dz) < r * 2) set(x + dx, c.h + tall + dy, z + dz, `${c.tree}_leaves`);
      }
    }
  }

  furnish(w, cx, cz, set, things);
  return { blocks, things };
}

function buildPlot(w, p, x, z, h, set) {
  const inX = p.px - 5, inZ = p.pz - 5;
  if (p.kind === 'field' && inX >= 0 && inZ >= 0 && inX < 11 && inZ < 11) {
    const wet = inX === 5;
    set(x, h, z, wet ? 'water' : 'farmland');
    if (!wet) set(x, h + 1, z, 'wheat');
  }
  if (p.kind !== 'house' || inX < 0 || inZ < 0 || inX > 9 || inZ > 9) return;
  const edge = inX === 0 || inZ === 0 || inX === 9 || inZ === 9;
  set(x, h, z, 'cobblestone');
  for (let y = 1; y <= 4; y++) if (edge) set(x, h + y, z, w.town.wall);
  const rise = Math.min(inZ, 9 - inZ);
  set(x, h + 5 + rise, z, p.roof);
  for (let y = 5; y < 5 + rise; y++) if (inX === 0 || inX === 9) set(x, h + y, z, w.town.wall);
}

/** Puts a chest, a sign, a bed and a villager into every house, and animals outside. */
function furnish(w, cx, cz, set, things) {
  const X = cx * 16, Z = cz * 16;
  const inside = (x, z) => x >= X && z >= Z && x < X + 16 && z < Z + 16;
  const { town } = w;
  for (let gz = 0; gz < town.size; gz++) {
    for (let gx = 0; gx < town.size; gx++) {
      const p = plotAt(w, town.x + gx * 18 + 10, town.z + gz * 18 + 10);
      if (p.kind !== 'house') continue;
      const y = p.ground + 1;
      const chest = [town.x + gx * 18 + 7, town.z + gz * 18 + 7], bed = [chest[0] + 4, chest[1] + 1], bench = [chest[0] + 2, chest[1]];
      if (inside(...chest)) {
        set(chest[0] - X, y, chest[1] - Z, 'chest');
        things.blockEntities.push({ id: 'minecraft:chest', x: chest[0], y, z: chest[1], items: [['minecraft:bread', 5 + gx], ['minecraft:iron_ingot', 3 + gz]] });
        things.blockEntities.push({ id: 'minecraft:sign', x: chest[0], y: y + 1, z: chest[1], text: `House ${gx + 1}-${gz + 1}` });
        set(chest[0] - X, y + 1, chest[1] - Z, 'oak_wall_sign');
        things.house = true;
      }
      if (inside(...bed)) {
        set(bed[0] - X, y, bed[1] - Z, 'red_bed');
        things.points.push({ x: bed[0], y, z: bed[1], type: 'minecraft:home' });
        things.entities.push({ id: 'minecraft:villager', x: bed[0] + 0.5, y, z: bed[1] + 1.5, home: [bed[0], y, bed[1]] });
      }
      if (inside(...bench)) { set(bench[0] - X, y, bench[1] - Z, 'composter'); things.points.push({ x: bench[0], y, z: bench[1], type: 'minecraft:farmer' }); }
    }
  }
  if (hash(cx, cz, w.seed + 60) < 0.25) {
    const x = X + 8, z = Z + 8, c = column(w, x, z);
    if (c.h > SEA && !plotAt(w, x, z)) for (let i = 0; i < 3; i++) things.entities.push({ id: w.key === 'frost' ? 'minecraft:fox' : w.key === 'mesa' ? 'minecraft:rabbit' : 'minecraft:sheep', x: x + i + 0.5, y: c.h + 1, z: z + 0.5 });
  }
  if (hash(cx, cz, w.seed + 61) < 0.1) things.ticks.push({ x: X + 3, y: SEA, z: Z + 12 });
}

function netherChunk(w, cx, cz) {
  const blocks = new Uint8Array(256 * 128);
  const set = (x, y, z, name) => { blocks[(y << 8) | (z << 4) | x] = idOf(name); };
  for (let z = 0; z < 16; z++) {
    for (let x = 0; x < 16; x++) {
      const wx = cx * 16 + x, wz = cz * 16 + z;
      const floor = Math.round(18 + fractal(wx, wz, 90, w.seed + 90) * 52), roof = Math.round(118 - noise(wx, wz, 40, w.seed + 91) * 26);
      const kind = noise(wx, wz, 70, w.seed + 92);
      for (let y = 0; y < 128; y++) {
        if (y === 0 || y === 127) set(x, y, z, 'bedrock');
        else if (y < floor || y > roof) set(x, y, z, 'netherrack');
        else if (y === floor) set(x, y, z, floor < 32 ? 'magma_block' : kind > 0.66 ? 'crimson_nylium' : kind < 0.34 ? 'soul_sand' : 'netherrack');
        else if (y <= 31) set(x, y, z, 'lava');
      }
    }
  }
  return blocks;
}

// ── Writing chunks ───────────────────────────────────────────────────────────

/** Appends NBT to a growing buffer. Much quicker than building a tree first. */
class Out {
  constructor() { this.buf = Buffer.allocUnsafe(1 << 16); this.n = 0; }
  room(k) { if (this.n + k > this.buf.length) { const b = Buffer.allocUnsafe(Math.max(this.buf.length * 2, this.n + k)); this.buf.copy(b, 0, 0, this.n); this.buf = b; } }
  u8(v) { this.room(1); this.buf[this.n++] = v & 255; }
  i32(v) { this.room(4); this.buf.writeInt32BE(v | 0, this.n); this.n += 4; }
  text(s) { const k = Buffer.byteLength(s); this.room(2 + k); this.buf.writeUInt16BE(k, this.n); this.buf.write(s, this.n + 2, 'utf8'); this.n += 2 + k; }
  tag(type, name) { this.u8(type); this.text(name); }
  byte(name, v) { this.tag(T.BYTE, name); this.u8(v); }
  int(name, v) { this.tag(T.INT, name); this.i32(v); }
  long(name, v) { this.tag(T.LONG, name); this.room(8); this.buf.writeBigInt64BE(BigInt(v), this.n); this.n += 8; }
  string(name, v) { this.tag(T.STRING, name); this.text(v); }
  ints(name, list) { this.tag(T.INT_ARRAY, name); this.i32(list.length); list.forEach((v) => this.i32(v)); }
  doubles(name, list) { this.tag(T.LIST, name); this.u8(T.DOUBLE); this.i32(list.length); for (const v of list) { this.room(8); this.buf.writeDoubleBE(v, this.n); this.n += 8; } }
  floats(name, list) { this.tag(T.LIST, name); this.u8(T.FLOAT); this.i32(list.length); for (const v of list) { this.room(4); this.buf.writeFloatBE(v, this.n); this.n += 4; } }
  list(name, items, fn) { this.tag(T.LIST, name); this.u8(items.length ? T.COMPOUND : T.END); this.i32(items.length); for (const it of items) { fn(it); this.u8(T.END); } }
  open(name) { this.tag(T.COMPOUND, name); }
  end() { this.u8(T.END); }
  /** Packs small numbers into longs, never splitting one across two (the 1.16+ layout). */
  pack(name, values, count, bits) {
    const per = Math.floor(64 / bits), longs = Math.ceil(count / per);
    this.tag(T.LONG_ARRAY, name); this.i32(longs); this.room(longs * 8);
    for (let l = 0; l < longs; l++) {
      let hi = 0, lo = 0;
      for (let i = 0; i < per && l * per + i < count; i++) {
        const v = values(l * per + i), at = i * bits;
        if (at < 32) { lo |= v << at; if (at + bits > 32) hi |= v >>> (32 - at); } else hi |= v << (at - 32);
      }
      this.buf.writeInt32BE(hi, this.n); this.buf.writeInt32BE(lo, this.n + 4); this.n += 8;
    }
  }
  done() { return Buffer.from(this.buf.subarray(0, this.n)); }
}

const root = () => { const o = new Out(); o.u8(T.COMPOUND); o.text(''); return o; };

function chunkNbt({ cx, cz, blocks, low, sections, minSection, biome, things, deep, played }) {
  const o = root();
  o.int('DataVersion', DATA_VERSION); o.int('xPos', cx); o.int('zPos', cz); o.int('yPos', minSection);
  o.string('Status', 'minecraft:full'); o.long('LastUpdate', 1000); o.long('InhabitedTime', played); o.byte('isLightOn', 0);

  const all = Array.from({ length: sections }, (_, i) => minSection + i);
  o.list('sections', all, (sy) => {
    o.byte('Y', sy);
    const at = (sy * 16 - low) << 8;
    const local = [], index = new Map();
    let read = null;
    if (at >= 0 && at < blocks.length) {
      const slots = new Uint8Array(4096);
      for (let i = 0; i < 4096; i++) { const b = blocks[at + i]; let k = index.get(b); if (k === undefined) { k = local.push(names[b]) - 1; index.set(b, k); } slots[i] = k; }
      read = (i) => slots[i];
    } else local.push(sy * 16 >= low ? 'air' : sy < 0 ? 'deepslate' : deep);
    o.open('block_states');
    o.list('palette', local, (n) => { o.string('Name', `minecraft:${n}`); if (/_log$/.test(n)) { o.open('Properties'); o.string('axis', 'y'); o.end(); } });
    if (local.length > 1) o.pack('data', read, 4096, Math.max(4, Math.ceil(Math.log2(local.length))));
    o.end();
    o.open('biomes'); o.tag(T.LIST, 'palette'); o.u8(T.STRING); o.i32(1); o.text(biome); o.end();
  });

  const heights = new Uint16Array(256);
  for (let i = 0; i < 256; i++) for (let y = blocks.length / 256 - 1; y >= 0; y--) if (blocks[(y << 8) | i]) { heights[i] = y + low + 1 - minSection * 16; break; }
  o.open('Heightmaps'); for (const n of ['MOTION_BLOCKING', 'WORLD_SURFACE']) o.pack(n, (i) => heights[i], 256, 9); o.end();

  o.list('block_entities', things.blockEntities, (b) => {
    o.string('id', b.id); o.int('x', b.x); o.int('y', b.y); o.int('z', b.z); o.byte('keepPacked', 0);
    if (b.items) o.list('Items', b.items.map((it, slot) => [...it, slot]), ([id, n, slot]) => { o.string('id', id); o.int('count', n); o.byte('Slot', slot); });
    if (b.text) { o.open('front_text'); o.tag(T.LIST, 'messages'); o.u8(T.STRING); o.i32(4); for (const t of [b.text, '', '', '']) o.text(JSON.stringify(t)); o.end(); }
  });
  o.list('block_ticks', [], () => {});
  o.list('fluid_ticks', things.ticks, (t) => { o.string('i', 'minecraft:water'); o.int('p', 0); o.int('t', 5); o.int('x', t.x); o.int('y', t.y); o.int('z', t.z); });
  o.open('structures');
  o.open('References'); if (things.house) { o.tag(T.LONG_ARRAY, 'minecraft:village_plains'); o.i32(1); o.i32(cz); o.i32(cx); } o.end();
  o.open('starts');
  if (things.house) {
    const box = [cx * 16, 60, cz * 16, cx * 16 + 15, 80, cz * 16 + 15];
    o.open('minecraft:village_plains'); o.string('id', 'minecraft:village_plains'); o.int('ChunkX', cx); o.int('ChunkZ', cz); o.int('references', 0);
    o.list('Children', [box], (b) => { o.string('id', 'minecraft:jigsaw'); o.ints('BB', b); o.int('PosX', b[0]); o.int('PosY', 64); o.int('PosZ', b[2]); o.int('GD', 0); });
    o.end();
  }
  o.end(); o.end(); o.end();
  return o.done();
}

function entitiesNbt(cx, cz, list, seed) {
  const o = root();
  o.int('DataVersion', DATA_VERSION); o.ints('Position', [cx, cz]);
  o.list('Entities', list.map((e, i) => ({ ...e, i })), (e) => {
    o.string('id', e.id); o.doubles('Pos', [e.x, e.y, e.z]); o.doubles('Motion', [0, 0, 0]); o.floats('Rotation', [90, 0]);
    o.ints('UUID', [cx * 7919 + seed, cz * 104729 + e.i, 0x4000 | e.i, -0x7fffffff + cx]);
    if (e.home) {
      o.open('Brain'); o.open('memories'); o.open('minecraft:home'); o.open('value');
      o.string('dimension', 'minecraft:overworld'); o.ints('pos', e.home);
      o.end(); o.end(); o.end(); o.end();
    }
  });
  o.end();
  return o.done();
}

function poiNbt(points) {
  const o = root();
  o.int('DataVersion', DATA_VERSION);
  o.open('Data'); o.open('Sections');
  for (const sy of new Set(points.map((p) => p.y >> 4))) {
    o.open(String(sy)); o.byte('Valid', 1);
    o.list('Records', points.filter((p) => p.y >> 4 === sy), (p) => { o.ints('pos', [p.x, p.y, p.z]); o.string('type', p.type); o.int('free_tickets', 1); });
    o.end();
  }
  o.end(); o.end(); o.end();
  return o.done();
}

const EMPTY = { blockEntities: [], ticks: [], house: false };
const BIOMES = { harbour: 'minecraft:forest', frost: 'minecraft:snowy_taiga', mesa: 'minecraft:badlands' };

/** Builds one region of a demo world. Runs in a worker. */
function buildRegion({ key, dir, dim, rx, rz }) {
  const w = WORLDS.find((v) => v.key === key);
  const chunks = new Map(), mobs = new Map(), points = new Map();
  const timestamp = 1735000000 + w.seed * 60;
  for (let i = 0; i < 1024; i++) {
    const cx = rx * 32 + (i & 31), cz = rz * 32 + (i >> 5);
    const put = (map, nbt) => map.set(i, { ...compress(nbt, 5), timestamp });
    if (dim === 'nether') {
      if (Math.hypot(cx - w.blobs[0][0] / 8, cz - w.blobs[0][1] / 8) > 9 + noise(cx, cz, 4, w.seed) * 4) continue;
      put(chunks, chunkNbt({ cx, cz, blocks: netherChunk(w, cx, cz), low: 0, sections: 16, minSection: 0, biome: 'minecraft:nether_wastes', things: EMPTY, deep: 'netherrack', played: 6000 }));
      continue;
    }
    if (!explored(w, cx, cz)) continue;
    const { blocks, things } = surfaceChunk(w, cx, cz);
    const near = Math.hypot(cx - w.town.x / 16 - w.town.size / 2, cz - w.town.z / 16 - w.town.size / 2);
    const played = Math.max(0, Math.round((1 - near / 16) * 200000));
    put(chunks, chunkNbt({ cx, cz, blocks, low: LOW, sections: 24, minSection: -4, biome: BIOMES[key], things, deep: 'stone', played }));
    if (things.entities.length) put(mobs, entitiesNbt(cx, cz, things.entities, w.seed));
    if (things.points.length) put(points, poiNbt(things.points));
  }
  for (const [kind, map] of [['region', chunks], ['entities', mobs], ['poi', points]]) {
    if (!map.size) continue;
    fs.mkdirSync(path.join(dir, kind), { recursive: true });
    fs.writeFileSync(path.join(dir, kind, regionName(rx, rz)), build(map, rx, rz).buffer);
  }
  return chunks.size;
}

function levelDat(w) {
  const compound = (o) => ({ type: T.COMPOUND, value: new Map(Object.entries(o)) });
  const int = (value) => ({ type: T.INT, value }), text = (value) => ({ type: T.STRING, value }), long = (value) => ({ type: T.LONG, value: BigInt(value) });
  return zlib.gzipSync(serialize({
    name: '',
    root: compound({
      Data: compound({
        LevelName: text(w.name), DataVersion: int(DATA_VERSION), version: int(19133), LastPlayed: long(1735000000000 + w.seed * 60000),
        Version: compound({ Name: text(GAME_VERSION), Id: int(DATA_VERSION), Snapshot: { type: T.BYTE, value: 0 }, Series: text('main') }),
        SpawnX: int(w.town.x + 9), SpawnY: int(80), SpawnZ: int(w.town.z + 9), GameType: int(0),
        WorldGenSettings: compound({ seed: long(w.seed), generate_features: { type: T.BYTE, value: 1 } }),
      }),
    }),
  }));
}

/**
 * Creates the practice worlds in a folder of their own. Existing ones are replaced.
 * @param {string} dir
 * @param {Pool} pool
 * @returns {Promise<Array<{name, path}>>}
 */
async function buildDemo(dir, pool, only = WORLDS.map((w) => w.key)) {
  const made = [];
  const jobs = [];
  for (const w of WORLDS.filter((v) => only.includes(v.key))) {
    const world = path.join(dir, w.name);
    fs.rmSync(world, { recursive: true, force: true });
    fs.mkdirSync(world, { recursive: true });
    fs.writeFileSync(path.join(world, 'level.dat'), levelDat(w));
    const reach = { x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity };
    for (const [bx, bz, r] of w.blobs) {
      reach.x0 = Math.min(reach.x0, bx - r * 1.2); reach.x1 = Math.max(reach.x1, bx + r * 1.2);
      reach.z0 = Math.min(reach.z0, bz - r * 1.2); reach.z1 = Math.max(reach.z1, bz + r * 1.2);
    }
    for (let rz = Math.floor(reach.z0 / 32); rz <= Math.floor(reach.z1 / 32); rz++) {
      for (let rx = Math.floor(reach.x0 / 32); rx <= Math.floor(reach.x1 / 32); rx++) jobs.push({ key: w.key, dir: world, dim: 'overworld', rx, rz });
    }
    if (w.nether) for (const [rx, rz] of [[0, 0], [-1, 0], [0, -1], [-1, -1]]) jobs.push({ key: w.key, dir: path.join(world, 'DIM-1'), dim: 'nether', rx, rz });
    made.push({ name: w.name, path: world });
  }
  await Promise.all(jobs.map((j) => pool.run('demo', j)));
  return made;
}

module.exports = { buildDemo, buildRegion, WORLDS };
