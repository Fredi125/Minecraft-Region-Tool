'use strict';
/** Planning, writing, undoing, and surviving everything that can go wrong in between. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');
const { deflateSync } = require('zlib');
const { execFile } = require('child_process');
const { Pool } = require('../src/pool');
const { openWorld } = require('../src/worlds');
const { buildPlan } = require('../src/plan');
const A = require('../src/apply');
const M = require('../src/mask');
const { build } = require('../src/region');
const H = require('./helpers');

const pool = new Pool(2);
test.after(() => pool.close());

const OW = 'minecraft:overworld';
const layer = (world, more = {}) => ({ id: more.id || path.basename(world), name: path.basename(world), world, ox: 0, oz: 0, ...more });
const project = (target, layers, dim = {}) => ({ format: 2, target: { path: target }, dims: { [OW]: { layers, ...dim } } });
const plan = (p) => buildPlan(p, openWorld);
const apply = async (p) => A.applyPlan(await plan(p), { pool, project: p, note: 'test' });
const mark = (world, x, z) => H.readChunk(world, 'region', x, z)?.Mark ?? null;
const maskOf = (...cells) => { const m = M.empty(); for (const [x, z] of cells) m[(x + z * 32) >> 3] |= 1 << ((x + z * 32) & 7); return m.toString('base64'); };

/** Target with two regions, a source with one; both have mobs and villages. */
function setup(t) {
  const dir = H.tempDir(t), target = H.makeWorld(path.join(dir, 'target')), source = H.makeWorld(path.join(dir, 'source'), { seed: 9 });
  const c = (x, z, m) => H.chunk(x, z, { mark: m, block_entities: H.compounds({ id: H.text('chest'), x: H.int(x * 16 + 1), y: H.int(5), z: H.int(z * 16 + 2) }) });
  H.writeRegion(`${target}/region`, 0, 0, { '0,0': c(0, 0, 't'), '1,0': c(1, 0, 't'), '31,31': c(31, 31, 't') }, { time: 500 });
  H.writeRegion(`${target}/entities`, 0, 0, { '0,0': H.mobs(0, 0, H.cow(3, 5, 3)), '1,0': H.mobs(1, 0, H.cow(20, 5, 3)) });
  H.writeRegion(`${target}/poi`, 0, 0, { '0,0': H.poi([3, 64, 3]) });
  H.writeRegion(`${target}/region`, 1, 0, { '32,0': c(32, 0, 't') });
  H.writeRegion(`${source}/region`, 0, 0, { '0,0': c(0, 0, 's'), '2,0': c(2, 0, 's') }, { time: 900 });
  H.writeRegion(`${source}/entities`, 0, 0, { '0,0': H.mobs(0, 0, H.cow(8, 5, 8, { id: H.text('minecraft:pig') })) });
  return { dir, target, source, before: H.fingerprint(target), sourceBefore: H.fingerprint(source) };
}

test('a merge fills gaps, lets the upper world win, and takes its mobs along', async (t) => {
  const s = setup(t), p = project(s.target, [layer(s.source), layer(s.target, { id: 'home' })]);
  const pl = await plan(p);
  assert.deepEqual([pl.totals.added, pl.totals.replaced, pl.totals.removed, pl.totals.regionsUntouched], [1, 1, 0, 1]);
  assert.equal(pl.conflicts.length, 1); assert.equal(pl.conflicts[0].chunks, 1);
  const r = await apply(p);
  assert.equal(r.changed, 1); assert.deepEqual(r.problems, []);
  assert.deepEqual([mark(s.target, 0, 0), mark(s.target, 1, 0), mark(s.target, 2, 0), mark(s.target, 31, 31), mark(s.target, 32, 0)], ['s', 't', 's', 't', 't']);
  assert.deepEqual(H.readChunk(s.target, 'entities', 0, 0).Entities.map((e) => e.id), ['minecraft:pig'], 'mobs come from the same world as the land');
  assert.deepEqual(H.readChunk(s.target, 'entities', 1, 0).Entities.map((e) => e.id), ['minecraft:cow']);
  assert.equal(fs.existsSync(`${s.target}/poi/r.0.0.mca`), false, 'the village of the replaced chunk is gone');
  assert.equal(H.fingerprint(s.source), s.sourceBefore, 'sources are never written to');
});

test('moving by single chunks spreads one region over four', async (t) => {
  const s = setup(t);
  await apply(project(s.target, [layer(s.source, { ox: -1, oz: 63 })]));
  assert.equal(mark(s.target, -1, 63), 's'); assert.equal(mark(s.target, 1, 63), 's'); assert.equal(mark(s.target, 0, 0), 't');
  const c = H.readChunk(s.target, 'region', 1, 63);
  assert.deepEqual([c.xPos, c.zPos, c.block_entities[0].x, c.block_entities[0].z], [1, 63, 17, 63 * 16 + 2]);
  assert.deepEqual(H.readChunk(s.target, 'entities', -1, 63).Entities[0].Pos, [8 - 16, 5, 8 + 63 * 16]);
});

