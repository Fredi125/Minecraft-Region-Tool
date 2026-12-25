'use strict';
/** Recognising worlds in all their shapes, and saying clearly what is not supported. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { openWorld, newDimension, listWorlds, browse, isInUse, OVERWORLD, NETHER, END } = require('../src/worlds');
const { buildPlan } = require('../src/plan');
const H = require('./helpers');

const region = (...parts) => H.writeRegion(path.join(...parts), 0, 0, { '0,0': H.chunk(0, 0) });
const ids = (w) => [...w.dims.keys()];
const layout = (w, id) => path.relative(w.path, w.dims.get(id).dirs.region).split(path.sep).join('/');

test('the classic layout, up to 1.21.11', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w'), { name: 'Old' });
  region(w, 'region'); region(w, 'DIM-1', 'region'); region(w, 'DIM1', 'region'); region(w, 'DIM7', 'region'); region(w, 'dimensions', 'aether', 'the_aether', 'region');
  const o = await openWorld(w);
  assert.deepEqual(ids(o), [OVERWORLD, NETHER, END, 'aether:the_aether', 'dim:7']);
  assert.equal(layout(o, NETHER), 'DIM-1/region'); assert.equal(o.dims.get('aether:the_aether').label, 'The aether');
  assert.deepEqual([o.name, o.versionName, o.seed, o.spawn], ['Old', '1.21.1', '5', { x: 8, y: 70, z: -20, dim: OVERWORLD }]);
});

test('the layout of 26.1 and later wins over leftovers of the old one', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w'), { dataVersion: 5141, version: '26.4.1' });
  region(w, 'dimensions', 'minecraft', 'overworld', 'region'); region(w, 'region'); region(w, 'DIM1', 'region');
  const o = await openWorld(w);
  assert.equal(layout(o, OVERWORLD), 'dimensions/minecraft/overworld/region'); assert.equal(layout(o, END), 'DIM1/region');
  assert.equal(path.relative(w, (await newDimension(o, NETHER)).dirs.poi).split(path.sep).join('/'), 'dimensions/minecraft/the_nether/poi');
});

test('new dimensions follow the style of the world', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w'));
  region(w, 'region');
  const o = await openWorld(w), where = async (id) => path.relative(w, (await newDimension(o, id)).base).split(path.sep).join('/');
  assert.deepEqual([await where(NETHER), await where(END), await where('mod:deep/dark'), await where('dim:-9')], ['DIM-1', 'DIM1', 'dimensions/mod/deep/dark', 'DIM-9']);
});

test('Spigot and Paper keep the Nether in a folder next door', async (t) => {
  const dir = H.tempDir(t), w = H.makeWorld(path.join(dir, 'world'));
  region(w, 'region'); H.makeWorld(path.join(dir, 'world_nether')); region(dir, 'world_nether', 'DIM-1', 'region'); fs.mkdirSync(path.join(dir, 'world_the_end'));
  const o = await openWorld(w);
  assert.equal(o.dims.get(NETHER).layout, 'split'); assert.equal(o.dims.get(NETHER).regions.size, 1);
  assert.equal((await newDimension(o, END)).base, path.join(dir, 'world_the_end', 'DIM1'));
});

test('any sensible path leads to the world', async (t) => {
  const dir = H.tempDir(t), w = H.makeWorld(path.join(dir, 'server', 'survival'));
  region(w, 'region'); region(w, 'DIM-1', 'region');
  fs.writeFileSync(path.join(dir, 'server', 'server.properties'), 'motd=hi\nlevel-name=survival\n');
  for (const p of [w, `${w}/`, path.join(w, 'level.dat'), path.join(w, 'region'), path.join(w, 'DIM-1', 'region'), path.join(dir, 'server'), `"${w}"`]) assert.equal((await openWorld(p)).path, w, p);
  region(dir, 'loose');
  const loose = await openWorld(path.join(dir, 'loose'));
  assert.equal(loose.kind, 'regions'); assert.equal(loose.dims.get(OVERWORLD).regions.size, 1); assert.equal(loose.dims.get(OVERWORLD).dirs.entities, null);
});

test('worlds that cannot be used say why', async (t) => {
  const dir = H.tempDir(t);
  const make = (name, ...files) => { for (const f of files) { fs.mkdirSync(path.dirname(path.join(dir, name, f)), { recursive: true }); fs.writeFileSync(path.join(dir, name, f), 'x'); } return path.join(dir, name); };
  await assert.rejects(openWorld(make('bedrock', 'level.dat', 'levelname.txt', 'db/000001.ldb')), /Bedrock/);
  await assert.rejects(openWorld(make('ancient', 'region/r.0.0.mcr')), /before Minecraft 1.2/);
  await assert.rejects(openWorld(make('empty', 'notes.txt')), /no world/);
  await assert.rejects(openWorld(path.join(dir, 'missing')), /does not exist/);
});

test('a damaged level.dat falls back to the copy the game keeps', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w'), { name: 'Good' });
  region(w, 'region');
  fs.renameSync(path.join(w, 'level.dat'), path.join(w, 'level.dat_old')); fs.writeFileSync(path.join(w, 'level.dat'), 'garbage');
  assert.equal((await openWorld(w)).name, 'Good');
  fs.writeFileSync(path.join(w, 'level.dat_old'), 'garbage');
  const o = await openWorld(w);
  assert.equal(o.name, 'w'); assert.equal(o.versionName, null); assert.equal(o.dims.get(OVERWORLD).regions.size, 1);
});

test('the spawn of 1.21.9 and later is found', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w'));
  region(w, 'region');
  fs.writeFileSync(path.join(w, 'level.dat'), zlib.gzipSync(H.nbt({ Data: H.compound({ DataVersion: H.int(4554), spawn: H.compound({ pos: H.ints(1, 2, 3), dimension: H.text('minecraft:the_nether') }) }) })));
  const o = await openWorld(w);
  assert.deepEqual(o.spawn, { x: 1, y: 2, z: 3, dim: NETHER }); assert.equal(o.versionName, '1.21.9');
});

test('mobs and villages are matched to their region', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w'));
  H.writeRegion(path.join(w, 'region'), -1, 3, { '-32,96': H.chunk(-32, 96), '-1,127': H.chunk(-1, 127) }, { time: 123 }); H.writeRegion(path.join(w, 'entities'), -1, 3, { '-32,96': H.mobs(-32, 96) });
  fs.writeFileSync(path.join(w, 'region', 'r.5.5.mca'), ''); fs.writeFileSync(path.join(w, 'region', 'r.1.2.mca.bak'), 'x');
  const { regions } = (await openWorld(w)).dims.get(OVERWORLD);
  assert.deepEqual([...regions.keys()], ['-1,3'], 'empty files and backups are not regions');
  const r = regions.get('-1,3');
  assert.deepEqual([r.count, r.newest, r.entities > 0, r.poi], [2, 123, true, 0]);
});

test('files that cannot be opened are noticed', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w'), { name: 'Locked' });
  region(w, 'region'); fs.mkdirSync(path.join(w, 'region', 'r.3.3.mca')); // a folder with the name of a file cannot be read, on any system
  const o = await openWorld(w);
  assert.deepEqual(o.dims.get(OVERWORLD).unreadable, ['r.3.3.mca']);
  const { warnings } = await buildPlan({ format: 2, target: { path: w }, dims: { [OVERWORLD]: { layers: [] } } }, openWorld);
  assert.match(warnings.find((x) => x.code === 'unreadable').text, /One region file of "Locked" cannot be opened: r\.3\.3\.mca/);
  // Harmless as long as nothing is written there.
  const other = H.makeWorld(path.join(path.dirname(w), 'other'));
  region(other, 'region');
  const to = async (ox) => (await buildPlan({ format: 2, target: { path: w }, dims: { [OVERWORLD]: { layers: [{ id: 'a', name: 'a', world: other, ox, oz: ox }] } } }, openWorld)).warnings.filter((x) => x.level === 'block').map((x) => x.code);
  assert.deepEqual([await to(32), await to(96)], [[], ['locked']]);
});

test('a dimension on another drive is found through its link', async (t) => {
  const dir = H.tempDir(t), w = H.makeWorld(path.join(dir, 'w'), { dataVersion: 5141 });
  region(w, 'dimensions', 'minecraft', 'overworld', 'region'); region(dir, 'elsewhere', 'region');
  try { fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(w, 'dimensions', 'minecraft', 'the_nether'), 'junction'); } catch { t.skip('links are not allowed here'); return; }
  assert.deepEqual(ids(await openWorld(w)), [OVERWORLD, NETHER]);
});

/** Holds session.lock like the game does, from another process. Resolves to a function that lets go, or null. */
function holdLock(file) {
  const [cmd, args] = process.platform === 'win32'
    ? ['powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${file}', 'Open', 'ReadWrite', 'ReadWrite, Delete'); $f.Lock(0, [long]::MaxValue); 'ready'; [Console]::In.ReadLine()`]]
    : ['python3', ['-c', 'import fcntl, sys\nf = open(sys.argv[1], "r+b")\nfcntl.lockf(f, fcntl.LOCK_EX)\nprint("ready", flush=True)\nsys.stdin.readline()', file]];
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    child.on('error', () => resolve(null));
    child.stdin.on('error', () => {});
    child.on('exit', () => resolve(null));
    child.stdout.once('data', () => resolve(() => new Promise((gone) => { child.once('exit', gone); child.stdin.end('\n'); })));
  });
}

test('a world that is open in the game is noticed and left alone', async (t) => {
  const w = H.makeWorld(path.join(H.tempDir(t), 'w')), lock = path.join(w, 'session.lock');
  region(w, 'region');
  assert.equal(await isInUse(w), false);
  fs.writeFileSync(lock, '\u2603');
  assert.equal(await isInUse(w), false, 'the file alone means nothing, it always stays behind');
  const release = await holdLock(lock);
  if (!release) { t.skip('no way to lock a file here'); return; }
  try {
    assert.equal(await isInUse(w), true);
    const { warnings } = await buildPlan({ format: 2, target: { path: w }, dims: { [OVERWORLD]: { layers: [] } } }, openWorld);
    assert.deepEqual(warnings.map((x) => [x.level, x.code]), [['block', 'in-use']]);
  } finally { await release(); }
  assert.equal(await isInUse(w), false);
});

test('lists and the folder browser find worlds', async (t) => {
  const dir = H.tempDir(t);
  region(H.makeWorld(path.join(dir, 'b'), { name: 'Bravo' }), 'region'); H.makeWorld(path.join(dir, 'a'), { name: '<img src=x onerror=alert(1)>' }); fs.mkdirSync(path.join(dir, 'not a world'));
  assert.deepEqual((await listWorlds(dir)).map((w) => [w.folder, w.name, w.regions]), [['a', '<img src=x onerror=alert(1)>', 0], ['b', 'Bravo', 1]]);
  const b = await browse(dir);
  assert.deepEqual(b.folders.map((f) => [f.name, f.world]), [['a', true], ['b', true], ['not a world', false]]); assert.equal(b.parent, path.dirname(dir));
  await assert.rejects(browse(path.join(dir, 'nope')), /does not exist/);
});
