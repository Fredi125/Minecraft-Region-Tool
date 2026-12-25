'use strict';
/** Everything that has to move with a chunk, and everything that must not. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { relocate, positionOf } = require('../src/relocate');
const H = require('./helpers');

// From chunk 100, -50 to 164, -18: 64 chunks east and 32 south.
const X = 1600, Z = -800, DX = 1024, DZ = 512;
const move = (more = {}) => ({ cx: 164, cz: -18, dx: DX, dz: DZ, dim: 'minecraft:overworld', ...more });
const run = (kind, nbt, more) => { const r = relocate(kind, Buffer.from(nbt), move(more)); return { out: H.plain(r.nbt), stats: r.stats }; };
const pos = (x, y, z) => H.compound({ X: H.int(x), Y: H.int(y), Z: H.int(z) });

test('a modern chunk moves completely', () => {
  const { out, stats } = run('region', H.chunk(100, -50, {
    block_entities: H.compounds({ id: H.text('minecraft:chest'), x: H.int(X + 3), y: H.int(64), z: H.int(Z + 15), Items: H.compounds({ id: H.text('minecraft:apple') }) }),
    block_ticks: H.compounds({ i: H.text('minecraft:water'), x: H.int(X), y: H.int(5), z: H.int(Z) }), fluid_ticks: H.compounds({ x: H.int(X + 1), y: H.int(5), z: H.int(Z + 1) }),
    structures: H.compound({
      References: H.compound({ 'minecraft:mineshaft': H.longs((BigInt(-49) << 32n) | 101n, (BigInt(-50) << 32n) | 100n) }),
      starts: H.compound({
        'minecraft:mineshaft': H.compound({ id: H.text('minecraft:mineshaft'), ChunkX: H.int(100), ChunkZ: H.int(-50), Children: H.compounds({ BB: H.ints(X, 10, Z, X + 5, 15, Z + 5), TPX: H.int(X), TPY: H.int(10), TPZ: H.int(Z), Entrances: H.list(H.T.INT_ARRAY, H.ints(X, 1, Z, X, 2, Z)), junctions: H.compounds({ source_x: H.int(X), source_ground_y: H.int(1), source_z: H.int(Z) }) }) }),
        'minecraft:igloo': H.compound({ id: H.text('INVALID') }),
      }),
    }),
    UpgradeData: H.compound({ neighbor_block_ticks: H.compounds({ x: H.int(X), y: H.int(1), z: H.int(Z) }) }),
    Heightmaps: H.compound({ WORLD_SURFACE: H.longs(1, 2, 3) }), InhabitedTime: H.long(77),
  }));
  assert.equal(out.xPos, 164); assert.equal(out.zPos, -18); assert.equal(out.yPos, -4);
  assert.deepEqual([out.block_entities[0].x, out.block_entities[0].y, out.block_entities[0].z], [X + 3 + DX, 64, Z + 15 + DZ]);
  assert.deepEqual([out.block_ticks[0].x, out.block_ticks[0].z, out.fluid_ticks[0].x, out.fluid_ticks[0].z], [X + DX, Z + DZ, X + 1 + DX, Z + 1 + DZ]);
  assert.deepEqual(out.structures.References['minecraft:mineshaft'], [(BigInt(-17) << 32n) | 165n, (BigInt(-18) << 32n) | 164n]);
  const start = out.structures.starts['minecraft:mineshaft'], piece = start.Children[0];
  assert.deepEqual([start.ChunkX, start.ChunkZ], [164, -18]);
  assert.deepEqual(piece.BB, [X + DX, 10, Z + DZ, X + 5 + DX, 15, Z + 5 + DZ]);
  assert.deepEqual([piece.TPX, piece.TPY, piece.TPZ], [X + DX, 10, Z + DZ]);
  assert.deepEqual(piece.Entrances, [[X + DX, 1, Z + DZ, X + DX, 2, Z + DZ]]);
  assert.deepEqual(piece.junctions[0], { source_x: X + DX, source_ground_y: 1, source_z: Z + DZ });
  assert.equal(out.UpgradeData.neighbor_block_ticks[0].x, X + DX);
  assert.deepEqual(out.Heightmaps.WORLD_SURFACE, [1n, 2n, 3n]); assert.equal(out.InhabitedTime, 77n);
  assert.deepEqual({ ...stats, clashes: 0 }, { blockEntities: 1, entities: 0, ticks: 3, structures: 1, points: 0, modded: 0, unsure: 0, healed: 0, clashes: 0 });
});

test('a chunk from before 1.18 moves completely, mobs included', () => {
  const { out } = run('region', H.nbt({ DataVersion: H.int(1976), Level: H.compound({
    xPos: H.int(100), zPos: H.int(-50), TileEntities: H.compounds({ x: H.int(X), y: H.int(1), z: H.int(Z) }), TileTicks: H.compounds({ x: H.int(X - 2), y: H.int(1), z: H.int(Z) }),
    Entities: H.compounds({ ...H.cow(X + 4.25, 65, Z + 1.75), Passengers: H.compounds(H.cow(X + 4.25, 66, Z + 1.75)) }), ToBeTicked: H.list(H.T.LIST),
  }) }));
  const l = out.Level;
  assert.deepEqual([l.xPos, l.zPos, l.TileEntities[0].x, l.TileEntities[0].z], [164, -18, X + DX, Z + DZ]);
  assert.equal(l.TileTicks[0].x, X - 2 + DX, 'ticks may lie just outside the chunk');
  assert.deepEqual(l.Entities[0].Pos, [X + 4.25 + DX, 65, Z + 1.75 + DZ]);
  assert.deepEqual(l.Entities[0].Passengers[0].Pos, [X + 4.25 + DX, 66, Z + 1.75 + DZ]);
});

test('mobs keep everything they remember about places', () => {
  const { out, stats } = run('entities', H.mobs(100, -50,
    { ...H.cow(X, 64, Z), Motion: H.doubles(0.1, 0, 0.2), Brain: H.compound({ memories: H.compound({ 'minecraft:home': H.compound({ value: H.compound({ pos: H.ints(X + 5, 64, Z + 5), dimension: H.text('minecraft:overworld') }) }), 'minecraft:job_site': H.compound({ value: H.compound({ dimension: H.text('minecraft:the_nether'), pos: H.ints(200, 64, 200) }) }) }) }) },
    { ...H.cow(X, 64, Z), id: H.text('minecraft:item_frame'), TileX: H.int(X), TileY: H.int(64), TileZ: H.int(Z), block_pos: H.ints(X, 64, Z) },
    { ...H.cow(X, 64, Z), id: H.text('minecraft:bee'), HivePos: pos(X + 1, 64, Z + 1), flower_pos: H.ints(X + 2, 64, Z + 2) },
    { ...H.cow(X, 64, Z), leash: H.ints(X, 64, Z), SleepingX: H.int(X), SleepingY: H.int(64), SleepingZ: H.int(Z), AX: H.int(X), AY: H.int(1), AZ: H.int(Z) }));
  assert.deepEqual(out.Position, [164, -18]);
  const [villager, frame, bee, other] = out.Entities;
  assert.deepEqual(villager.Motion, [0.1, 0, 0.2]);
  assert.deepEqual(villager.Brain.memories['minecraft:home'].value.pos, [X + 5 + DX, 64, Z + 5 + DZ]);
  assert.deepEqual(villager.Brain.memories['minecraft:job_site'].value.pos, [200, 64, 200], 'places in other dimensions stay');
  assert.deepEqual([frame.TileX, frame.TileY, frame.TileZ, ...frame.block_pos], [X + DX, 64, Z + DZ, X + DX, 64, Z + DZ]);
  assert.deepEqual(bee.HivePos, { X: X + 1 + DX, Y: 64, Z: Z + 1 + DZ }); assert.deepEqual(bee.flower_pos, [X + 2 + DX, 64, Z + 2 + DZ]);
  assert.deepEqual([...other.leash, other.SleepingX, other.SleepingY, other.SleepingZ, other.AX, other.AY, other.AZ], [X + DX, 64, Z + DZ, X + DX, 64, Z + DZ, X + DX, 1, Z + DZ]);
  assert.equal(stats.entities, 4); assert.equal(stats.healed, 0);
});

test('places in another dimension follow that dimension when it is known', () => {
  const chest = (components) => H.chunk(100, -50, { block_entities: H.compounds({ x: H.int(X), y: H.int(1), z: H.int(Z), Items: H.compounds(components) }) });
  const old = { tag: H.compound({ LodestonePos: pos(80, 40, 90), LodestoneDimension: H.text('minecraft:the_nether') }) };
  const now = { components: H.compound({ 'minecraft:lodestone_tracker': H.compound({ target: H.compound({ pos: H.ints(80, 40, 90), dimension: H.text('minecraft:the_nether') }) }) }) };
  const elsewhere = { 'minecraft:the_nether': { dx: 128, dz: 64 } };
  assert.deepEqual(run('region', chest(old), { elsewhere }).out.block_entities[0].Items[0].tag.LodestonePos, { X: 208, Y: 40, Z: 154 });
  assert.deepEqual(run('region', chest(now), { elsewhere }).out.block_entities[0].Items[0].components['minecraft:lodestone_tracker'].target.pos, [208, 40, 154]);
  assert.deepEqual(run('region', chest(old)).out.block_entities[0].Items[0].tag.LodestonePos, { X: 80, Y: 40, Z: 90 });
});

test('positions that only look absolute are left alone', () => {
  const { out } = run('region', H.chunk(100, -50, { block_entities: H.compounds(
    { id: H.text('minecraft:beehive'), x: H.int(X), y: H.int(1), z: H.int(Z), Bees: H.compounds({ EntityData: H.compound({ Pos: H.doubles(0, 0, 0), HivePos: pos(X, 1, Z) }) }) },
    { id: H.text('minecraft:structure_block'), x: H.int(X), y: H.int(2), z: H.int(Z), posX: H.int(0), posY: H.int(1), posZ: H.int(0) },
    { id: H.text('minecraft:mob_spawner'), x: H.int(X), y: H.int(3), z: H.int(Z), SpawnData: H.compound({ entity: H.compound({ Pos: H.doubles(X + 0.5, 3, Z + 0.5) }) }) }) }));
  const [hive, structure, spawner] = out.block_entities;
  assert.deepEqual(hive.Bees[0].EntityData.Pos, [0, 0, 0]); assert.equal(hive.Bees[0].EntityData.HivePos.X, X + DX);
  assert.deepEqual([structure.posX, structure.posZ], [0, 0]);
  assert.deepEqual(spawner.SpawnData.entity.Pos, [X + 0.5 + DX, 3, Z + 0.5 + DZ]);
});

test('villages move', () => {
  const { out, stats } = run('poi', H.poi([X + 1, 64, Z + 2], [X + 15, 70, Z]));
  assert.deepEqual(out.Data.Sections['4'].Records.map((r) => r.pos), [[X + 1 + DX, 64, Z + 2 + DZ], [X + 15 + DX, 70, Z + DZ]]);
  assert.equal(stats.points, 2);
});

test('mod data moves only when there is no doubt', () => {
  const packed = (x, y, z) => ({ type: H.T.LONG, value: BigInt.asIntN(64, (BigInt.asUintN(26, BigInt(x)) << 38n) | (BigInt.asUintN(26, BigInt(z)) << 12n) | BigInt.asUintN(12, BigInt(y))) });
  const machine = (x, z) => ({ id: H.text('somemod:machine'), x: H.int(x), y: H.int(64), z: H.int(z), Controller: pos(x + 3, 64, z - 2), Offset: pos(2, 0, -1), Link: H.ints(x + 1, 65, z), Color: H.ints(255, 128, 0), Bound: packed(x + 7, 70, z + 7), Started: H.long(1735000000000), Age: H.long(5000000) });
  const far = run('region', H.chunk(100, -50, { block_entities: H.compounds(machine(X + 4, Z + 4)) }));
  const b = far.out.block_entities[0];
  assert.deepEqual(b.Controller, { X: X + 7 + DX, Y: 64, Z: Z + 2 + DZ }); assert.deepEqual(b.Link, [X + 5 + DX, 65, Z + 4 + DZ]);
  assert.equal(b.Bound, packed(X + 11 + DX, 70, Z + 11 + DZ).value);
  assert.deepEqual(b.Offset, { X: 2, Y: 0, Z: -1 }); assert.deepEqual(b.Color, [255, 128, 0]); assert.equal(b.Started, 1735000000000n); assert.equal(b.Age, 5000000n);
  assert.equal(far.stats.modded, 3);
  // Next to 0, 0 an offset and a position look the same. Nothing is touched, and it is reported.
  const near = relocate('region', H.chunk(1, 1, { block_entities: H.compounds(machine(20, 20)) }), { cx: 65, cz: 33, dx: 1024, dz: 512, dim: 'minecraft:overworld' });
  const n = H.plain(near.nbt).block_entities[0];
  assert.deepEqual(n.Controller, { X: 23, Y: 64, Z: 18 }); assert.ok(near.stats.unsure > 0); assert.equal(near.stats.modded, 0);
});

test('chunks whose contents were left behind are healed, whatever their new place', () => {
  // The chunk sits at 100, -50 but its contents still point to where it was before a
  // region file was renamed: 4 regions west, 1 region north.
  const ox = X - 2048, oz = Z - 512;
  const broken = H.chunk(100, -50, {
    block_entities: H.compounds({ x: H.int(ox + 3), y: H.int(64), z: H.int(oz + 9), FlowerPos: pos(ox + 5, 64, oz + 5) }), block_ticks: H.compounds({ x: H.int(ox - 1), y: H.int(1), z: H.int(oz) }),
    Entities: H.compounds(H.cow(ox + 1.5, 64, oz + 2.5)),
    structures: H.compound({ References: H.compound({ a: H.longs((BigInt(-50 - 32 - 8) << 32n) | BigInt.asUintN(32, BigInt(100 - 128 + 8))) }), starts: H.compound({ a: H.compound({ ChunkX: H.int(100 - 128), ChunkZ: H.int(-50 - 32), BB: H.ints(ox, 1, oz, ox + 9, 2, oz + 9) }) }) }),
  });
  for (const [m, x, z, cx, cz] of [[{ cx: 100, cz: -50, dx: 0, dz: 0 }, X, Z, 100, -50], [{}, X + DX, Z + DZ, 164, -18]]) {
    const { out, stats } = run('region', broken, m);
    assert.deepEqual([out.block_entities[0].x, out.block_entities[0].z], [x + 3, z + 9]); assert.deepEqual(out.block_entities[0].FlowerPos, { X: x + 5, Y: 64, Z: z + 5 });
    assert.equal(out.block_ticks[0].x, x - 1); assert.deepEqual(out.Entities[0].Pos, [x + 1.5, 64, z + 2.5]);
    assert.deepEqual(out.structures.References.a, [(BigInt(cz - 8) << 32n) | BigInt(cx + 8)]);
    assert.deepEqual([out.structures.starts.a.ChunkX, out.structures.starts.a.ChunkZ, ...out.structures.starts.a.BB], [cx, cz, x, 1, z, x + 9, 2, z + 9]);
    assert.equal(stats.healed, 5);
  }
});

test('a chunk that claims to be elsewhere is damaged, even if it is empty', () => {
  // Such a chunk is discarded by the game.
  assert.equal(run('region', H.chunk(3, 4), { cx: 163, cz: 4, dx: 0, dz: 0 }).stats.healed, 1);
  assert.equal(run('entities', H.mobs(3, 4), { cx: 163, cz: 4, dx: 0, dz: 0 }).stats.healed, 1);
  const { out, stats } = run('region', H.chunk(3, 4), { cx: 163, cz: 4, dx: 512, dz: 0 });
  assert.deepEqual([out.xPos, out.zPos, stats.healed], [163, 4, 1]);
  assert.equal(run('region', H.chunk(100, -50)).stats.healed, 0);
});

test('healing keeps the chest with something in it', () => {
  const chest = (x, z, ...items) => ({ id: H.text('minecraft:chest'), x: H.int(x), y: H.int(64), z: H.int(z), Items: H.compounds(...items.map((id) => ({ id: H.text(id) }))) });
  const heal = (...chests) => run('region', H.chunk(100, -50, { block_entities: H.compounds(...chests), after: H.int(42) }), { cx: 100, cz: -50, dx: 0, dz: 0 });
  // The game made a new empty chest because it could not find the old one.
  for (const order of [[chest(X - 512, Z, 'diamond'), chest(X, Z)], [chest(X, Z), chest(X - 512, Z, 'diamond')]]) {
    const { out, stats } = heal(...order);
    assert.equal(out.block_entities.length, 1); assert.equal(out.block_entities[0].Items[0].id, 'diamond'); assert.equal(out.block_entities[0].x, X); assert.equal(out.after, 42); assert.deepEqual(stats.clashes, []);
  }
  // Both were used: today's wins and the place is reported.
  const both = heal(chest(X - 512, Z, 'diamond'), chest(X, Z, 'dirt'));
  assert.equal(both.out.block_entities[0].Items[0].id, 'dirt'); assert.deepEqual(both.stats.clashes, [{ x: X, y: 64, z: Z }]);
});

test('healing keeps what a sign says today', () => {
  const now = (x, ...lines) => ({ id: H.text('minecraft:sign'), x: H.int(x), y: H.int(64), z: H.int(Z), front_text: H.compound({ color: H.text('black'), messages: H.list(H.T.STRING, ...lines.map((l) => H.text(l))) }) });
  const old = (x, line) => ({ id: H.text('Sign'), x: H.int(x), y: H.int(64), z: H.int(Z), Text1: H.text(line), Text2: H.text('{"text":""}') });
  const heal = (...signs) => { const { out, stats } = run('region', H.chunk(100, -50, { block_entities: H.compounds(...signs) }), { cx: 100, cz: -50, dx: 0, dz: 0 }); assert.equal(out.block_entities.length, 1); return [out.block_entities[0].front_text?.messages[0] ?? out.block_entities[0].Text1, stats.clashes.length]; };
  const long = '"A long text that was written before the merge"';
  assert.deepEqual(heal(now(X - 512, long, '""'), now(X, '"Shop"', '""')), ['"Shop"', 1], 'written again since: the shorter new text stays');
  assert.deepEqual(heal(now(X, '""', '""'), now(X - 512, '"Hi"', '""')), ['"Hi"', 0], 'blank since: the old text comes back');
  const command = (x, text) => ({ id: H.text('minecraft:command_block'), x: H.int(x), y: H.int(64), z: H.int(Z), Command: H.text(text) });
  const both = run('region', H.chunk(100, -50, { block_entities: H.compounds(command(X - 512, '/say a much longer command than today'), command(X, '/say hi')) }), { cx: 100, cz: -50, dx: 0, dz: 0 });
  assert.equal(both.out.block_entities[0].Command, '/say hi'); assert.equal(both.stats.clashes.length, 1);
  assert.deepEqual(heal(old(X, '{"text":""}'), old(X - 512, '{"text":"Hi"}')), ['{"text":"Hi"}', 0]); assert.deepEqual(heal(old(X, '{"text":"Now"}'), old(X - 512, '{"text":"Hi there"}')), ['{"text":"Now"}', 1]);
});

test('copies get new mob IDs that are valid and always the same', () => {
  const once = run('entities', H.mobs(100, -50, H.cow(X, 1, Z)), { salt: 99 }).out.Entities[0].UUID;
  assert.deepEqual(run('entities', H.mobs(100, -50, H.cow(X, 1, Z)), { salt: 99 }).out.Entities[0].UUID, once);
  assert.notDeepEqual(run('entities', H.mobs(100, -50, H.cow(X, 1, Z)), { salt: 98 }).out.Entities[0].UUID, once);
  assert.notDeepEqual(once, [1, 2, 3, 4]);
  assert.equal((once[1] >>> 12) & 15, 4, 'version 4'); assert.equal(once[2] >>> 30, 2, 'variant');
  assert.deepEqual(run('entities', H.mobs(100, -50, H.cow(X, 1, Z))).out.Entities[0].UUID, [1, 2, 3, 4]);
});

test('chunks without a position are refused', () => {
  assert.throws(() => relocate('region', H.nbt({ DataVersion: H.int(1) }), move()), /no position/);
  assert.throws(() => relocate('entities', H.nbt({ Entities: H.compounds() }), move()), /no position/);
  assert.deepEqual(positionOf('region', H.chunk(7, -9)), [7, -9]);
  assert.throws(() => positionOf('region', Buffer.concat([H.chunk(7, -9), Buffer.from([0])])), /after the end/);
});