test('rules decide per region who wins', async (t) => {
  const s = setup(t), rows = [layer(s.source), layer(s.target, { id: 'home' })];
  const outcome = async (dim, layers = rows) => {
    const copy = path.join(s.dir, `w${Math.random()}`);
    fs.cpSync(s.target, copy, { recursive: true });
    await apply(project(copy, layers.map((l) => (l.id === 'home' ? { ...l, world: copy } : l)), dim));
    return [0, 1, 2].map((x) => mark(copy, x, 0)).join();
  };
  assert.equal(await outcome({}), 's,t,s');
  assert.equal(await outcome({}, [rows[1], rows[0]]), 't,t,s', 'the target can be on top');
  assert.equal(await outcome({ rules: { '0,0': { first: 'home', alone: false } } }), 't,t,s');
  assert.equal(await outcome({ rules: { '0,0': { first: 'source', alone: true } } }), 's,,s', 'only this world, no filling');
  assert.equal(await outcome({ rules: { '0,0': { first: 'home', alone: true } } }), 't,t,');
  assert.equal(await outcome({ policy: 'newest' }, [rows[1], rows[0]]), 's,t,s', 'the chunk saved last wins');
  assert.equal(await outcome({ policy: 'newest', rules: { '0,0': { first: 'home', alone: false } } }), 't,t,s', 'but a decision about this region outranks it');
  const decided = await plan(project(s.target, rows, { rules: { '0,0': { first: 'source', alone: true } } }));
  assert.equal(decided.conflicts.length, 1, 'a decision stays visible, so it can be changed'); assert.deepEqual(decided.conflicts[0].rule, { first: 'source', alone: true }); assert.equal(decided.conflicts[0].options.length, 2);
  assert.equal(decided.totals.removed, 2);
  // The review says beforehand what "saved last" will do.
  for (const [time, replaced] of [[900, 1], [100, 0]]) {
    H.writeRegion(`${s.source}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 's' }), '2,0': H.chunk(2, 0, { mark: 's' }) }, { time });
    for (const l of [rows, [rows[1], rows[0]]]) assert.equal((await plan(project(s.target, l, { policy: 'newest' }))).totals.replaced, replaced);
  }
});

test('a rule about the world itself is not mixed up with a piece of it', async (t) => {
  const s = setup(t);
  // A piece that was cut out and put back in its old place, a newer world, and the rest.
  const rows = [layer(s.target, { id: 'piece', only: { '0,0': maskOf([1, 0]) } }), layer(s.source), layer(s.target, { id: 'home', skip: { '0,0': maskOf([1, 0]) } })];
  const { conflicts, totals } = await plan(project(s.target, rows, { rules: { '0,0': { first: 'home', alone: false } } }));
  assert.deepEqual(conflicts[0].options.map((o) => o.layer), ['piece', 'source', 'home']); assert.equal(conflicts[0].rule.first, 'home');
  assert.deepEqual([totals.added, totals.replaced, totals.removed], [1, 0, 0]);
  const only = project(s.target, rows, { rules: { '0,0': { first: 'home', alone: true } } });
  assert.equal((await plan(only)).totals.removed, 0); assert.equal((await apply(only)).changed, 0, '"only this world" leaves it exactly as it is');
  await apply(project(s.target, rows, { rules: { '0,0': { first: 'home', alone: false } } }));
  assert.deepEqual([0, 1, 2, 31].map((x) => mark(s.target, x, x === 31 ? 31 : 0)), ['t', 't', 's', 't']);
});

test('a decision has no effect once nothing overlaps any more', async (t) => {
  const s = setup(t), p = project(s.target, [layer(s.source, { ox: 10 }), layer(s.target, { id: 'home' })], { rules: { '0,0': { first: 'source', alone: true } } });
  const { totals, conflicts } = await plan(p);
  assert.deepEqual([totals.added, totals.replaced, totals.removed, conflicts.length], [2, 0, 0, 0]);
  await apply(p);
  assert.deepEqual([0, 1, 10, 12].map((x) => mark(s.target, x, 0)), ['t', 't', 's', 's']);
});

test('areas that trade places are moved, not lost', async (t) => {
  const s = setup(t), cell = (x) => ({ '0,0': maskOf([x, 0]) });
  const p = project(s.target, [layer(s.target, { id: 'a', ox: 1, only: cell(0) }), layer(s.target, { id: 'b', ox: -1, only: cell(1) }), layer(s.target, { id: 'home', skip: { '0,0': maskOf([0, 0], [1, 0]) } })]);
  const { added, moved, replaced, removed } = (await plan(p)).totals;
  assert.deepEqual({ added, moved, replaced, removed }, { added: 0, moved: 2, replaced: 0, removed: 0 });
  await apply(p);
  assert.deepEqual([0, 1].map((x) => H.readChunk(s.target, 'entities', x, 0).Entities[0].Pos[0]), [20 - 16, 3 + 16]);
});

test('a world with an interrupted change is not used, not even as a source', async (t) => {
  const s = setup(t), id = '2026-01-01_00-00-00-abcd';
  fs.mkdirSync(path.join(s.source, 'region-tool')); fs.writeFileSync(path.join(s.source, 'region-tool', 'journal.json'), JSON.stringify({ id, fresh: `staging/${id}` }));
  const p = project(s.target, [layer(s.source)]);
  assert.deepEqual((await plan(p)).warnings.filter((w) => w.level === 'block').map((w) => w.code), ['interrupted']);
  await assert.rejects(apply(p), /was interrupted/); assert.equal(H.fingerprint(s.target), s.before);
});

test('an unfinished chunk never replaces a finished one', async (t) => {
  const s = setup(t);
  H.writeRegion(`${s.source}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 's', status: 'minecraft:biomes' }), '2,0': H.chunk(2, 0, { mark: 's', status: 'minecraft:biomes' }) });
  await apply(project(s.target, [layer(s.source)]));
  assert.equal(mark(s.target, 0, 0), 't'); assert.equal(mark(s.target, 2, 0), 's');
});

