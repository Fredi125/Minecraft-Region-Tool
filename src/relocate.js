'use strict';
/**
 * Moves a chunk to other coordinates by rewriting every absolute position
 * stored inside it. Terrain itself is stored relative to the chunk, so it
 * needs no change; the things living in it do:
 *
 *   region/    chunk position, block entities (chests, signs, spawners...),
 *              scheduled ticks, structure data, and mobs in saves before 1.17
 *   entities/  chunk position and every mob, item, painting... (1.17 and later)
 *   poi/       beds, job sites, bells, portals (1.14 and later)
 *
 * Edits overwrite numbers in place and unknown data is never touched, with one
 * careful exception for mods, see "Mods" below.
 *
 * Healing: region files that were renamed by hand, or merged with version 1 of
 * this tool, contain chunks whose contents still point at the old place. Region
 * renames always shift by a multiple of 512 blocks, so the original offset can be
 * worked out exactly and corrected along the way. Running relocate() with a zero
 * move therefore repairs such a chunk, and stats.healed tells whether it had to.
 *
 * @typedef {object} Move
 * @property {number} cx  destination chunk X
 * @property {number} cz  destination chunk Z
 * @property {number} dx  shift in blocks (a multiple of 16)
 * @property {number} dz  shift in blocks (a multiple of 16)
 * @property {string} dim dimension the chunk comes from, e.g. "minecraft:overworld"
 * @property {Object<string,{dx:number,dz:number}>} [elsewhere] shifts for positions
 *           that point into another dimension of the same world (lodestone compasses...)
 * @property {number} [salt] when set, entities get new UUIDs derived from it
 */

const { T, NbtCursor, NbtError } = require('./nbt');

// ── Known absolute positions inside entities, block entities and items ───────
// Names cover saves from 1.2 up to 26.x; older and newer spellings coexist.

/** Plain integers, one tag per axis. */
const INT_X = new Set(['TileX', 'SleepingX', 'HomePosX', 'TravelPosX', 'TreasurePosX', 'BoundX', 'AX', 'APX', 'xTile']);
const INT_Z = new Set(['TileZ', 'SleepingZ', 'HomePosZ', 'TravelPosZ', 'TreasurePosZ', 'BoundZ', 'AZ', 'APZ', 'zTile']);

/** Block positions: { X, Y, Z } before 1.20.5, [x, y, z] since. */
const BLOCK_POS = new Set([
  'HivePos', 'FlowerPos', 'BeamTarget', 'Leash', 'WanderTarget', 'PatrolTarget', 'ExitPortal',
  'hive_pos', 'flower_pos', 'beam_target', 'leash', 'wander_target', 'patrol_target', 'exit_portal',
  'block_pos', 'sleeping_pos', 'home_pos', 'anchor_pos', 'bound_pos', 'travel_pos', 'treasure_pos',
]);

/** Tags whose nested entities may carry a real spawn position. */
const SPAWNER = new Set(['SpawnData', 'SpawnPotentials', 'spawn_data', 'spawn_potentials', 'normal_config', 'ominous_config']);

function newStats() {
  return { blockEntities: 0, entities: 0, ticks: 0, structures: 0, points: 0, modded: 0, unsure: 0, healed: 0, clashes: [] };
}

/**
 * How far a value has strayed, as a multiple of `step`. Anything legitimately
 * stored in a chunk is close to it, so for healthy data this is always 0.
 */
const strayed = (value, here, step) => step * Math.round((here - value) / step);

// ── Entry points ─────────────────────────────────────────────────────────────

/**
 * @param {'region'|'entities'|'poi'} kind
 * @param {Buffer} nbt decompressed chunk, changed in place
 * @param {Move} move
 * @returns {{ nbt: Buffer, stats: object }} nbt is the same buffer, unless healing had to
 *          drop a duplicate block entity
 */
