'use strict';
/**
 * A chunk mask says which of a region's 1024 chunks are meant: 128 bytes, where
 * chunk (x, z) inside the region is bit (x + z * 32), lowest bit first.
 * The browser uses the same layout, sent as base64.
 */

const BYTES = 128;
const BITS = Array.from({ length: 256 }, (_, b) => { let n = 0; for (let v = b; v; v &= v - 1) n++; return n; });

const empty = () => Buffer.alloc(BYTES);
const count = (m) => { let n = 0; for (let i = 0; i < BYTES; i++) n += BITS[m[i]]; return n; };
const isEmpty = (m) => { for (let i = 0; i < BYTES; i++) if (m[i]) return false; return true; };
const equal = (a, b) => a.equals(b);

const and = (a, b) => { const o = empty(); for (let i = 0; i < BYTES; i++) o[i] = a[i] & b[i]; return o; };
const or = (a, b) => { const o = empty(); for (let i = 0; i < BYTES; i++) o[i] = a[i] | b[i]; return o; };
const minus = (a, b) => { const o = empty(); for (let i = 0; i < BYTES; i++) o[i] = a[i] & ~b[i]; return o; };
const overlap = (a, b) => { let n = 0; for (let i = 0; i < BYTES; i++) n += BITS[a[i] & b[i]]; return n; };

function decode(text) {
  const m = Buffer.from(String(text), 'base64');
  if (m.length !== BYTES) throw new Error('Malformed chunk mask');
  return m;
}

/**
 * Where the chunks of source region (x, z) land when moved by (ox, oz) chunks.
 * Whole-region moves map to one region, anything else to as many as four.
 * @returns {Map<string, Buffer>} destination region -> mask within it
 */
function project(mask, x, z, ox, oz) {
  const out = new Map();
  if (ox % 32 === 0 && oz % 32 === 0) {
    if (!isEmpty(mask)) out.set(`${x + ox / 32},${z + oz / 32}`, mask);
    return out;
  }
  for (let i = 0; i < 1024; i++) {
    if (!(mask[i >> 3] & (1 << (i & 7)))) continue;
    const cx = x * 32 + (i & 31) + ox, cz = z * 32 + (i >> 5) + oz;
    const key = `${cx >> 5},${cz >> 5}`;
    let m = out.get(key);
    if (!m) out.set(key, m = empty());
    const j = (cx & 31) + (cz & 31) * 32;
    m[j >> 3] |= 1 << (j & 7);
  }
  return out;
}

module.exports = { BYTES, empty, count, isEmpty, equal, and, or, minus, overlap, decode, project };