test('parts of the world being edited can be deleted, moved and copied', async (t) => {
  const s = setup(t);
  // Delete 1,0; move 31,31 two regions south; leave a copy of 0,0 one region east.
  const p = project(s.target, [
    layer(s.target, { id: 'move', oz: 64, only: { '0,0': maskOf([31, 31]) } }), layer(s.target, { id: 'copy', ox: 64, only: { '0,0': maskOf([0, 0]) } }),
    layer(s.target, { id: 'home', skip: { '0,0': maskOf([1, 0], [31, 31]) } })]);
  const { added, replaced, moved, removed } = (await plan(p)).totals;
  assert.deepEqual({ added, replaced, moved, removed }, { added: 1, replaced: 0, moved: 1, removed: 1 });
  await apply(p);
  assert.deepEqual([mark(s.target, 0, 0), mark(s.target, 1, 0), mark(s.target, 31, 31), mark(s.target, 31, 95), mark(s.target, 64, 0), mark(s.target, 32, 0)], ['t', null, null, 't', 't', 't']);
  assert.equal(H.readChunk(s.target, 'entities', 1, 0), null, 'mobs of deleted chunks go too');
  const original = H.readChunk(s.target, 'entities', 0, 0).Entities[0], copy = H.readChunk(s.target, 'entities', 64, 0).Entities[0];
  assert.deepEqual(copy.Pos, [3 + 1024, 5, 3]); assert.deepEqual(original.UUID, [1, 2, 3, 4]); assert.notDeepEqual(copy.UUID, original.UUID, 'the copy needs an identity of its own');
});

test('deleting a whole region removes its files, and moving a piece back changes nothing', async (t) => {
  const s = setup(t);
  await apply(project(s.target, [layer(s.target, { id: 'home', skip: { '0,0': 1 } })]));
  for (const kind of ['region', 'entities', 'poi']) assert.equal(fs.existsSync(`${s.target}/${kind}/r.0.0.mca`), false);
  assert.equal(mark(s.target, 32, 0), 't');
  const u = setup(t);
  const r = await apply(project(u.target, [layer(u.target, { id: 'back', only: { '0,0': 1 } }), layer(u.target, { id: 'home', skip: { '0,0': 1 } })]));
  assert.equal(r.changed, 0); assert.equal(H.fingerprint(u.target), u.before);
});

test('unreadable chunks are skipped and reported, never copied blindly', async (t) => {
  const s = setup(t), file = `${s.source}/region/r.0.0.mca`, data = fs.readFileSync(file);
  data.fill(0x55, 2 * 4096 + 5, 2 * 4096 + 60);
  fs.writeFileSync(file, data);
  const r = await apply(project(s.target, [layer(s.source)]));
  assert.equal(r.problems.length, 1); assert.deepEqual([r.problems[0].cx, r.problems[0].cz], [0, 0]);
  assert.equal(mark(s.target, 0, 0), 't', 'the next world fills in'); assert.equal(mark(s.target, 2, 0), 's');
});

test('undo and redo restore every byte', async (t) => {
  const s = setup(t), p = project(s.target, [layer(s.source), layer(s.target, { id: 'home', skip: { '1,0': 1 } })]);
  const first = await apply(p), merged = H.fingerprint(s.target);
  await apply(project(s.target, [layer(s.source, { ox: 320 })]));
  assert.equal((await A.history(await openWorld(s.target))).length, 2);
  const u = await A.undo(await openWorld(s.target), first.id); // also undoes the newer change
  assert.equal(u.undone, 2); assert.deepEqual(u.project, p); assert.equal(H.fingerprint(s.target), s.before);
  let h = await A.history(await openWorld(s.target));
  assert.deepEqual(h.map((e) => e.kind), ['undo', 'undo']);
  await A.undo(await openWorld(s.target), h[0].id);
  assert.equal(H.fingerprint(s.target), merged, 'redo');
  h = await A.history(await openWorld(s.target));
  assert.deepEqual(h.map((e) => e.kind), ['apply', 'undo']);
  for (const e of h) await A.forget(await openWorld(s.target), e.id);
  assert.equal(fs.existsSync(A.toolDir({ path: s.target })), false); assert.equal(H.fingerprint(s.target), merged);
});

test('every earlier state stays within reach, in any order', async (t) => {
  const s = setup(t), world = () => openWorld(s.target), list = async () => A.history(await world());
  const states = new Map([['start', s.before]]), go = async (id) => A.undo(await world(), id);
  // Three independent changes and one on another branch, made after undoing two of them.
  const change = async (name, more) => { const { id } = await apply(project(s.target, [layer(s.source, { name, ...more })])); states.set(name, H.fingerprint(s.target)); return id; };
  const one = await change('one', { ox: 320 }), two = await change('two', {});
  await go(two);
  assert.equal(H.fingerprint(s.target), states.get('one'));
  await go(one); // the undone change in between is not needed for this, and stays out of it
  assert.equal(H.fingerprint(s.target), s.before);
  await change('other', { ox: -320 });
  // From the other branch back to "two": undo "other", redo "one", redo "two".
  const undone = (await list()).filter((e) => e.kind === 'undo');
  const redoTwo = undone.find((e) => e.path.length === 2), redoOne = undone.find((e) => e.path.length === 1);
  assert.ok(redoTwo && redoOne); assert.deepEqual(redoOne.beyond, [redoTwo.id], '"two" can only be redone after "one"');
  await go(redoTwo.id);
  assert.equal(H.fingerprint(s.target), states.get('two'));
  // And over to "other" again.
  await go((await list()).find((e) => e.kind === 'undo').id);
  assert.equal(H.fingerprint(s.target), states.get('other'));
});

test('a backup folder deleted by hand never leads to a mixture', async (t) => {
  const s = setup(t), world = () => openWorld(s.target), folder = (id) => A.toolDir({ path: s.target }, 'backups', id);
  const one = (await apply(project(s.target, [layer(s.source, { ox: 320 })]))).id, two = (await apply(project(s.target, [layer(s.source)]))).id, after = H.fingerprint(s.target);
  fs.rmSync(folder(two), { recursive: true });
  assert.deepEqual((await A.history(await world())).map((e) => [e.id, e.path]), [[one, null]]);
  await assert.rejects(async () => A.undo(await world(), one), /a later backup it depends on is missing/); assert.equal(H.fingerprint(s.target), after);
  // New changes work as usual, and the unreachable one can still be deleted.
  const { id } = await apply(project(s.target, [layer(s.source, { ox: 640 })]));
  await A.undo(await world(), id); assert.equal(H.fingerprint(s.target), after);
  await A.forget(await world(), one); assert.deepEqual((await A.history(await world())).map((e) => e.kind), ['undo']);
});