function relocate(kind, nbt, move) {
  const c = new NbtCursor(nbt);
  const stats = newStats();
  // Where the chunk is stored now. "here" is its centre, in blocks.
  const srcX = move.cx - move.dx / 16, srcZ = move.cz - move.dz / 16;
  const m = { ...move, srcX, srcZ, hereX: srcX * 16 + 8, hereZ: srcZ * 16 + 8 };
  c.enterRoot();
  if (kind === 'region') {
    const found = { x: false, z: false, stray: false, cuts: null };
    chunk(c, m, stats, found);
    if (!found.x || !found.z) throw new NbtError('chunk has no position');
    if (found.stray) stats.healed++; // the game discards a chunk that claims to be elsewhere
    if (found.cuts) nbt = cut(nbt, found.cuts);
  } else if (kind === 'entities') {
    if (!entityChunk(c, m, stats)) throw new NbtError('entity chunk has no position');
  } else poiChunk(c, m, stats);
  return { nbt, stats };
}

/** Reads the position a stored chunk claims to have: [cx, cz], or null for POI. */
function positionOf(kind, nbt) {
  const c = new NbtCursor(nbt);
  c.enterRoot();
  let x = null, z = null;
  const walk = () => {
    for (let t; (t = c.u8()) !== T.END;) {
      const k = c.key();
      if (kind === 'region' && k === 'Level' && t === T.COMPOUND) walk();
      else if (kind === 'region' && k === 'xPos' && t === T.INT) x = c.i32();
      else if (kind === 'region' && k === 'zPos' && t === T.INT) z = c.i32();
      else if (kind === 'entities' && k === 'Position' && t === T.INT_ARRAY) {
        const n = c.count(); const at = c.pos; c.advance(n * 4);
        if (n === 2) { x = c.buf.readInt32BE(at); z = c.buf.readInt32BE(at + 4); }
      } else c.skip(t);
    }
  };
  walk();
  if (c.pos !== nbt.length) throw new NbtError('unexpected data after the end of the chunk');
  return x === null || z === null ? null : [x, z];
}

// ── region/ ──────────────────────────────────────────────────────────────────

function chunk(c, m, s, found) {
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    switch (k) {
      case 'Level': // saves before 1.18 wrap everything in "Level"
        if (t === T.COMPOUND) { chunk(c, m, s, found); continue; }
        break;
      case 'xPos': if (t === T.INT) { found.stray = c.buf.readInt32BE(c.pos) !== m.srcX || found.stray; c.setInt(m.cx); found.x = true; continue; } break;
      case 'zPos': if (t === T.INT) { found.stray = c.buf.readInt32BE(c.pos) !== m.srcZ || found.stray; c.setInt(m.cz); found.z = true; continue; } break;
      case 'block_entities': case 'TileEntities':
        if (t === T.LIST) { found.cuts = blockEntities(c, m, s) || found.cuts; continue; }
        break;
      case 'block_ticks': case 'fluid_ticks': case 'TileTicks': case 'LiquidTicks':
        if (t === T.LIST) { eachCompound(c, () => tick(c, m, s)); continue; }
        break;
      case 'Entities': case 'entities': // before 1.17, and unfinished chunks since
        if (t === T.LIST) { eachCompound(c, () => entity(c, m, s)); continue; }
        break;
      case 'structures': case 'Structures':
        if (t === T.COMPOUND) { structures(c, m, s); continue; }
        break;
      case 'UpgradeData': case 'upgrade_data':
        if (t === T.COMPOUND) { upgradeData(c, m, s); continue; }
        break;
      default:
    }
    c.skip(t);
  }
}

/** Before 1.18 a chunk also keeps ticks from up to two blocks outside its border. */
function tick(c, m, s) {
  s.ticks++;
  let stray = 0;
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT && k === 'x') stray |= shiftNear(c, m.hereX, m.dx);
    else if (t === T.INT && k === 'z') stray |= shiftNear(c, m.hereZ, m.dz);
    else c.skip(t);
  }
  if (stray) s.healed++;
}

/** Shifts one block coordinate that must lie near `here`. Returns what had to be healed. */
function shiftNear(c, here, d) {
  const at = c.pos;
  c.advance(4);
  const v = c.buf.readInt32BE(at);
  const off = strayed(v, here, 512);
  c.buf.writeInt32BE((v + off + d) | 0, at);
  return off;
}

function upgradeData(c, m, s) {
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.LIST && (k === 'neighbor_block_ticks' || k === 'neighbor_fluid_ticks')) eachCompound(c, () => tick(c, m, s));
    else c.skip(t);
  }
}

