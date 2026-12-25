'use strict';
/**
 * Draws a region from above, one pixel per block. Works on every chunk format
 * since 1.2: numeric blocks (up to 1.12), palettes (1.13), and the renamed
 * palette keys of 26.3. Chunks that cannot be read are simply left out.
 */

const { NbtCursor, T } = require('./nbt');
const { RegionFile } = require('./region');
const { colorOf, isWater, oldName, mixed, WATER_COLOR } = require('./colors');
const png = require('./png');

const SIZE = 512;
const NONE = -32768;

// ── Reading the parts of a chunk that matter for a map ───────────────────────

function readChunk(nbt) {
  const c = new NbtCursor(nbt);
  c.enterRoot();
  const out = { version: null, status: null, inhabited: 0, minSection: 0, sections: new Map(), surface: null };
  const level = () => {
    for (let t; (t = c.u8()) !== T.END;) {
      const k = c.key();
      if (k === 'Level' && t === T.COMPOUND) level();
      else if (k === 'DataVersion' && t === T.INT) out.version = c.i32();
      else if (k === 'yPos' && t === T.INT) out.minSection = c.i32();
      else if ((k === 'Status' || k === 'status') && t === T.STRING) out.status = c.string().replace('minecraft:', '');
      else if (k === 'InhabitedTime' && t === T.LONG) { const at = c.pos; c.advance(8); out.inhabited = Number(nbt.readBigInt64BE(at)); }
      else if ((k === 'sections' || k === 'Sections') && t === T.LIST) sections();
      else if ((k === 'Heightmaps' || k === 'heightmaps') && t === T.COMPOUND) heightmaps();
      else c.skip(t);
    }
  };
  const sections = () => {
    const { type, n } = c.list();
    for (let i = 0; i < n; i++) {
      if (type !== T.COMPOUND) { c.skip(type); continue; }
      const s = { y: 0, palette: null, data: -1, longs: 0, blocks: -1, add: -1, meta: -1 };
      for (let t; (t = c.u8()) !== T.END;) {
        const k = c.key();
        if (k === 'Y' && (t === T.BYTE || t === T.INT)) { const at = c.pos; c.skip(t); s.y = t === T.BYTE ? nbt.readInt8(at) : nbt.readInt32BE(at); }
        else if (k === 'block_states' && t === T.COMPOUND) states(s);
        else if (k === 'Palette' && t === T.LIST) s.palette = palette();
        else if (k === 'BlockStates' && t === T.LONG_ARRAY) longs(s);
        else if (k === 'Blocks' && t === T.BYTE_ARRAY) s.blocks = bytes(4096);
        else if (k === 'Add' && t === T.BYTE_ARRAY) s.add = bytes(2048);
        else if (k === 'Data' && t === T.BYTE_ARRAY) s.meta = bytes(2048);
        else c.skip(t);
      }
      if (s.palette || s.blocks >= 0) out.sections.set(s.y, s);
    }
  };
  const states = (s) => {
    for (let t; (t = c.u8()) !== T.END;) {
      const k = c.key();
      if (k === 'palette' && t === T.LIST) s.palette = palette();
      else if (k === 'data' && t === T.LONG_ARRAY) longs(s);
      else c.skip(t);
    }
  };
  const bytes = (want) => { const n = c.count(); const at = c.pos; c.advance(n); return n === want ? at : -1; };
  const longs = (s) => { s.longs = c.count(); s.data = c.pos; c.advance(s.longs * 8); };
  /** Entries are { Name }, since 26.3 { id }, or just the name for a block's default state. */
  const palette = () => {
    const { type, n } = c.list();
    const names = [];
    for (let i = 0; i < n; i++) {
      if (type === T.STRING) { names.push(c.string()); continue; }
      if (type !== T.COMPOUND) { c.skip(type); names.push('air'); continue; }
      let name = 'air';
      for (let t; (t = c.u8()) !== T.END;) {
        const k = c.key();
        if (t === T.STRING && (k === 'Name' || k === 'id' || k === '')) name = c.string(); else c.skip(t);
      }
      names.push(name);
    }
    return names;
  };
  const heightmaps = () => {
    for (let t; (t = c.u8()) !== T.END;) {
      const k = c.key();
      if (k === 'WORLD_SURFACE' && t === T.LONG_ARRAY) { const n = c.count(); out.surface = { at: c.pos, n }; c.advance(n * 8); } else c.skip(t);
    }
  };
  level();
  return out;
}

