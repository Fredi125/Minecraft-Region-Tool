'use strict';
/**
 * Region files: r.<x>.<z>.mca, each holding up to 32 x 32 chunks.
 *
 *   bytes 0-4095     location table, 1024 entries: 3 byte sector offset + 1 byte sector count
 *   bytes 4096-8191  timestamp table, 1024 entries: seconds since 1970
 *   the rest         chunks, each starting on a 4096 byte sector:
 *                      4 bytes  length of what follows
 *                      1 byte   compression type
 *                      n bytes  compressed NBT
 *
 * A chunk too big for 255 sectors lives next to the region file in
 * c.<chunkX>.<chunkZ>.mcc instead, and its compression type has 128 added.
 * Before 1.15 that did not exist. Forge and Spigot kept such chunks inside the file,
 * with a sector count of 255; the length in front of the data tells their true size.
 *
 * The same container is used for region/, entities/ and poi/.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const lz4 = require('./lz4');

const SECTOR = 4096;
const HEADER = SECTOR * 2;
const MAX_SECTORS = 255;
const EXTERNAL = 0x80;
const MASK_BYTES = 128;
const MAX_CHUNK = 256 * 1024 * 1024; // unpacked; real chunks have a few MB at the very most

const GZIP = 1, ZLIB = 2, NONE = 3, LZ4 = 4;

const REGION_NAME = /^r\.(-?\d{1,8})\.(-?\d{1,8})\.mca$/;
const EXTERNAL_NAME = /^c\.(-?\d{1,9})\.(-?\d{1,9})\.mcc$/;

const regionName = (x, z) => `r.${x}.${z}.mca`;
const externalName = (cx, cz) => `c.${cx}.${cz}.mcc`;

class RegionError extends Error {
  constructor(message, code) { super(message); this.name = 'RegionError'; this.code = code; }
}

class RegionFile {
  /** Reads a region file. A missing or truncated file behaves like an empty one. */
  constructor(file, rx, rz) {
    this.file = file;
    this.rx = rx;
    this.rz = rz;
    let buf;
    try { buf = fs.readFileSync(file); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      buf = Buffer.alloc(0);
    }
    this.buf = buf.length >= HEADER ? buf : Buffer.alloc(HEADER);
  }

  offset(i) { return this.buf.readUIntBE(i * 4, 3); }
  sectors(i) { return this.buf[i * 4 + 3]; }
  has(i) { return this.offset(i) >= 2 && this.sectors(i) > 0; }
  timestamp(i) { return this.buf.readUInt32BE(SECTOR + i * 4); }

  count() {
    let n = 0;
    for (let i = 0; i < 1024; i++) if (this.has(i)) n++;
    return n;
  }

  /** Which chunks are stored, as described in mask.js. */
  mask() {
    const m = Buffer.alloc(MASK_BYTES);
    for (let i = 0; i < 1024; i++) if (this.has(i)) m[i >> 3] |= 1 << (i & 7);
    return m;
  }

  /** The chunk exactly as stored: { compression, data }. Loads .mcc files too. */
  raw(i) {
    const at = this.offset(i) * SECTOR;
    if (at + 5 > this.buf.length) throw new RegionError('chunk data lies beyond the end of the file');
    const length = this.buf.readInt32BE(at);
    const type = this.buf[at + 4];
    if (type & EXTERNAL) {
      const cx = this.rx * 32 + (i & 31), cz = this.rz * 32 + (i >> 5);
      let data;
      try { data = fs.readFileSync(path.join(path.dirname(this.file), externalName(cx, cz))); } catch {
        throw new RegionError(`oversized chunk file ${externalName(cx, cz)} is missing`);
      }
      return { compression: type & 0x7f, data };
    }
    const inline = this.sectors(i) === MAX_SECTORS && length + 4 > MAX_SECTORS * SECTOR;
    if (length < 1 || (length + 4 > this.sectors(i) * SECTOR && !inline) || at + 4 + length > this.buf.length) {
      throw new RegionError('chunk data is cut off');
    }
    return { compression: type, data: this.buf.subarray(at + 5, at + 4 + length), ...(inline ? { inline } : {}) };
  }

  /** The chunk's NBT, decompressed into a fresh buffer that is safe to modify. */
  nbt(i) { return decompress(this.raw(i)); }
}