test('any walk through the history leads where it should', async (t) => {
  const s = setup(t), world = () => openWorld(s.target), states = new Map();
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const at = async () => { const all = await A.manifests(await world()); return all.length ? all[0].here : null; };
  let changes = 0, walks = 0;
  for (let i = 0; i < 40; i++) {
    const all = await A.manifests(await world());
    if (all.length && !states.has(all[0].here)) states.set(all[0].here, H.fingerprint(s.target));
    if (all.length < 2 || (changes < 9 && random(3) === 0)) {
      const was = await at(), print = H.fingerprint(s.target);
      const p = random(2) ? project(s.target, [layer(s.source, { ox: 32 * random(3), oz: random(2) * 5 })]) : project(s.target, [layer(s.target, { id: 'home', skip: { [`${random(2)},0`]: maskOf([random(3), 0]) } })]);
      if ((await apply(p)).changed) { changes++; if (was === null) states.set((await A.manifests(await world()))[0].there, print); }
      continue;
    }
    const goal = all[random(all.length)];
    await A.undo(await world(), goal.id); walks++;
    assert.equal(await at(), goal.there);
    assert.equal(H.fingerprint(s.target), states.get(goal.there), `walk ${walks}`);
  }
  assert.ok(changes >= 5 && walks >= 15, `${changes} changes, ${walks} walks`);
});

test('deleting a backup keeps what the game had saved during a crash', async (t) => {
  const s = setup(t), { id } = await apply(project(s.target, [layer(s.source)])), kept = A.toolDir({ path: s.target }, 'set-aside', id, 'r.0.0.mca');
  fs.mkdirSync(path.dirname(kept), { recursive: true }); fs.writeFileSync(kept, 'x');
  await A.forget(await openWorld(s.target), id);
  assert.ok(fs.existsSync(kept)); assert.equal(fs.existsSync(A.toolDir({ path: s.target }, 'backups')), false);
  assert.equal((await A.history(await openWorld(s.target))).length, 0);
});

test('deleting a backup takes the older ones along, never the newer', async (t) => {
  const s = setup(t), ids = [];
  for (const n of [1, 2, 3]) ids.push((await apply(project(s.target, [layer(s.source, { ox: 320 * n })]))).id);
  const world = await openWorld(s.target);
  await A.forget(world, ids[1]);
  assert.deepEqual((await A.history(world)).map((e) => e.id), [ids[2]]);
  await assert.rejects(A.forget(world, ids[0]), /Unknown/);
});

test('undo knows when the game has filled a deleted area again', async (t) => {
  const s = setup(t);
  await apply(project(s.target, [layer(s.target, { id: 'home', skip: { '0,0': 1 } })]));
  const since = async () => (await A.history(await openWorld(s.target)))[0].playedSince;
  assert.equal(await since(), 0);
  H.writeRegion(`${s.target}/region`, 0, 0, { '0,0': H.chunk(0, 0) });
  assert.equal(await since(), 1);
});

test('undo keeps what the game saved in the meantime', async (t) => {
  const s = setup(t), r = await apply(project(s.target, [layer(s.source)]));
  H.writeRegion(`${s.target}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 'played' }) });
  const h = await A.history(await openWorld(s.target));
  assert.equal(h[0].playedSince, 1);
  await A.undo(await openWorld(s.target), r.id);
  assert.equal(H.fingerprint(s.target), s.before);
  await A.undo(await openWorld(s.target), (await A.history(await openWorld(s.target)))[0].id);
  assert.equal(mark(s.target, 0, 0), 'played');
});

test('a disk error at any point puts everything back', async (t) => {
  const s = setup(t), p = project(s.target, [layer(s.source), layer(s.target, { id: 'home', skip: { '1,0': 1 } })]);
  const { rename } = fs.promises;
  t.after(() => { fs.promises.rename = rename; });
  let finished = false, points = 0;
  for (let at = 0; !finished; at++) {
    let n = 0;
    fs.promises.rename = async (...a) => { if (n++ === at) throw Object.assign(new Error('disk error'), { code: 'EIO' }); return rename.apply(fs.promises, a); };
    try { await apply(p); finished = true; } catch (e) {
      points++;
      fs.promises.rename = rename;
      assert.equal(H.fingerprint(s.target), s.before, `after an error at step ${at}: ${e.message}`);
      assert.equal(await A.pending(await openWorld(s.target)), null);
    }
  }
  assert.ok(points >= 8, `only ${points} points were tried`);
});

/**
 * Repeats a change in processes that die one step later each time, each on its own copy
 * of the world, and checks what is left. Returns how often a process died.
 */
async function crashAtEveryStep(s, make, check) {
  const pristine = path.join(s.dir, 'pristine');
  fs.cpSync(s.target, pristine, { recursive: true, preserveTimestamps: true });
  let crashes = 0;
  const once = (at) => new Promise((resolve, reject) => {
    const world = path.join(s.dir, `crash-${at}`);
    fs.cpSync(pristine, world, { recursive: true, preserveTimestamps: true });
    execFile(process.execPath, [path.join(__dirname, 'crash-child.js'), JSON.stringify(make(world)), String(at)], (_e, stdout) => {
      if (/finished/.test(stdout)) { resolve(false); return; }
      crashes++;
      check(world, at).then(() => resolve(true), reject);
    });
  });
  for (let at = 0; ; at += 4) if ((await Promise.all([at, at + 1, at + 2, at + 3].map(once))).includes(false)) return crashes;
}
/** Merges the source over the target and deletes one of its chunks: files are replaced, made and removed. */
const mixed = (s, world) => project(world, [layer(s.source), layer(world, { id: 'home', skip: { '1,0': 1 } })]);

test('a crash at any point can be recovered from', async (t) => {
  const s = setup(t);
  let recovered = 0, asides = 0;
  await crashAtEveryStep(s, (world) => ({ project: mixed(s, world) }), async (world, at) => {
    if (await A.pending(await openWorld(world))) {
      // The game was started in between and generated the region that was missing.
      const missing = !fs.existsSync(`${world}/region/r.0.0.mca`);
      if (missing) H.writeRegion(`${world}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 'new' }) });
      const { aside } = await A.recover(await openWorld(world));
      assert.equal(aside, missing ? 1 : 0); asides += aside; recovered++;
    }
    assert.equal(H.fingerprint(world), s.before, `after a crash at step ${at}`);
    assert.equal(await A.pending(await openWorld(world)), null);
  });
  assert.ok(recovered >= 6, `only ${recovered} crashes needed recovery`);
  assert.ok(asides >= 1, 'a crash between taking the old file away and putting the new one in place');
});