/** Reads `bits` bits at position `bit` counted from the start of a big-endian long. */
function bitsAt(buf, at, bit, bits) {
  const hi = buf.readUInt32BE(at), lo = buf.readUInt32BE(at + 4);
  const mask = 2 ** bits - 1;
  if (bit >= 32) return (hi >>> (bit - 32)) & mask;
  if (bit + bits <= 32) return (lo >>> bit) & mask;
  return ((lo >>> bit) | (hi << (32 - bit))) & mask;
}

/** Returns a function (index) -> value for a packed array of longs. */
function packed(buf, at, longs, bits, count) {
  const per = Math.floor(64 / bits);
  if (longs === Math.ceil(count / per)) { // since 1.16: no value crosses a long
    return (i) => bitsAt(buf, at + Math.floor(i / per) * 8, (i % per) * bits, bits);
  }
  if (longs === Math.ceil(count * bits / 64)) { // before: one continuous stream
    return (i) => {
      const bit = i * bits, l = at + Math.floor(bit / 64) * 8, off = bit % 64;
      if (off + bits <= 64) return bitsAt(buf, l, off, bits);
      const first = 64 - off;
      return bitsAt(buf, l, off, first) + bitsAt(buf, l + 8, 0, bits - first) * 2 ** first;
    };
  }
  return null;
}

/** Prepares a section: at(i) gives the palette entry, plus colour and water per entry. */
function prepare(buf, s) {
  if (s.at) return s;
  if (s.blocks >= 0) {
    const seen = new Map();
    s.colors = []; s.water = [];
    s.at = (i) => {
      let id = buf[s.blocks + i];
      if (s.add >= 0) id |= ((buf[s.add + (i >> 1)] >> ((i & 1) * 4)) & 15) << 8;
      const meta = s.meta >= 0 ? (buf[s.meta + (i >> 1)] >> ((i & 1) * 4)) & 15 : 0;
      const key = id << 4 | meta;
      let e = seen.get(key);
      if (e === undefined) {
        const name = oldName(id, meta);
        e = s.colors.push(colorOf(name)) - 1;
        s.water.push(isWater(name));
        seen.set(key, e);
      }
      return e;
    };
    return s;
  }
  s.colors = s.palette.map(colorOf);
  s.water = s.palette.map(isWater);
  const bits = Math.max(4, Math.ceil(Math.log2(s.palette.length)));
  const read = s.data >= 0 && s.palette.length > 1 ? packed(buf, s.data, s.longs, bits, 4096) : null;
  s.at = read || (() => 0);
  s.solid = s.palette.length === 1 && s.colors[0] === -1; // nothing but air
  return s;
}

// ── Drawing ──────────────────────────────────────────────────────────────────

/**
 * @param {{file:string, x:number, z:number, dim:string}} job
 * @returns {{ large:Buffer, small:Buffer, chunks:number, unreadable:number, minutes:number[], versions:[number,number]|null }}
 *          minutes: how long players spent near each chunk, -1 where there is none
 */
function renderRegion({ file, x, z, dim }) {
  const region = new RegionFile(file, x, z);
  const color = new Int32Array(SIZE * SIZE).fill(-1);
  const height = new Int16Array(SIZE * SIZE).fill(NONE);
  const depth = new Uint8Array(SIZE * SIZE);
  const minutes = new Array(1024).fill(-1);
  const roofed = dim === 'minecraft:the_nether';
  let chunks = 0, unreadable = 0, oldest = Infinity, newest = 0;

  for (let i = 0; i < 1024; i++) {
    if (!region.has(i)) continue;
    chunks++;
    try {
      const nbt = region.nbt(i);
      const c = readChunk(nbt);
      minutes[i] = Math.round(c.inhabited / 1200);
      if (c.version !== null) { oldest = Math.min(oldest, c.version); newest = Math.max(newest, c.version); }
      drawChunk(nbt, c, (i & 31) * 16, (i >> 5) * 16, color, height, depth, roofed);
    } catch { unreadable++; }
  }

  const pixels = shade(color, height, depth);
  return {
    large: png.encode(SIZE, SIZE, pixels), small: png.encode(SIZE / 4, SIZE / 4, shrink(pixels, SIZE, 4)),
    chunks, unreadable, minutes, versions: newest ? [oldest, newest] : null,
  };
}