function structures(c, m, s) {
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key().toLowerCase();
    if (t === T.COMPOUND && k === 'starts') {
      for (let u; (u = c.u8()) !== T.END;) {
        c.skipString();
        if (u === T.COMPOUND) structureStart(c, m, s); else c.skip(u);
      }
    } else if (t === T.COMPOUND && k === 'references') {
      for (let u; (u = c.u8()) !== T.END;) {
        c.skipString();
        if (u === T.LONG_ARRAY) chunkRefs(c, m, s); else c.skip(u);
      }
    } else c.skip(t);
  }
}

/**
 * Chunk positions packed into longs: Z in the high half, X in the low half.
 * They name the chunks nearby (at most 8 away) where a structure starts.
 */
function chunkRefs(c, m, s) {
  const n = c.count();
  const at = c.pos;
  c.advance(n * 8);
  for (let i = 0; i < n; i++) {
    const zAt = at + i * 8, xAt = zAt + 4;
    const x = c.buf.readInt32BE(xAt), z = c.buf.readInt32BE(zAt);
    const ox = strayed(x, m.srcX, 32), oz = strayed(z, m.srcZ, 32);
    if (ox || oz) s.healed++;
    c.buf.writeInt32BE((x + ox + m.dx / 16) | 0, xAt);
    c.buf.writeInt32BE((z + oz + m.dz / 16) | 0, zAt);
  }
}

/** A structure is always stored in the very chunk it starts in. */
function structureStart(c, m, s) {
  const begin = c.pos;
  let x = null, z = null;
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT && k === 'ChunkX') x = c.i32();
    else if (t === T.INT && k === 'ChunkZ') z = c.i32();
    else c.skip(t);
  }
  if (x === null || z === null) return; // a placeholder for "no structure here"
  s.structures++;
  if (x !== m.srcX || z !== m.srcZ) s.healed++;
  const own = { dx: (m.cx - x) * 16, dz: (m.cz - z) * 16 };

  c.pos = begin;
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT && k === 'ChunkX') c.setInt(m.cx);
    else if (t === T.INT && k === 'ChunkZ') c.setInt(m.cz);
    else if (t === T.INT_ARRAY && k === 'BB') box(c, own);
    else if (t === T.LIST && k === 'Children') eachCompound(c, () => structurePiece(c, own));
    else if (t === T.LIST && k === 'Processed') eachCompound(c, () => chunkXZ(c, own));
    else c.skip(t);
  }
}

function structurePiece(c, m) {
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT_ARRAY && k === 'BB') box(c, m);
    else if (t === T.INT && (k === 'PosX' || k === 'TPX')) c.addInt(m.dx);
    else if (t === T.INT && (k === 'PosZ' || k === 'TPZ')) c.addInt(m.dz);
    else if (t === T.LIST && k === 'Entrances') {
      const { type, n } = c.list();
      for (let i = 0; i < n; i++) if (type === T.INT_ARRAY) box(c, m); else c.skip(type);
    } else if (t === T.LIST && k === 'junctions') {
      eachCompound(c, () => {
        for (let u; (u = c.u8()) !== T.END;) {
          const j = c.key();
          if (u === T.INT && j === 'source_x') c.addInt(m.dx);
          else if (u === T.INT && j === 'source_z') c.addInt(m.dz);
          else c.skip(u);
        }
      });
    } else c.skip(t);
  }
}

function chunkXZ(c, m) {
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT && k === 'X') c.addInt(m.dx / 16);
    else if (t === T.INT && k === 'Z') c.addInt(m.dz / 16);
    else c.skip(t);
  }
}

/** Bounding box: [minX, minY, minZ, maxX, maxY, maxZ]. */
function box(c, m) {
  const n = c.count();
  const at = c.pos;
  c.advance(n * 4);
  if (n !== 6) return;
  addAt(c.buf, at, m.dx); addAt(c.buf, at + 8, m.dz);
  addAt(c.buf, at + 12, m.dx); addAt(c.buf, at + 20, m.dz);
}

// ── poi/ ─────────────────────────────────────────────────────────────────────

function poiChunk(c, m, s) {
  const into = (names, last) => {
    for (let t; (t = c.u8()) !== T.END;) {
      const k = c.key();
      if (t === T.COMPOUND && (names[0] === '*' || k === names[0])) {
        if (names.length > 1) into(names.slice(1), last); else last();
      } else c.skip(t);
    }
  };
  // Data > Sections > "<section y>" > Records > pos
  into(['Data', 'Sections', '*'], () => {
    for (let t; (t = c.u8()) !== T.END;) {
      const k = c.key();
      if (t !== T.LIST || k !== 'Records') { c.skip(t); continue; }
      eachCompound(c, () => {
        for (let u; (u = c.u8()) !== T.END;) {
          if (c.key() === 'pos' && u === T.INT_ARRAY) point(c, m, s); else c.skip(u);
        }
      });
    }
  });
}