test('a crash is no problem either when files are copied between two drives', async (t) => {
  const s = setup(t);
  const crashes = await crashAtEveryStep(s, (world) => ({ project: mixed(s, world), drives: true }), async (world, at) => {
    assert.equal((await A.recover(await openWorld(world))).aside, 0, `nothing was played, step ${at}`);
    for (const kind of ['region', 'entities', 'poi']) for (const f of fs.readdirSync(`${world}/${kind}`)) if (f.endsWith('.part')) fs.rmSync(`${world}/${kind}/${f}`); // the game ignores these
    assert.equal(H.fingerprint(world), s.before, `after a crash at step ${at}`);
  });
  assert.ok(crashes >= 20, `only ${crashes} crashes`);
});

test('what the game saved after a crash is never thrown away', async (t) => {
  const s = setup(t);
  let kept = 0;
  await crashAtEveryStep(s, (world) => ({ project: mixed(s, world) }), async (world, at) => {
    const w = await openWorld(world);
    if (!await A.pending(w)) return;
    await assert.rejects(A.duplicate(w, `Copy ${at}`), /interrupted/);
    // Someone plays without opening the tool first, and the game saves the region.
    H.writeRegion(`${world}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 'played' }) }, { time: 2000 });
    const { aside } = await A.recover(w);
    const folder = A.toolDir(w, 'set-aside'), found = [];
    const walk = (dir) => { for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) if (e.isDirectory()) walk(path.join(dir, e.name)); else found.push(e.name); };
    walk(folder);
    assert.equal(aside, found.length);
    if (mark(world, 0, 0) === 'played') return; // the change had not reached this file yet
    assert.deepEqual(found, ['r.0.0.mca'], `step ${at}: the played region is gone`); assert.equal(H.fingerprint(world), s.before); kept++;
  });
  assert.ok(kept >= 4, `only ${kept} times`);
});

test('a crash while undoing leaves the change as it was, ready to be undone', async (t) => {
  const s = setup(t), { id } = await apply(mixed(s, s.target)), merged = H.fingerprint(s.target);
  const crashes = await crashAtEveryStep(s, (world) => ({ world, id }), async (world, at) => {
    await A.recover(await openWorld(world));
    assert.equal(H.fingerprint(world), merged, `after a crash at step ${at}`);
    await A.undo(await openWorld(world), id);
    assert.equal(H.fingerprint(world), s.before, `undone after a crash at step ${at}`);
  });
  assert.ok(crashes >= 6, `only ${crashes} crashes`);
});

test('a crash right after an undo does not confuse the history', async (t) => {
  const s = setup(t), first = await apply(project(s.target, [layer(s.source, { ox: 320 })])), between = H.fingerprint(s.target);
  const second = await apply(project(s.target, [layer(s.source)])), old = A.toolDir({ path: s.target }, 'backups', second.id), kept = path.join(s.dir, 'kept');
  fs.cpSync(old, kept, { recursive: true });
  await A.undo(await openWorld(s.target), second.id);
  assert.equal(H.fingerprint(s.target), between);
  fs.mkdirSync(old); fs.copyFileSync(path.join(kept, 'manifest.json'), path.join(old, 'manifest.json')); // as if the clean-up had not happened
  const now = await A.history(await openWorld(s.target));
  assert.deepEqual(now.map((e) => e.kind), ['undo', 'apply']); assert.deepEqual(now.map((e) => e.beyond.length), [0, 0], 'deleting one would not take others along');
  await A.undo(await openWorld(s.target), first.id);
  assert.ok(mark(s.target, 320, 0) === null && fs.existsSync(old) === false);
});

test('the order of changes does not depend on the clock', async (t) => {
  const s = setup(t), first = await apply(project(s.target, [layer(s.source)]));
  await apply(project(s.target, [layer(s.target, { id: 'home', skip: { '0,0': 1 } })]));
  const file = A.toolDir({ path: s.target }, 'backups', first.id, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), at: '2099-01-01T00:00:00.000Z' })); // the clock was wrong back then
  await A.undo(await openWorld(s.target), first.id);
  assert.equal(H.fingerprint(s.target), s.before);
});

test('a failure is reported as one, also after a click on Cancel', async (t) => {
  const s = setup(t), p = project(s.target, [layer(s.source)]), stop = new AbortController(), { rename } = fs.promises;
  t.after(() => { fs.promises.rename = rename; });
  const onProgress = ({ phase }) => {
    if (phase !== 'swap') return;
    stop.abort();
    fs.promises.rename = async (from, to) => { if (/region.r\.0\.0\.mca$/.test(to)) throw Object.assign(new Error('disk error'), { code: 'EIO' }); return rename.call(fs.promises, from, to); };
  };
  await assert.rejects(A.applyPlan(await plan(p), { pool, project: p, signal: stop.signal, onProgress }), (e) => e.name === 'WorldError' && /disk error/.test(e.message));
  fs.promises.rename = rename;
  if (await A.pending(await openWorld(s.target))) await A.recover(await openWorld(s.target));
  assert.equal(H.fingerprint(s.target), s.before);
  const early = new AbortController(); early.abort();
  await assert.rejects(A.applyPlan(await plan(p), { pool, project: p, signal: early.signal }), { name: 'Cancelled' });
  assert.equal(H.fingerprint(s.target), s.before);
});

test('an undo that stops halfway says how far it got', async (t) => {
  const s = setup(t), first = await apply(project(s.target, [layer(s.source)])), between = H.fingerprint(s.target);
  await apply(project(s.target, [layer(s.source, { ox: 320 })]));
  fs.rmSync(A.toolDir({ path: s.target }, 'backups', first.id, 'files', 'minecraft+overworld', 'region'), { recursive: true });
  await assert.rejects(async () => A.undo(await openWorld(s.target), first.id), /^WorldError: This took 2 steps, and the first one worked\. The change from \d{4}-\d\d-\d\d \("test"\) is still as it was\. The file region\/r\.0\.0\.mca is missing from the backup\.$/);
  assert.equal(H.fingerprint(s.target), between);
});

test('a crash while emptying a dimension is put right in the same folder', async (t) => {
  const s = setup(t);
  // The End exists only in the old layout of an upgraded world, and is deleted completely.
  s.target = H.makeWorld(path.join(s.dir, 'upgraded'), { dataVersion: 5141 });
  H.writeRegion(`${s.target}/dimensions/minecraft/overworld/region`, 0, 0, { '0,0': H.chunk(0, 0) });
  for (const x of [0, 1]) H.writeRegion(`${s.target}/DIM1/region`, x, 0, { [`${x * 32},0`]: H.chunk(x * 32, 0) });
  const before = H.fingerprint(s.target);
  const crashes = await crashAtEveryStep(s, (world) => ({ project: { format: 2, target: { path: world }, dims: { 'minecraft:the_end': { layers: [layer(world, { id: 'home', skip: { '0,0': 1, '1,0': 1 } })] } } } }), async (world, at) => {
    await A.recover(await openWorld(world));
    assert.equal(H.fingerprint(world), before, `after a crash at step ${at}`);
  });
  assert.ok(crashes >= 4);
});

test('files go back to the folder they came from', async (t) => {
  const s = setup(t), end = 'minecraft:the_end';
  // An upgraded world: everything in the new layout, but the End left over in the old one.
  const world = H.makeWorld(path.join(s.dir, 'upgraded'), { dataVersion: 5141 });
  H.writeRegion(`${world}/dimensions/minecraft/overworld/region`, 0, 0, { '0,0': H.chunk(0, 0) }); H.writeRegion(`${world}/DIM1/region`, 5, 5, { '160,160': H.chunk(160, 160) });
  const before = H.fingerprint(world);
  const r = await apply({ format: 2, target: { path: world }, dims: { [end]: { layers: [layer(world, { id: 'home', skip: { '5,5': 1 } })] } } });
  assert.equal((await openWorld(world)).dims.has(end), false);
  await A.undo(await openWorld(world), r.id);
  assert.equal(H.fingerprint(world), before);
  // The upgrade itself moves folders. Then the new place is the right one.
  const again = await apply({ format: 2, target: { path: world }, dims: { [end]: { layers: [layer(world, { id: 'home', skip: { '5,5': 1 } })] } } });
  fs.mkdirSync(`${world}/dimensions/minecraft/the_end`); fs.renameSync(`${world}/DIM1/region`, `${world}/dimensions/minecraft/the_end/region`);
  await A.undo(await openWorld(world), again.id);
  assert.ok(fs.existsSync(`${world}/dimensions/minecraft/the_end/region/r.5.5.mca`)); assert.equal(fs.existsSync(`${world}/DIM1/region`), false);
});

test('an incomplete backup is refused before anything is touched', async (t) => {
  const s = setup(t), r = await apply(project(s.target, [layer(s.source)])), after = H.fingerprint(s.target);
  const files = A.toolDir({ path: s.target }, 'backups', r.id, 'files', 'minecraft+overworld');
  fs.rmSync(path.join(files, 'poi'), { recursive: true });
  await assert.rejects(async () => A.undo(await openWorld(s.target), r.id), /poi\/r\.0\.0\.mca is missing from the backup/);
  assert.equal(H.fingerprint(s.target), after); assert.equal((await A.history(await openWorld(s.target))).length, 1);
});

test('chunks from a region file renamed by hand get their position fixed on the way', async (t) => {
  const s = setup(t);
  for (const kind of ['region', 'entities']) fs.renameSync(`${s.source}/${kind}/r.0.0.mca`, `${s.source}/${kind}/r.5.0.mca`);
  await apply(project(s.target, [layer(s.source)]));
  const c = H.readChunk(s.target, 'region', 162, 0);
  assert.deepEqual([c.xPos, c.zPos, c.block_entities[0].x], [162, 0, 162 * 16 + 1]);
  assert.deepEqual(H.readChunk(s.target, 'entities', 160, 0).Position, [160, 0]);
});

test('a world that changes while the tool works on it is left alone', async (t) => {
  const s = setup(t), p = project(s.target, [layer(s.source)]), made = await plan(p);
  H.writeRegion(`${s.target}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 't' }), '7,7': H.chunk(7, 7, { mark: 'new' }) });
  const now = H.fingerprint(s.target);
  await assert.rejects(A.applyPlan(made, { pool, project: p }), /changed by another program/);
  assert.equal(H.fingerprint(s.target), now);
});