function decompress({ compression, data }) {
  try {
    switch (compression) {
      case GZIP: return zlib.gunzipSync(data, { maxOutputLength: MAX_CHUNK });
      case ZLIB: return zlib.inflateSync(data, { maxOutputLength: MAX_CHUNK });
      case NONE: return Buffer.from(data);
      case LZ4: return lz4.decompress(data);
      default:
    }
  } catch (e) {
    throw new RegionError(e.code === 'ERR_BUFFER_TOO_LARGE' ? 'chunk is larger than any real one' : `chunk cannot be unpacked (${e.message})`);
  }
  throw new RegionError(`chunk uses compression type ${compression}, which this tool cannot read`, 'UNSUPPORTED');
}

/** Everything is written back as zlib, the type every version understands. */
function compress(nbt, level) {
  return { compression: ZLIB, data: zlib.deflateSync(nbt, { level }) };
}

/** Does a compressed chunk need more than 255 sectors? */
const isOversized = (data) => Math.ceil((data.length + 5) / SECTOR) > MAX_SECTORS;

/**
 * Lays out a region file.
 * @param {Map<number, {compression:number, data:Buffer, timestamp:number, inline?:boolean}>} chunks
 *        by slot; inline keeps an oversized chunk inside the file, for a world from before 1.15
 * @returns {{ buffer: Buffer, externals: Array<{name:string, data:Buffer}> }}
 */
function build(chunks, rx, rz) {
  const header = Buffer.alloc(HEADER);
  const parts = [header];
  const externals = [];
  let sector = 2;
  for (const i of [...chunks.keys()].sort((a, b) => a - b)) {
    const { compression, data, timestamp, inline } = chunks.get(i);
    let type = compression;
    let body = data;
    if (isOversized(data) && !inline) {
      externals.push({ name: externalName(rx * 32 + (i & 31), rz * 32 + (i >> 5)), data });
      type |= EXTERNAL;
      body = Buffer.alloc(0);
    }
    const size = Math.ceil((body.length + 5) / SECTOR);
    const block = Buffer.alloc(size * SECTOR);
    block.writeInt32BE(body.length + 1, 0);
    block[4] = type;
    body.copy(block, 5);
    parts.push(block);
    header.writeUIntBE(sector, i * 4, 3);
    header[i * 4 + 3] = Math.min(size, MAX_SECTORS);
    header.writeUInt32BE(timestamp >>> 0, SECTOR + i * 4);
    sector += size;
  }
  return { buffer: Buffer.concat(parts), externals };
}

// ── Header-only access, for scanning whole worlds quickly ────────────────────

/**
 * Reads just the 8 KB header.
 * @returns {{ count:number, mask:Buffer, newest:number }} mask has bit (x + z*32) set per stored chunk
 */
async function readHeader(file) {
  const mask = Buffer.alloc(MASK_BYTES);
  const buf = Buffer.alloc(HEADER);
  const fh = await fs.promises.open(file, 'r');
  try {
    let got = 0;
    while (got < HEADER) {
      const { bytesRead } = await fh.read(buf, got, HEADER - got, got);
      if (!bytesRead) return { count: 0, mask, newest: 0 };
      got += bytesRead;
    }
  } finally { await fh.close(); }
  let count = 0, newest = 0;
  for (let i = 0; i < 1024; i++) {
    if (buf[i * 4 + 3] === 0 || buf.readUIntBE(i * 4, 3) < 2) continue;
    count++;
    mask[i >> 3] |= 1 << (i & 7);
    const t = buf.readUInt32BE(SECTOR + i * 4);
    if (t > newest) newest = t;
  }
  return { count, mask, newest };
}

module.exports = {
  RegionFile, RegionError, build, compress, decompress, isOversized, readHeader,
  regionName, externalName, REGION_NAME, EXTERNAL_NAME, SECTOR, HEADER, MASK_BYTES,
  GZIP, ZLIB, NONE, LZ4,
};