/** Beds, job sites and portals lie inside their chunk by definition. */
function point(c, m, s) {
  const n = c.count();
  const at = c.pos;
  c.advance(n * 4);
  if (n !== 3) return;
  s.points++;
  const x = c.buf.readInt32BE(at), z = c.buf.readInt32BE(at + 8);
  if (x >> 4 !== m.srcX || z >> 4 !== m.srcZ) s.healed++;
  c.buf.writeInt32BE(m.cx * 16 + (x & 15), at);
  c.buf.writeInt32BE(m.cz * 16 + (z & 15), at + 8);
}

// ── entities/ ────────────────────────────────────────────────────────────────

function entityChunk(c, m, s) {
  let found = false;
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT_ARRAY && k === 'Position') {
      const n = c.count();
      const at = c.pos;
      c.advance(n * 4);
      if (n !== 2) continue;
      if (c.buf.readInt32BE(at) !== m.srcX || c.buf.readInt32BE(at + 4) !== m.srcZ) s.healed++;
      c.buf.writeInt32BE(m.cx, at); c.buf.writeInt32BE(m.cz, at + 4);
      found = true;
    } else if (t === T.LIST && (k === 'Entities' || k === 'entities')) eachCompound(c, () => entity(c, m, s));
    else c.skip(t);
  }
  return found;
}

function entity(c, m, s, vehicle) {
  s.entities++;
  c.enter();
  const own = vehicle || entityShift(c, m, s);
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.LIST && k === 'Pos') coordinateList(c, own);
    else if (t === T.LIST && k === 'Passengers') eachCompound(c, () => entity(c, m, s, own));
    else if (m.salt && t === T.INT_ARRAY && k === 'UUID') newUuid(c, m.salt);
    else if (m.salt && t === T.LONG && (k === 'UUIDMost' || k === 'UUIDLeast')) newUuidHalf(c, m.salt, k === 'UUIDMost');
    else inner(c, own, s, t, k, false);
  }
  c.leave();
}

/** Looks ahead for the entity's position and works out its shift. */
function entityShift(c, m, s) {
  const begin = c.pos;
  let own = m;
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t !== T.LIST || k !== 'Pos') { c.skip(t); continue; }
    const { type, n } = c.list();
    if (type === T.DOUBLE && n === 3) {
      const x = c.buf.readDoubleBE(c.pos), z = c.buf.readDoubleBE(c.pos + 16);
      const ox = strayed(x, m.hereX, 512) || 0, oz = strayed(z, m.hereZ, 512) || 0;
      if (ox || oz) s.healed++;
      own = { ...m, dx: m.dx + ox, dz: m.dz + oz, hereX: Math.floor(x), hereZ: Math.floor(z) };
    }
    break;
  }
  c.pos = begin;
  return own;
}

/**
 * The list of block entities. Each lies inside its chunk by definition, so its
 * position follows from the chunk's. Returns what to cut out if healing leaves
 * two of them on the same block.
 */
function blockEntities(c, m, s) {
  const { type, n } = c.list();
  const countAt = c.pos - 4;
  if (n === 0) return null;
  c.enter();
  const all = [];
  for (let i = 0; i < n; i++) if (type === T.COMPOUND) all.push(blockEntity(c, m, s)); else c.skip(type);
  c.leave();
  if (!all.some((b) => b.healed)) return null;

  // The game may have replaced an unreachable chest with a new, empty one and kept
  // both. Keep the one with contents; if both have some, the one in use today wins.
  // Where neither is known to have any (a banner, say), the one that says more does.
  const best = new Map();
  const drop = [];
  for (const b of all) {
    const key = `${b.x},${b.y},${b.z}`;
    const other = best.get(key);
    if (!other) { best.set(key, b); continue; }
    let win = b, lose = other;
    if (b.full && other.full) {
      if (b.healed && !other.healed) { win = other; lose = b; }
      s.clashes.push({ x: b.x, y: b.y, z: b.z });
    } else if (other.full || (!b.full && other.end - other.start >= b.end - b.start)) { win = other; lose = b; }
    best.set(key, win);
    drop.push(lose);
  }
  return drop.length ? { countAt, count: n - drop.length, drop } : null;
}