test('chunks over 1 MB survive in worlds of every age', async (t) => {
  const s = setup(t), junk = { type: H.T.BYTE_ARRAY, value: randomBytes(1200000) }; // cannot be compressed
  const old = (x, m, more = {}) => H.nbt({ DataVersion: H.int(1343), Level: H.compound({ xPos: H.int(x), zPos: H.int(0), Mark: H.text(m), ...more }) });
  const big = H.makeWorld(path.join(s.dir, 'big'), { dataVersion: 1343, version: '1.12.2', seed: 3 }), file = `${big}/region/r.0.0.mca`;
  fs.mkdirSync(`${big}/region`); fs.writeFileSync(file, build(new Map([[0, { compression: 2, data: deflateSync(old(0, 'big', { junk })), timestamp: 1, inline: true }]]), 0, 0).buffer);
  const other = H.makeWorld(path.join(s.dir, 'other'), { dataVersion: 1343, version: '1.12.2', seed: 4 });
  H.writeRegion(`${other}/region`, 0, 0, { '9,0': old(9, 'o') });
  const level = (world, x) => H.readChunk(world, 'region', x, 0)?.Level.Mark;
  // Something else is added beside it: it stays as it is.
  await apply(project(big, [layer(other)]));
  assert.deepEqual([level(big, 0), level(big, 9), fs.readFileSync(file)[3], fs.readdirSync(`${big}/region`).length], ['big', 'o', 255, 1]);
  // Moved within the old world it keeps the old form, in a new world it gets a file of its own.
  await apply(project(big, [layer(big, { id: 'm', ox: 32, only: { '0,0': 1 } }), layer(big, { id: 'home', skip: { '0,0': 1 } })]));
  assert.deepEqual([level(big, 32), fs.readdirSync(`${big}/region`)], ['big', ['r.1.0.mca']]);
  const r = await apply(project(s.target, [layer(big, { ox: 32 })]));
  assert.equal(level(s.target, 64), 'big'); assert.ok(fs.existsSync(`${s.target}/region/c.64.0.mcc`));
  await A.undo(await openWorld(s.target), r.id);
  assert.equal(H.fingerprint(s.target), s.before);
});