function drawChunk(buf, c, px, pz, color, height, depth, roofed) {
  if (!c.sections.size) return;
  const ys = [...c.sections.keys()];
  const bottom = Math.min(...ys) * 16, top = Math.max(...ys) * 16 + 15;
  const base = c.minSection * 16;
  // Nine bits is the format for every world up to 511 blocks tall; otherwise just search.
  const heights = !roofed && c.surface ? packed(buf, c.surface.at, c.surface.n, 9, 256) : null;

  for (let z = 0; z < 16; z++) {
    for (let x = 0; x < 16; x++) {
      let y = heights ? base + heights(z << 4 | x) - 1 : top;
      if (y > top || y < bottom) y = top;
      if (roofed) { // look under the Nether's ceiling: skip down to the first open space
        y = Math.min(y, 126);
        while (y > bottom && look(buf, c, x, y, z) !== -1) y--;
      }

      let found = -1, wet = 0, floor = -1, surface = NONE;
      for (; y >= bottom; y--) {
        const s = c.sections.get(y >> 4);
        if (!s || prepare(buf, s).solid) { y = (y >> 4) * 16; continue; }
        const e = s.at((y & 15) << 8 | z << 4 | x);
        if (s.water[e]) {
          if (surface === NONE) surface = y;
          if (++wet > 40) break;
          continue;
        }
        if (s.colors[e] === -1) continue;
        if (wet) floor = s.colors[e]; else { found = s.colors[e]; surface = y; }
        break;
      }
      if (surface === NONE) continue;
      const at = (pz + z) * SIZE + px + x;
      height[at] = surface;
      depth[at] = Math.min(255, wet);
      color[at] = wet ? mixed(floor === -1 ? WATER_COLOR : floor, WATER_COLOR, Math.min(0.94, 0.6 + wet * 0.03)) : found;
    }
  }
}

function look(buf, c, x, y, z) {
  const s = c.sections.get(y >> 4);
  if (!s || prepare(buf, s).solid) return -1;
  return s.colors[s.at((y & 15) << 8 | z << 4 | x)];
}

/** Light from the north-west, so hills and valleys can be told apart. */
function shade(color, height, depth) {
  const out = Buffer.alloc(SIZE * SIZE * 4);
  const slope = (at, other, ok) => (ok && height[other] !== NONE ? Math.max(-3, Math.min(3, height[at] - height[other])) : 0);
  for (let z = 0; z < SIZE; z++) {
    for (let x = 0; x < SIZE; x++) {
      const at = z * SIZE + x;
      const c = color[at];
      if (c === -1) continue;
      let light = 1;
      if (depth[at]) light = 1 - Math.min(0.3, depth[at] * 0.012);
      else light += slope(at, at - SIZE, z > 0) * 0.05 + slope(at, at - 1, x > 0) * 0.025;
      const o = at * 4;
      out[o] = Math.min(255, ((c >> 16) & 255) * light);
      out[o + 1] = Math.min(255, ((c >> 8) & 255) * light);
      out[o + 2] = Math.min(255, (c & 255) * light);
      out[o + 3] = 255;
    }
  }
  return out;
}

function shrink(px, size, by) {
  const n = size / by;
  const out = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < by; j++) {
        for (let i = 0; i < by; i++) {
          const p = ((y * by + j) * size + x * by + i) * 4;
          if (!px[p + 3]) continue;
          r += px[p]; g += px[p + 1]; b += px[p + 2]; a++;
        }
      }
      if (!a) continue;
      const o = (y * n + x) * 4;
      out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; out[o + 3] = Math.round(a / (by * by) * 255);
    }
  }
  return out;
}

module.exports = { renderRegion, readChunk };