function blockEntity(c, m, s) {
  s.blockEntities++;
  c.enter();
  const start = c.pos;
  let xAt = -1, zAt = -1, y = 0, full = false;
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT && k === 'x') { xAt = c.pos; c.advance(4); }
    else if (t === T.INT && k === 'z') { zAt = c.pos; c.advance(4); }
    else if (t === T.INT && k === 'y') y = c.i32();
    else full = hasContents(c, t, k) || full;
  }
  const end = c.pos;
  if (xAt < 0 || zAt < 0) { c.leave(); return { start, end, x: null, y, z: null, full, healed: false }; }

  const oldX = c.buf.readInt32BE(xAt), oldZ = c.buf.readInt32BE(zAt);
  const x = m.cx * 16 + (oldX & 15), z = m.cz * 16 + (oldZ & 15);
  const healed = oldX >> 4 !== m.srcX || oldZ >> 4 !== m.srcZ;
  if (healed) s.healed++;
  const own = { ...m, dx: x - oldX, dz: z - oldZ, hereX: oldX, hereZ: oldZ };

  c.pos = start;
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT && k === 'x') c.setInt(x);
    else if (t === T.INT && k === 'z') c.setInt(z);
    else inner(c, own, s, t, k, false);
  }
  c.leave();
  return { start, end, x, y, z, full, healed };
}

/** Reads past one tag of a block entity and tells whether it is something a player put there. */
function hasContents(c, t, k) {
  const at = c.pos;
  let found = false;
  if (t === T.LIST && FILLED_LIST.has(k)) found = c.list().n > 0;
  else if (t === T.COMPOUND && FILLED_COMPOUND.has(k)) found = c.u8() !== T.END;
  else if (t === T.STRING && FILLED_TEXT.has(k)) found = !BLANK.has(c.string());
  else if (t === T.COMPOUND && (k === 'front_text' || k === 'back_text')) {
    for (let u; (u = c.u8()) !== T.END;) {
      if (c.key() !== 'messages' || u !== T.LIST) { c.skip(u); continue; }
      const { type, n } = c.list();
      for (let i = 0; i < n; i++) if (type === T.STRING) found = !BLANK.has(c.string()) || found; else { found = true; c.skip(type); }
    }
  }
  c.pos = at;
  c.skip(t);
  return found;
}
const FILLED_LIST = new Set(['Items', 'Bees', 'bees', 'Patterns', 'patterns', 'sherds', 'Sherds']);
const FILLED_COMPOUND = new Set(['RecordItem', 'Book', 'item', 'Owner', 'SkullOwner', 'profile']);
const FILLED_TEXT = new Set(['Text1', 'Text2', 'Text3', 'Text4', 'Command', 'LootTable', 'CustomName', 'ExtraType']);
/** An empty line on a sign, as different versions write it. */
const BLANK = new Set(['', '""', 'null', '{"text":""}']);

/** Removes list elements by copying everything around them. */
function cut(nbt, { countAt, count, drop }) {
  nbt.writeInt32BE(count, countAt);
  const parts = [];
  let from = 0;
  for (const { start, end } of drop.sort((a, b) => a.start - b.start)) { parts.push(nbt.subarray(from, start)); from = end; }
  parts.push(nbt.subarray(from));
  return Buffer.concat(parts);
}

// ── Anything nested inside an entity or block entity ─────────────────────────

/** Handles one named tag. `spawner` is true inside a mob spawner's entity templates. */
function inner(c, m, s, t, k, spawner) {
  switch (t) {
    case T.INT:
      if (INT_X.has(k)) c.addInt(m.dx);
      else if (INT_Z.has(k)) c.addInt(m.dz);
      else c.skip(t);
      return;
    case T.INT_ARRAY:
      if (BLOCK_POS.has(k)) posArray(c, m.dx, m.dz);
      else shiftIfModded(c, m, s);
      return;
    case T.LONG:
      packedIfModded(c, m, s);
      return;
    case T.COMPOUND:
      if (BLOCK_POS.has(k)) xyz(c, m.dx, m.dz);
      else innerCompound(c, m, s, spawner || SPAWNER.has(k));
      return;
    case T.LIST: {
      if (k === 'Paper.Origin' || (spawner && k === 'Pos')) { coordinateList(c, m); return; }
      innerList(c, m, s, spawner || SPAWNER.has(k));
      return;
    }
    default: c.skip(t);
  }
}