test('files of oversized chunks go along when a change is undone and redone', async (t) => {
  const s = setup(t), { id } = await apply(project(s.target, [layer(s.source)])), junk = { type: H.T.BYTE_ARRAY, value: randomBytes(1200000) };
  // While playing, a chunk grows over 1 MB, so the game gives it a file of its own.
  H.writeRegion(`${s.target}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 'huge', junk }) });
  const played = H.fingerprint(s.target);
  assert.ok(fs.existsSync(`${s.target}/region/c.0.0.mcc`));
  await A.undo(await openWorld(s.target), id);
  assert.equal(H.fingerprint(s.target), s.before);
  await A.undo(await openWorld(s.target), (await A.history(await openWorld(s.target)))[0].id);
  assert.equal(H.fingerprint(s.target), played); assert.equal(mark(s.target, 0, 0), 'huge');
});

test('mobs whose land is missing are only removed if that place is deleted', async (t) => {
  const s = setup(t);
  H.writeRegion(`${s.target}/entities`, 0, 0, { '0,0': H.mobs(0, 0, H.cow(3, 5, 3)), '5,5': H.mobs(5, 5, H.cow(83, 5, 83)), '6,6': H.mobs(6, 6, H.cow(99, 5, 99)) });
  await apply(project(s.target, [layer(s.target, { id: 'home', skip: { '0,0': maskOf([1, 0], [6, 6]) } })]));
  assert.ok(H.readChunk(s.target, 'entities', 5, 5)); assert.equal(H.readChunk(s.target, 'entities', 6, 6), null);
  // Not even the region file has to be there.
  H.writeRegion(`${s.target}/entities`, 3, 0, { '100,5': H.mobs(100, 5, H.cow(1601, 5, 81)) });
  await apply(project(s.target, [layer(s.source, { ox: 96 })]));
  assert.deepEqual([mark(s.target, 96, 0), H.readChunk(s.target, 'entities', 100, 5).Entities.length, H.readChunk(s.target, 'entities', 96, 0).Entities.length], ['s', 1, 1]);
});

test('a clean-up that fails does not make a finished change look failed', async (t) => {
  const s = setup(t), { rm } = fs.promises;
  t.after(() => { fs.promises.rm = rm; });
  fs.promises.rm = async (p, o) => { if (/staging$/.test(p) && fs.existsSync(p)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return rm.call(fs.promises, p, o); };
  const r = await apply(project(s.target, [layer(s.source)]));
  assert.ok(r.id); assert.equal(mark(s.target, 2, 0), 's');
  fs.promises.rm = rm;
  await apply(project(s.target, [layer(s.source, { ox: 320 })])); // and the leftovers do not get in the way
  assert.equal(mark(s.target, 320, 0), 's');
});

test('old modded worlds that number their blocks differently are pointed out', async (t) => {
  const dir = H.tempDir(t), make = (n, blockIds) => { const w = H.makeWorld(path.join(dir, n), { name: n, dataVersion: 1343, blockIds }); H.writeRegion(`${w}/region`, 0, 0, { '0,0': H.chunk(0, 0) }); return w; };
  const a = make('a', { 'minecraft:stone': 1, 'mod:pipe': 400, 'mod:engine': 401 }), b = make('b', { 'minecraft:stone': 1, 'mod:pipe': 400, 'mod:engine': 402 }), c = make('c', { 'mod:pipe': 400, 'mod:engine': 401, 'other:x': 500 });
  const text = async (target, source) => (await plan(project(target, [layer(source, { ox: 64 })]))).warnings.find((w) => w.code === 'block-ids')?.text;
  assert.match(await text(a, b), /^One modded block has another number in "b" than in "a", for example mod:engine\./);
  assert.equal(await text(c, a), undefined, 'the same numbers, and more of them'); assert.match(await text(a, c), /other:x/);
});

test('a repair keeps what it cannot read', async (t) => {
  const s = setup(t), file = `${s.target}/region/r.0.0.mca`;
  H.writeRegion(`${s.target}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 't', block_entities: H.compounds({ id: H.text('chest'), x: H.int(512 + 1), y: H.int(5), z: H.int(2) }) }), '1,0': H.chunk(1, 0, { mark: 't' }) });
  const data = fs.readFileSync(file), at = data.readUIntBE(4, 3) * 4096;
  data[at + 4] = 127; // a compression only some mod knows
  fs.writeFileSync(file, data);
  const r = await apply(project(s.target, [layer(s.target, { id: 'home' })], { repair: ['0,0'] }));
  assert.equal(r.stats.healed, 1); assert.deepEqual(r.problems.map((x) => [x.cx, x.cz, x.kept]), [[1, 0, true]]);
  assert.equal(H.readChunk(s.target, 'region', 0, 0).block_entities[0].x, 1);
  const after = fs.readFileSync(file), then = after.readUIntBE(4, 3) * 4096, length = data.readInt32BE(at) + 4;
  assert.deepEqual(after.subarray(then, then + length), data.subarray(at, at + length));
});

