'use strict';
/** Builders for small, exact test worlds. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createHash } = require('crypto');
const { T, parse, serialize, get } = require('../src/nbt');
const { build, RegionFile, regionName } = require('../src/region');

const tag = (type) => (value) => ({ type, value });
const byte = tag(T.BYTE), int = tag(T.INT), long = (v) => ({ type: T.LONG, value: BigInt(v) }), double = tag(T.DOUBLE), text = tag(T.STRING);
const ints = (...value) => ({ type: T.INT_ARRAY, value }), longs = (...v) => ({ type: T.LONG_ARRAY, value: v.map(BigInt) });
const compound = (o) => ({ type: T.COMPOUND, value: new Map(Object.entries(o)) });
const list = (elementType, ...value) => ({ type: T.LIST, elementType, value: value.map((v) => (elementType === T.LIST ? v : v.value === undefined ? v : v.value)) });
const compounds = (...o) => list(T.COMPOUND, ...o.map((x) => (x instanceof Map ? x : compound(x))));
const doubles = (...v) => list(T.DOUBLE, ...v);
const nbt = (o) => serialize({ name: '', root: compound(o) });

/** Turns NBT into plain objects for easy comparison. Longs stay BigInt. */
function plain(buf) {
  const walk = (t) => {
    if (t.type === T.COMPOUND) return Object.fromEntries([...t.value].map(([k, v]) => [k, walk(v)]));
    if (t.type === T.LIST) return t.value.map((v) => (t.elementType === T.COMPOUND ? walk({ type: T.COMPOUND, value: v }) : t.elementType === T.LIST ? walk(v) : v));
    return t.type === T.BYTE_ARRAY ? [...t.value] : t.value;
  };
  return walk(parse(buf).root);
}

/** A minimal finished chunk. `mark` makes chunks of different worlds tell apart. */
function chunk(x, z, { mark = 'a', status = 'minecraft:full', ...more } = {}) {
  return nbt({ DataVersion: int(3955), xPos: int(x), zPos: int(z), yPos: int(-4), Status: text(status), Mark: text(mark), ...more });
}
const mobs = (x, z, ...entities) => nbt({ DataVersion: int(3955), Position: ints(x, z), Entities: compounds(...entities) });
const cow = (x, y, z, more = {}) => ({ id: text('minecraft:cow'), Pos: doubles(x, y, z), UUID: ints(1, 2, 3, 4), ...more });
const poi = (...pos) => nbt({ DataVersion: int(3955), Data: compound({ Sections: compound({ 4: compound({ Valid: byte(1), Records: compounds(...pos.map((p) => ({ pos: ints(...p), type: text('minecraft:home'), free_tickets: int(1) }))) }) }) }) });

/** Writes one region file from { "chunkX,chunkZ": nbt }. */
function writeRegion(dir, rx, rz, chunks, { time = 1000 } = {}) {
  const map = new Map();
  for (const [key, data] of Object.entries(chunks)) {
    const [cx, cz] = key.split(',').map(Number);
    map.set((cx & 31) + (cz & 31) * 32, { compression: 2, data: zlib.deflateSync(data), timestamp: time });
  }
  fs.mkdirSync(dir, { recursive: true });
  const { buffer, externals } = build(map, rx, rz);
  fs.writeFileSync(path.join(dir, regionName(rx, rz)), buffer);
  for (const e of externals) fs.writeFileSync(path.join(dir, e.name), e.data);
}

/** Reads one chunk back as plain objects, or null. */
function readChunk(world, sub, cx, cz) {
  const f = new RegionFile(path.join(world, sub, regionName(cx >> 5, cz >> 5)), cx >> 5, cz >> 5);
  const i = (cx & 31) + (cz & 31) * 32;
  return f.has(i) ? plain(f.nbt(i)) : null;
}

/** Modded worlds up to 1.12.2 keep a table of block numbers in level.dat. */
const forge = (ids) => compound({ Registries: compound({ 'minecraft:blocks': compound({ ids: compounds(...Object.entries(ids).map(([k, v]) => ({ K: text(k), V: int(v) }))) }) }) });

function levelDat({ name = 'Test', dataVersion = 3955, version = '1.21.1', seed = 5, blockIds } = {}) {
  return zlib.gzipSync(nbt({
    Data: compound({
      LevelName: text(name), DataVersion: int(dataVersion), LastPlayed: long(1700000000000), SpawnX: int(8), SpawnY: int(70), SpawnZ: int(-20),
      Version: compound({ Name: text(version), Id: int(dataVersion) }), WorldGenSettings: compound({ seed: long(seed) }),
    }),
    ...(blockIds ? { FML: forge(blockIds) } : {}),
  }));
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcrt-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })); // Windows holds on to files for a moment
  return dir;
}
function makeWorld(dir, options) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'level.dat'), levelDat(options));
  return dir;
}

/** A fingerprint of every file in a world, leaving out the tool's own folder. */
function fingerprint(dir) {
  const out = [];
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const q = path.join(p, e.name);
      if (e.isDirectory()) { if (e.name !== 'region-tool') walk(q); } else out.push(`${path.relative(dir, q)} ${createHash('sha1').update(fs.readFileSync(q)).digest('hex')}`);
    }
  };
  walk(dir);
  return out.sort().join('\n');
}

module.exports = {
  T, get, byte, int, long, double, text, ints, longs, compound, list, compounds, doubles, nbt, plain,
  chunk, mobs, cow, poi, writeRegion, readChunk, levelDat, tempDir, makeWorld, fingerprint,
};
