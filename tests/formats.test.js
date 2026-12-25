'use strict';
/** NBT, LZ4 and region files. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createHash, randomBytes } = require('crypto');
const { T, NbtCursor, parse, serialize, encodeString, decodeString } = require('../src/nbt');
const { RegionFile, build, decompress, readHeader, regionName, SECTOR } = require('../src/region');
const lz4 = require('../src/lz4');
const M = require('../src/mask');
const { versionName } = require('../src/versions');
const H = require('./helpers');

test('NBT survives a round trip byte for byte', () => {
  const data = H.nbt({
    b: H.byte(-3), s: { type: T.SHORT, value: -300 }, i: H.int(70000), l: H.long('-9007199254740993'), f: { type: T.FLOAT, value: 1.5 }, d: H.double(Math.PI),
    text: H.text('plain'), odd: H.text('caf\u00e9 \u4e16\u754c \ud83c\udf0d nul:\u0000'), bytes: { type: T.BYTE_ARRAY, value: Buffer.from([1, 2, 255]) }, ints: H.ints(1, -2), longs: H.longs(1, -2),
    empty: { type: T.LIST, elementType: T.END, value: [] }, nested: H.list(T.LIST, H.doubles(1, 2), H.list(T.STRING, H.text('x'))), things: H.compounds({ a: H.int(1) }, {}),
  });
  assert.deepEqual(serialize(parse(data)), data);
  assert.equal(H.plain(data).odd, 'caf\u00e9 \u4e16\u754c \ud83c\udf0d nul:\u0000');
});

test('strings use the encoding Java uses', () => {
  assert.deepEqual([...encodeString('\ud83c\udf0d')], [0xed, 0xa0, 0xbc, 0xed, 0xbc, 0x8d]); // two surrogates, three bytes each
  assert.deepEqual([...encodeString('\0')], [0xc0, 0x80]);
  assert.equal(decodeString(Buffer.from('\u{1f30d}', 'utf8'), 0, 4), '\u{1f30d}'); // tolerated when reading
});

test('damaged NBT is refused instead of read past its end', () => {
  const good = H.nbt({ list: H.compounds({ a: H.int(1) }), end: H.text('x') });
  for (let n = 1; n < good.length; n++) {
    const c = new NbtCursor(good.subarray(0, n));
    assert.throws(() => { c.enterRoot(); for (let t; (t = c.u8()) !== T.END;) { c.skipString(); c.skip(t); } }, undefined, `cut at ${n}`);
  }
  const negative = H.nbt({ a: H.ints(1) });
  negative.writeInt32BE(-5, negative.length - 9);
  assert.throws(() => parse(negative));
  let deep = { type: T.LIST, elementType: T.END, value: [] };
  for (let i = 0; i < 600; i++) deep = { type: T.LIST, elementType: T.LIST, value: [deep] };
  assert.throws(() => parse(serialize({ name: '', root: H.compound({ deep }) })), /nested too deeply/);
});

// Compressed by the reference implementation, with literals, matches, long runs and overlaps.
const LZ4_BLOCK = 'T2FiY2QEAInwUgABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4fICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj9AQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVpbXF1eX2BlAP+NZWZnaGlqa2xtbm9wcXJzdHV2d3h5ent8fX5/gIGCg4SFhoeIiYqLjI2Oj5CRkpOUlZaXmJmam5ydnp+goaKjpKWmp6ipqqusra6vsLGys7S1tre4ubq7vL2+v8DBwsPExcbHyMnKy8zNzs/Q0dLT1NXW19jZ2tvc3d7f4OHi4+Tl5ufo6err7O3u7/Dx8vP09fb3+Pn6+/z9/v96AQD//0b/B1RoZSBxdWljayByZWdpb24gZmlsZSAWAP//aFBmaWxlIA==';
const lz4Stream = (blocks) => Buffer.concat([...blocks, { method: 0x10, data: Buffer.alloc(0), size: 0 }].map(({ method, data, size }) => {
  const head = Buffer.alloc(21);
  head.write('LZ4Block'); head[8] = method | 6; head.writeInt32LE(data.length, 9); head.writeInt32LE(size, 13);
  return Buffer.concat([head, data]);
}));

test('LZ4 as written by servers can be read', () => {
  const packed = Buffer.from(LZ4_BLOCK, 'base64'), stored = randomBytes(100);
  const out = lz4.decompress(lz4Stream([{ method: 0x20, data: packed, size: 1676 }, { method: 0x10, data: stored, size: 100 }]));
  assert.equal(createHash('sha1').update(out.subarray(0, 1676)).digest('hex'), 'a6095dfc8ad4df6130b883b05a7683842adc7276');
  assert.deepEqual(out.subarray(1676), stored);
});

test('damaged LZ4 never crashes or loops', () => {
  const good = lz4Stream([{ method: 0x20, data: Buffer.from(LZ4_BLOCK, 'base64'), size: 1676 }]);
  let refused = 0;
  for (let i = 0; i < 400; i++) {
    const bad = Buffer.from(good);
    bad[21 + (i * 7) % (good.length - 42)] ^= 1 + (i % 255);
    try { lz4.decompress(bad); } catch { refused++; }
  }
  assert.ok(refused > 0);
  assert.throws(() => lz4.decompress(good.subarray(0, 60)));
});

test('region files keep chunks, their times and their places', (t) => {
  const dir = H.tempDir(t), chunks = new Map();
  for (const i of [0, 5, 31, 32, 1023]) chunks.set(i, { compression: 2, data: zlib.deflateSync(Buffer.alloc(100 + i * 9, i & 255)), timestamp: 4000000000 + i });
  const { buffer, externals } = build(chunks, -3, 7);
  assert.equal(externals.length, 0);
  assert.equal(buffer.length % SECTOR, 0);
  const file = path.join(dir, regionName(-3, 7));
  fs.writeFileSync(file, buffer);
  const r = new RegionFile(file, -3, 7);
  assert.equal(r.count(), 5);
  for (const [i, c] of chunks) { assert.deepEqual(r.raw(i).data, c.data); assert.equal(r.timestamp(i), c.timestamp); assert.equal(r.nbt(i).length, 100 + i * 9); }
});

test('all compression types can be read', (t) => {
  const dir = H.tempDir(t), file = path.join(dir, regionName(0, 0)), data = Buffer.from('some chunk data');
  const chunks = new Map([[0, { compression: 1, data: zlib.gzipSync(data) }], [1, { compression: 2, data: zlib.deflateSync(data) }], [2, { compression: 3, data }], [3, { compression: 4, data: lz4Stream([{ method: 0x10, data, size: data.length }]) }], [4, { compression: 127, data }]]
    .map(([i, c]) => [i, { ...c, timestamp: 0 }]));
  fs.writeFileSync(file, build(chunks, 0, 0).buffer);
  const r = new RegionFile(file, 0, 0);
  for (let i = 0; i < 4; i++) assert.deepEqual(Buffer.from(r.nbt(i)), data);
  assert.throws(() => r.nbt(4), /compression type 127/);
});

test('oversized chunks go to a file of their own and come back', (t) => {
  const dir = H.tempDir(t), data = randomBytes(255 * SECTOR); // incompressible, just over the limit with its header
  const { buffer, externals } = build(new Map([[33, { compression: 2, data, timestamp: 9 }]]), -1, 2);
  assert.deepEqual(externals.map((e) => e.name), ['c.-31.65.mcc']);
  fs.writeFileSync(path.join(dir, regionName(-1, 2)), buffer);
  fs.writeFileSync(path.join(dir, externals[0].name), externals[0].data);
  const r = new RegionFile(path.join(dir, regionName(-1, 2)), -1, 2);
  assert.deepEqual(r.raw(33), { compression: 2, data });
  fs.rmSync(path.join(dir, externals[0].name));
  assert.throws(() => r.raw(33), /missing/);
  // One byte less still fits inside.
  assert.equal(build(new Map([[0, { compression: 2, data: data.subarray(0, 255 * SECTOR - 5), timestamp: 0 }]]), 0, 0).externals.length, 0);
});

test('oversized chunks of old Forge and Spigot worlds are read and kept in their form', (t) => {
  const dir = H.tempDir(t), file = path.join(dir, regionName(0, 0)), data = randomBytes(300 * SECTOR), small = { compression: 3, data: Buffer.from('x'), timestamp: 2 };
  const { buffer, externals } = build(new Map([[0, { compression: 2, data, timestamp: 1, inline: true }], [1, small]]), 0, 0);
  assert.deepEqual([externals.length, buffer[3], buffer.readUIntBE(4, 3)], [0, 255, 2 + 301], 'the count says 255, the next chunk starts where this one really ends');
  fs.writeFileSync(file, buffer);
  const r = new RegionFile(file, 0, 0);
  assert.deepEqual(r.raw(0), { compression: 2, data, inline: true }); assert.deepEqual(r.raw(1).data, small.data);
  fs.writeFileSync(file, buffer.subarray(0, 200 * SECTOR));
  assert.throws(() => new RegionFile(file, 0, 0).raw(0), /cut off/);
});

test('a chunk that unpacks to an absurd size is refused', () => {
  const flushed = zlib.deflateSync(Buffer.alloc(16 * 1024 * 1024), { finishFlush: zlib.constants.Z_FULL_FLUSH });
  const bomb = Buffer.concat([flushed, ...Array(17).fill(flushed.subarray(2))]); // 288 MB in about 300 KB
  assert.throws(() => decompress({ compression: 2, data: bomb }), /larger than any real one/);
});

test('missing, empty and damaged region files are handled', async (t) => {
  const dir = H.tempDir(t), file = path.join(dir, regionName(0, 0));
  assert.equal(new RegionFile(file, 0, 0).count(), 0);
  for (const size of [0, 100, 8191]) {
    fs.writeFileSync(file, Buffer.alloc(size, 1));
    assert.equal(new RegionFile(file, 0, 0).count(), 0);
    assert.equal((await readHeader(file)).count, 0);
  }
  const { buffer } = build(new Map([[0, { compression: 2, data: zlib.deflateSync(Buffer.from('x')), timestamp: 1 }]]), 0, 0);
  const beyond = Buffer.from(buffer); beyond.writeUIntBE(99999, 0, 3); fs.writeFileSync(file, beyond);
  assert.throws(() => new RegionFile(file, 0, 0).raw(0), /beyond the end/);
  const cutOff = Buffer.from(buffer); cutOff.writeInt32BE(500000, 2 * SECTOR); fs.writeFileSync(file, cutOff);
  assert.throws(() => new RegionFile(file, 0, 0).raw(0), /cut off/);
});

test('the quick header scan agrees with the full reader', async (t) => {
  const dir = H.tempDir(t), file = path.join(dir, regionName(1, 1));
  const chunks = new Map([3, 40, 777].map((i) => [i, { compression: 2, data: zlib.deflateSync(Buffer.from('x')), timestamp: i }]));
  fs.writeFileSync(file, build(chunks, 1, 1).buffer);
  const head = await readHeader(file);
  assert.equal(head.count, 3); assert.equal(head.newest, 777); assert.equal(M.count(head.mask), 3);
  for (const i of [3, 40, 777]) assert.ok(head.mask[i >> 3] & (1 << (i & 7)));
});

test('masks land where the chunks land', () => {
  const m = M.empty();
  for (const [x, z] of [[0, 0], [31, 0], [5, 30], [31, 31]]) m[(x + z * 32) >> 3] |= 1 << ((x + z * 32) & 7);
  assert.deepEqual([...M.project(m, 2, -1, 64, -32).keys()], ['4,-2']);
  const spread = M.project(m, 0, 0, -3, 2);
  assert.equal([...spread.values()].reduce((a, p) => a + M.count(p), 0), 4);
  assert.deepEqual([...spread.keys()].sort(), ['-1,0', '0,0', '0,1']);
});

test('versions are named', () => {
  assert.equal(versionName(1976), '1.14.4');
  assert.equal(versionName(3120), '1.19.2');
  assert.equal(versionName(3121), '1.19.2+');
  assert.equal(versionName(100), 'before 1.9');
  assert.equal(versionName(null), null);
});