test('a manipulated backup cannot reach outside the world', async (t) => {
  const s = setup(t), r = await apply(project(s.target, [layer(s.source)]));
  const file = A.toolDir({ path: s.target }, 'backups', r.id, 'manifest.json'), good = JSON.parse(fs.readFileSync(file)), after = H.fingerprint(s.target);
  for (const evil of [{ file: '../../../evil.mca' }, { file: 'r.0.0.mca/../../x' }, { kind: '../..' }, { kind: 'playerdata' }, { dim: 'a:../../..' }, { dim: '../x:y' }, { dim: 7 }]) {
    fs.writeFileSync(file, JSON.stringify({ ...good, ops: [{ ...good.ops[0], ...evil }] }));
    await assert.rejects(async () => A.undo(await openWorld(s.target), r.id), /damaged|cannot be read/);
    assert.equal(H.fingerprint(s.target), after);
  }
  for (const id of ['..', '../../x', 'x', '']) await assert.rejects(async () => A.undo(await openWorld(s.target), id), /Unknown/);
  fs.writeFileSync(A.toolDir({ path: s.target }, 'journal.json'), JSON.stringify({ id: r.id, fresh: '../../../..' }));
  assert.equal(await A.pending(await openWorld(s.target)), null);
});

test('damaged projects are refused', async (t) => {
  const s = setup(t);
  for (const [bad, why] of [[null, /not a project/], [{ format: 9, dims: {} }, /newer version/], [{ format: 2, dims: {} }, /Choose the world/], [project(s.target, [layer(s.source, { ox: 1.5 })]), /offset/], [project(s.target, [layer(s.source, { ox: 1e9 })]), /offset/],
    [project(s.target, [layer(s.source, { only: { '../x': 1 } })]), /damaged/], [project(s.target, [layer(s.source, { only: { '0,0': 'abc' } })]), /damaged/], [project(s.target, [layer(s.source), layer(s.source)]), /duplicate/],
    [{ format: 2, target: { path: s.target }, dims: { 'a:../b': { layers: [] } } }, /Unknown dimension/], [project(s.target, [layer(path.join(s.dir, 'nowhere'))]), /cannot be read/]]) {
    await assert.rejects(plan(bad), why);
  }
  const far = await plan(project(s.target, [layer(s.source, { ox: 32 * 60000 })]));
  assert.ok(far.warnings.some((w) => w.level === 'block' && w.code === 'too-far'));
  await assert.rejects(A.applyPlan(far, { pool, project: {} }), /world border/);
});

test('a world can be copied and renamed', async (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.target, 'session.lock'), '\u2603'); fs.mkdirSync(path.join(s.target, 'data')); fs.writeFileSync(path.join(s.target, 'data', 'x.dat'), 'x');
  const w = await openWorld(s.target), { path: copy } = await A.duplicate(w, 'Neue Welt \ud83c\udf0d');
  assert.equal((await openWorld(copy)).name, 'Neue Welt \ud83c\udf0d'); assert.equal(fs.existsSync(path.join(copy, 'session.lock')), false); assert.ok(fs.existsSync(path.join(copy, 'data', 'x.dat')));
  await assert.rejects(A.duplicate(w, 'Neue Welt \ud83c\udf0d'), /already exists/);
  for (const name of ['', '  ', '..', 'a/b', 'a\\b', 'a:b', 'con', 'x.', 'a'.repeat(101)]) await assert.rejects(A.duplicate(w, name), /cannot be used/, name);
});

test('a copy of a Spigot or Paper world brings its Nether and End', async (t) => {
  const s = setup(t);
  H.writeRegion(`${s.target}_nether/DIM-1/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 'n' }) }); fs.writeFileSync(`${s.target}_nether/uid.dat`, 'x');
  const { path: copy, folders } = await A.duplicate(await openWorld(s.target), 'Copy');
  assert.deepEqual(folders, [copy, `${copy}_nether`]);
  assert.equal((await openWorld(copy)).dims.get('minecraft:the_nether').regions.size, 1); assert.equal(fs.existsSync(`${copy}_nether/uid.dat`), false);
  fs.mkdirSync(path.join(s.dir, 'Other_nether'));
  await assert.rejects(A.duplicate(await openWorld(s.target), 'Other'), /already exists/); assert.equal(fs.existsSync(path.join(s.dir, 'Other')), false);
});
