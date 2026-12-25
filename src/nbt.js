'use strict';
/**
 * NBT ("Named Binary Tag") support, in two flavours:
 *
 *  - NbtCursor walks raw bytes and can overwrite fixed-size values in place.
 *    Moving a chunk only changes numbers, never sizes, so chunks are patched
 *    without ever being rebuilt. Anything the tool does not understand is
 *    left byte-for-byte as it was.
 *  - parse()/serialize() build a small typed tree. Only used for level.dat.
 */

const T = Object.freeze({
  END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6,
  BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12,
});

/** Payload size of fixed-width types, 0 for everything with a variable size. */
const FIXED = [0, 1, 2, 4, 8, 4, 8, 0, 0, 0, 0, 0, 0];

/** The game refuses anything nested deeper than this. So do we. */
const MAX_DEPTH = 512;

class NbtError extends Error {
  constructor(message) { super(message); this.name = 'NbtError'; }
}

// ── Strings: Java's "modified UTF-8" ─────────────────────────────────────────

function decodeString(buf, start, end) {
  let ascii = true;
  for (let i = start; i < end; i++) if (buf[i] === 0 || buf[i] > 0x7f) { ascii = false; break; }
  if (ascii) return buf.latin1Slice(start, end);
  let out = '';
  for (let i = start; i < end;) {
    const a = buf[i];
    if (a < 0x80) { out += String.fromCharCode(a); i += 1; }
    else if ((a & 0xe0) === 0xc0 && i + 1 < end) { out += String.fromCharCode(((a & 0x1f) << 6) | (buf[i + 1] & 0x3f)); i += 2; }
    else if ((a & 0xf0) === 0xe0 && i + 2 < end) { out += String.fromCharCode(((a & 0x0f) << 12) | ((buf[i + 1] & 0x3f) << 6) | (buf[i + 2] & 0x3f)); i += 3; }
    else if ((a & 0xf8) === 0xf0 && i + 3 < end) { // plain UTF-8, written by non-Java tools
      out += String.fromCodePoint(((a & 0x07) << 18) | ((buf[i + 1] & 0x3f) << 12) | ((buf[i + 2] & 0x3f) << 6) | (buf[i + 3] & 0x3f)); i += 4;
    } else { out += '\ufffd'; i += 1; }
  }
  return out;
}

function encodeString(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c !== 0 && c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  if (bytes.length > 0xffff) throw new NbtError('String is too long for NBT');
  return Buffer.from(bytes);
}

// ── Cursor ───────────────────────────────────────────────────────────────────

class NbtCursor {
  constructor(buf, pos = 0) {
    this.buf = buf;
    this.pos = pos;
    this.depth = 0;
  }

  /** Moves forward, refusing to run off the end of the data. */
  advance(n) {
    const next = this.pos + n;
    if (n < 0 || next > this.buf.length) throw new NbtError('NBT data ends unexpectedly');
    this.pos = next;
  }

  u8() {
    if (this.pos >= this.buf.length) throw new NbtError('NBT data ends unexpectedly');
    return this.buf[this.pos++];
  }

  i32() {
    const at = this.pos;
    this.advance(4);
    return this.buf.readInt32BE(at);
  }

  /** Element count of an array. */
  count() {
    const n = this.i32();
    if (n < 0) throw new NbtError('Negative array length in NBT data');
    return n;
  }

  string() {
    const at = this.pos;
    this.advance(2);
    const len = this.buf.readUInt16BE(at);
    this.advance(len);
    return decodeString(this.buf, at + 2, at + 2 + len);
  }

  /** Tag names are plain ASCII in practice; latin1 is the fast path. */
  key() {
    const at = this.pos;
    this.advance(2);
    const len = this.buf.readUInt16BE(at);
    this.advance(len);
    return this.buf.latin1Slice(at + 2, at + 2 + len);
  }

  skipString() {
    const at = this.pos;
    this.advance(2);
    this.advance(this.buf.readUInt16BE(at));
  }

  /** Steps into the root compound. */
  enterRoot() {
    if (this.u8() !== T.COMPOUND) throw new NbtError('Not NBT data (the root is not a compound)');
    this.skipString();
  }

  /** Reads a list header. */
  list() {
    const type = this.u8();
    const n = this.i32();
    return { type, n: n > 0 ? n : 0 };
  }

  enter() {
    if (++this.depth > MAX_DEPTH) throw new NbtError('NBT data is nested too deeply');
  }

  leave() { this.depth--; }

  skip(type) {
    const fixed = FIXED[type];
    if (fixed) { this.advance(fixed); return; }
    switch (type) {
      case T.BYTE_ARRAY: this.advance(this.count()); return;
      case T.STRING: this.skipString(); return;
      case T.INT_ARRAY: this.advance(this.count() * 4); return;
      case T.LONG_ARRAY: this.advance(this.count() * 8); return;
      case T.LIST: {
        const { type: et, n } = this.list();
        if (n === 0) return;
        if (FIXED[et]) { this.advance(n * FIXED[et]); return; }
        if (et === T.END) throw new NbtError('List of nothing with a length');
        this.enter();
        for (let i = 0; i < n; i++) this.skip(et);
        this.leave();
        return;
      }
      case T.COMPOUND: {
        this.enter();
        for (let t; (t = this.u8()) !== T.END;) { this.skipString(); this.skip(t); }
        this.leave();
        return;
      }
      default: throw new NbtError(`Unknown NBT tag type ${type}`);
    }
  }

