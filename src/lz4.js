'use strict';
/**
 * Reader for the LZ4 container the game writes when a server sets
 * region-file-compression=lz4 (possible since 1.20.5).
 *
 * The container is a series of blocks, each with a 21 byte header:
 *   8 bytes  "LZ4Block"
 *   1 byte   method in the high nibble (0x10 stored, 0x20 LZ4)
 *   4 bytes  compressed size, little endian
 *   4 bytes  original size, little endian
 *   4 bytes  checksum (not verified here; bad data fails NBT parsing anyway)
 * A block with an original size of zero ends the stream.
 *
 * Only decoding is needed: chunks are always written back as zlib, which
 * every version of the game can read.
 */

const MAGIC = 'LZ4Block';
const HEADER = 21;
const MAX_OUTPUT = 256 * 1024 * 1024; // a chunk is a few MB at the very most

function decompressBlock(src, start, end, out, outStart, outEnd) {
  let i = start;
  let o = outStart;
  while (i < end) {
    const token = src[i++];

    let literals = token >> 4;
    if (literals === 15) {
      let b;
      do { if (i >= end) throw new Error('Corrupt LZ4 data'); b = src[i++]; literals += b; } while (b === 255);
    }
    if (i + literals > end || o + literals > outEnd) throw new Error('Corrupt LZ4 data');
    src.copy(out, o, i, i + literals);
    i += literals; o += literals;
    if (i === end) break; // the last sequence has no match part

    if (i + 2 > end) throw new Error('Corrupt LZ4 data');
    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    let length = token & 15;
    if (length === 15) {
      let b;
      do { if (i >= end) throw new Error('Corrupt LZ4 data'); b = src[i++]; length += b; } while (b === 255);
    }
    length += 4;
    let from = o - offset;
    if (offset === 0 || from < outStart || o + length > outEnd) throw new Error('Corrupt LZ4 data');
    // Source and target may overlap (that is how LZ4 encodes runs), so copy
    // byte by byte rather than with a block copy.
    for (const stop = o + length; o < stop;) out[o++] = out[from++];
  }
  if (o !== outEnd) throw new Error('Corrupt LZ4 data');
}

function decompress(src) {
  const parts = [];
  let total = 0;
  let p = 0;
  while (p < src.length) {
    if (p + HEADER > src.length || src.latin1Slice(p, p + 8) !== MAGIC) throw new Error('Corrupt LZ4 data');
    const method = src[p + 8] & 0xf0;
    const packed = src.readUInt32LE(p + 9);
    const size = src.readUInt32LE(p + 13);
    p += HEADER;
    if (size === 0) break;
    total += size;
    if (p + packed > src.length || total > MAX_OUTPUT) throw new Error('Corrupt LZ4 data');
    const out = Buffer.allocUnsafe(size);
    if (method === 0x10) {
      if (packed !== size) throw new Error('Corrupt LZ4 data');
      src.copy(out, 0, p, p + packed);
    } else if (method === 0x20) decompressBlock(src, p, p + packed, out, 0, size);
    else throw new Error('Unknown LZ4 block type');
    parts.push(out);
    p += packed;
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

module.exports = { decompress };