function innerList(c, m, s, spawner) {
  const { type, n } = c.list();
  if (n === 0) return;
  c.enter();
  for (let i = 0; i < n; i++) {
    if (type === T.COMPOUND) innerCompound(c, m, s, spawner);
    else if (type === T.LIST) innerList(c, m, s, spawner);
    else if (type === T.INT_ARRAY) shiftIfModded(c, m, s);
    else c.skip(type);
  }
  c.leave();
}

/**
 * Besides plain nested tags this recognises two shapes the game uses for
 * "a position in some dimension": { dimension, pos } (villager memories,
 * lodestone compasses since 1.20.5) and { LodestonePos, LodestoneDimension }.
 * The dimension may come after the position, so shifting waits until the end.
 */
function innerCompound(c, m, s, spawner) {
  let dim = null, posAt = -1, posType = 0, lodeDim = null, lodeAt = -1;
  let xAt = -1, yAt = -1, zAt = -1;
  c.enter();
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (k === 'dimension' && t === T.STRING) dim = c.string();
    else if (k === 'LodestoneDimension' && t === T.STRING) lodeDim = c.string();
    else if (k === 'pos' && (t === T.INT_ARRAY || t === T.LIST)) { posAt = c.pos; posType = t; c.skip(t); }
    else if (k === 'LodestonePos' && t === T.COMPOUND) { lodeAt = c.pos; c.skip(t); }
    else if (t === T.INT && k === 'X') { xAt = c.pos; c.skip(t); }
    else if (t === T.INT && k === 'Y') { yAt = c.pos; c.skip(t); }
    else if (t === T.INT && k === 'Z') { zAt = c.pos; c.skip(t); }
    else inner(c, m, s, t, k, spawner);
  }
  c.leave();

  if (posAt >= 0) {
    const d = shiftFor(m, dim);
    const sub = new NbtCursor(c.buf, posAt);
    if (posType === T.INT_ARRAY) posArray(sub, d.dx, d.dz); else coordinateList(sub, d);
  }
  if (lodeAt >= 0) {
    const d = shiftFor(m, lodeDim);
    xyz(new NbtCursor(c.buf, lodeAt), d.dx, d.dz);
  }
  if (xAt >= 0 && yAt >= 0 && zAt >= 0) moddedPair(c.buf, xAt, zAt, m, s);
}

/** The shift that applies to a position in dimension `dim` (null: the chunk's own). */
function shiftFor(m, dim) {
  if (dim === null) return m;
  const id = dim.includes(':') ? dim : `minecraft:${dim}`;
  if (id === m.dim) return m;
  return (m.elsewhere && m.elsewhere[id]) || { dx: 0, dz: 0 };
}

// ── Mods ─────────────────────────────────────────────────────────────────────
// Modded machines often remember positions (their controller, linked blocks...)
// under names this tool cannot know. They use the game's own helpers, so the
// shape is familiar: { X, Y, Z }, [x, y, z] or one packed long. But the same
// shapes are also used for relative offsets such as "two blocks up".
//
// A number is only treated as a position when there is no doubt: it points close
// to the chunk it is stored in AND that chunk is far enough from 0,0 that a small
// relative offset could not look the same. Near 0,0 values are left alone and
// counted, so the report can mention them.

const NEAR = 128;
const FAR = 512;

function moddedPair(buf, xAt, zAt, m, s) {
  const x = buf.readInt32BE(xAt), z = buf.readInt32BE(zAt);
  const verdict = judge(x, z, m);
  if (verdict === 1) { addAt(buf, xAt, m.dx); addAt(buf, zAt, m.dz); s.modded++; } else if (verdict === 0) s.unsure++;
}

/** 1: certainly a position, 0: could be, -1: no. */
function judge(x, z, m) {
  if (Math.abs(x - m.hereX) > NEAR || Math.abs(z - m.hereZ) > NEAR) return -1;
  return Math.max(Math.abs(m.hereX), Math.abs(m.hereZ)) > FAR ? 1 : 0;
}