  // In-place edits. Each one consumes the value it changes.
  setInt(v) { const at = this.pos; this.advance(4); this.buf.writeInt32BE(v | 0, at); }
  addInt(d) { const at = this.pos; this.advance(4); this.buf.writeInt32BE((this.buf.readInt32BE(at) + d) | 0, at); }
}

// ── Typed tree, for small files ──────────────────────────────────────────────
// Every value is { type, value }. Lists also carry elementType. Longs are BigInt.

function parse(buf) {
  const c = new NbtCursor(buf);
  if (c.u8() !== T.COMPOUND) throw new NbtError('Not NBT data (the root is not a compound)');
  const name = c.string();
  return { name, root: { type: T.COMPOUND, value: readPayload(c, T.COMPOUND).value } };
}

function readPayload(c, type) {
  const at = c.pos;
  const { buf } = c;
  switch (type) {
    case T.BYTE: c.advance(1); return { type, value: buf.readInt8(at) };
    case T.SHORT: c.advance(2); return { type, value: buf.readInt16BE(at) };
    case T.INT: c.advance(4); return { type, value: buf.readInt32BE(at) };
    case T.LONG: c.advance(8); return { type, value: buf.readBigInt64BE(at) };
    case T.FLOAT: c.advance(4); return { type, value: buf.readFloatBE(at) };
    case T.DOUBLE: c.advance(8); return { type, value: buf.readDoubleBE(at) };
    case T.STRING: return { type, value: c.string() };
    case T.BYTE_ARRAY: { const n = c.count(); const s = c.pos; c.advance(n); return { type, value: Buffer.from(buf.subarray(s, s + n)) }; }
    case T.INT_ARRAY: {
      const n = c.count(); const s = c.pos; c.advance(n * 4);
      const value = []; for (let i = 0; i < n; i++) value.push(buf.readInt32BE(s + i * 4));
      return { type, value };
    }
    case T.LONG_ARRAY: {
      const n = c.count(); const s = c.pos; c.advance(n * 8);
      const value = []; for (let i = 0; i < n; i++) value.push(buf.readBigInt64BE(s + i * 8));
      return { type, value };
    }
    case T.LIST: {
      const { type: elementType, n } = c.list();
      if (n > 0 && elementType === T.END) throw new NbtError('List of nothing with a length');
      c.enter();
      const value = [];
      // Lists inside lists keep their full tag, because each one has its own element type.
      for (let i = 0; i < n; i++) { const el = readPayload(c, elementType); value.push(elementType === T.LIST ? el : el.value); }
      c.leave();
      return { type, elementType, value };
    }
    case T.COMPOUND: {
      c.enter();
      const value = new Map();
      for (let t; (t = c.u8()) !== T.END;) { const k = c.string(); value.set(k, readPayload(c, t)); }
      c.leave();
      return { type, value };
    }
    default: throw new NbtError(`Unknown NBT tag type ${type}`);
  }
}

function serialize({ name, root }) {
  const parts = [];
  const u8 = (v) => parts.push(Buffer.from([v & 0xff]));
  const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v | 0); parts.push(b); };
  const str = (s) => { const e = encodeString(s); const b = Buffer.alloc(2); b.writeUInt16BE(e.length); parts.push(b, e); };
  const write = (tag) => {
    switch (tag.type) {
      case T.BYTE: u8(tag.value); return;
      case T.SHORT: { const b = Buffer.alloc(2); b.writeInt16BE(tag.value); parts.push(b); return; }
      case T.INT: i32(tag.value); return;
      case T.LONG: { const b = Buffer.alloc(8); b.writeBigInt64BE(tag.value); parts.push(b); return; }
      case T.FLOAT: { const b = Buffer.alloc(4); b.writeFloatBE(tag.value); parts.push(b); return; }
      case T.DOUBLE: { const b = Buffer.alloc(8); b.writeDoubleBE(tag.value); parts.push(b); return; }
      case T.STRING: str(tag.value); return;
      case T.BYTE_ARRAY: i32(tag.value.length); parts.push(Buffer.from(tag.value)); return;
      case T.INT_ARRAY: i32(tag.value.length); tag.value.forEach(i32); return;
      case T.LONG_ARRAY: i32(tag.value.length); tag.value.forEach((v) => write({ type: T.LONG, value: v })); return;
      case T.LIST: {
        u8(tag.elementType); i32(tag.value.length);
        tag.value.forEach((v) => write(tag.elementType === T.LIST ? v : { type: tag.elementType, value: v }));
        return;
      }
      case T.COMPOUND:
        for (const [k, v] of tag.value) { u8(v.type); str(k); write(v); }
        u8(T.END);
        return;
      default: throw new NbtError(`Cannot write NBT tag type ${tag.type}`);
    }
  };
  u8(T.COMPOUND); str(name); write(root);
  return Buffer.concat(parts);
}

/** Follows a path of compound keys: get(tree, 'Data', 'Version', 'Name'). */
function get(tree, ...keys) {
  let tag = tree.root || tree;
  for (const k of keys) {
    if (!tag || tag.type !== T.COMPOUND) return undefined;
    tag = tag.value.get(k);
  }
  return tag;
}

module.exports = { T, NbtCursor, NbtError, parse, serialize, get, decodeString, encodeString };