function shiftIfModded(c, m, s) {
  const n = c.count();
  const at = c.pos;
  c.advance(n * 4);
  if (n === 3) moddedPair(c.buf, at, at + 8, m, s);
}

/** A block position packed into a long: 26 bits X, 26 bits Z, 12 bits Y. */
function packedIfModded(c, m, s) {
  const at = c.pos;
  c.advance(8);
  const hi = c.buf.readInt32BE(at), lo = c.buf.readUInt32BE(at + 4);
  const x = hi >> 6;
  // Timers and dates decode to an X near zero, so X itself has to be far out.
  if (Math.abs(x) <= FAR - NEAR) return;
  const z = ((((hi & 0x3f) << 20) | (lo >>> 12)) << 6) >> 6;
  if (judge(x, z, m) !== 1) return;
  const nx = BigInt.asUintN(26, BigInt(x + m.dx)), nz = BigInt.asUintN(26, BigInt(z + m.dz));
  c.buf.writeBigUInt64BE((nx << 38n) | (nz << 12n) | BigInt(lo & 0xfff), at);
  s.modded++;
}

// ── Small helpers ────────────────────────────────────────────────────────────

function eachCompound(c, fn) {
  const { type, n } = c.list();
  if (n === 0) return;
  c.enter();
  for (let i = 0; i < n; i++) if (type === T.COMPOUND) fn(); else c.skip(type);
  c.leave();
}

function addAt(buf, at, d) { buf.writeInt32BE((buf.readInt32BE(at) + d) | 0, at); }

function posArray(c, dx, dz) {
  const n = c.count();
  const at = c.pos;
  c.advance(n * 4);
  if (n !== 3) return;
  addAt(c.buf, at, dx);
  addAt(c.buf, at + 8, dz);
}

/** A list of three doubles (or ints): x, y, z. */
function coordinateList(c, d) {
  const { type, n } = c.list();
  const at = c.pos;
  if (type === T.DOUBLE) {
    c.advance(n * 8);
    if (n !== 3) return;
    c.buf.writeDoubleBE(c.buf.readDoubleBE(at) + d.dx, at);
    c.buf.writeDoubleBE(c.buf.readDoubleBE(at + 16) + d.dz, at + 16);
  } else if (type === T.INT) {
    c.advance(n * 4);
    if (n === 3) { addAt(c.buf, at, d.dx); addAt(c.buf, at + 8, d.dz); }
  } else for (let i = 0; i < n; i++) c.skip(type);
}

/** A compound with integer X, Y and Z. */
function xyz(c, dx, dz) {
  for (let t; (t = c.u8()) !== T.END;) {
    const k = c.key();
    if (t === T.INT && k === 'X') c.addInt(dx);
    else if (t === T.INT && k === 'Z') c.addInt(dz);
    else c.skip(t);
  }
}

// ── New identities for copied entities ───────────────────────────────────────
// Two entities with the same UUID cannot exist at once; the game silently drops
// one. When the same source is placed twice, the copy gets fresh but repeatable
// UUIDs: the same salt always gives the same result.

function mix(h, v) {
  h = Math.imul(h ^ (v | 0), 0x9e3779b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  return (h ^ (h >>> 13)) | 0;
}

function newUuid(c, salt) {
  const n = c.count();
  const at = c.pos;
  c.advance(n * 4);
  if (n !== 4) return;
  scramble(c.buf, at, salt, true);
  scramble(c.buf, at + 8, salt, false);
}

/** Before 1.16 the two halves were separate longs, so each half is hashed on its own. */
function newUuidHalf(c, salt, most) {
  const at = c.pos;
  c.advance(8);
  scramble(c.buf, at, salt, most);
}

function scramble(buf, at, salt, most) {
  const a = buf.readInt32BE(at), b = buf.readInt32BE(at + 4);
  let hi = mix(mix(salt, a), b);
  let lo = mix(mix(salt ^ 0x5bd1e995, b), a);
  if (most) lo = (lo & ~0xf000) | 0x4000; // version 4 (random)
  else hi = (hi & 0x3fffffff) | 0x80000000; // variant
  buf.writeInt32BE(hi | 0, at);
  buf.writeInt32BE(lo | 0, at + 4);
}

module.exports = { relocate, positionOf, newStats };
