'use strict';
/**
 * Writing to a world, in a way that can always be undone.
 *
 *   1. Every new file is built in a staging folder and read back to check it.
 *      Until this is finished the world has not been touched at all.
 *   2. A journal is written, then each current file is moved (not copied) into a
 *      backup and the new one takes its place. Moving is quick and needs no space.
 *   3. The journal is removed. If the computer crashes before that, the journal is
 *      found the next time the world is opened and everything can be put back.
 *
 * Undoing a change is the same procedure with the backup as the source, so an undo
 * can be undone as well. No file is ever deleted unless the user deletes a backup.
 *
 * All of it lives in <world>/region-tool/, which Minecraft ignores.
 */

const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');
const { REGION_NAME, EXTERNAL_NAME, regionName } = require('./region');
const { WorldError, newDimension, sameFolders, isInUse, KINDS, TOOL_DIR } = require('./worlds');
const { Cancelled } = require('./pool');
const { version } = require('../package.json');

const fsp = fs.promises;
const ID = /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-[0-9a-f]{4,16}$/;
const CLEAN = { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }; // Windows can hold on to folders for a moment
const SPARE = 64 * 1024 * 1024; // free space to leave on the disk

const NOTE = `This folder belongs to MC Region Tool.

backups/   files that were replaced or removed, one folder per change.
           Use History in the tool to put them back.
staging/   temporary files. Safe to delete when the tool is not running.
set-aside/ files the game saved while a change was interrupted halfway. They were
           taken out of the world when the old files were put back.

Minecraft ignores this folder. Deleting it only means that earlier changes can
no longer be undone.
`;

const toolDir = (world, ...rest) => path.join(world.path, TOOL_DIR, ...rest);
const exists = async (p) => { try { await fsp.lstat(p); return true; } catch { return false; } };
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ── Moving files ─────────────────────────────────────────────────────────────

/** Virus scanners and sync tools can hold files for a moment, so this tries for a few seconds. */
async function patiently(action) {
  for (let attempt = 0; ; attempt++) {
    try { return await action(); } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(e.code) || attempt >= 12) throw e;
      await pause(50 + attempt * 50);
    }
  }
}

/** Renames a file, never over an existing one. */
async function move(from, to) {
  if (await exists(to)) throw new Error(`${path.basename(to)} already exists`);
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try { await patiently(() => fsp.rename(from, to)); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    // A folder that links to another drive. The copy only gets its name once it is
    // complete, so a crash can leave the file in both places but never half of it.
    const part = `${to}.part`;
    const { atime, mtime } = await fsp.stat(from);
    await fsp.copyFile(from, part);
    const fh = await fsp.open(part, 'r+');
    try { await fh.utimes(atime, mtime); await fh.sync(); } finally { await fh.close(); }
    await patiently(() => fsp.rename(part, to));
    await patiently(() => fsp.unlink(from));
  }
}

async function sameContent(a, b) {
  const [x, y] = await Promise.all([fsp.stat(a), fsp.stat(b)]);
  return x.size === y.size && (await fsp.readFile(a)).equals(await fsp.readFile(b));
}

/** What tells whether a file is still the one this tool put there. Some disks only keep even seconds. */
const signature = (st) => ({ size: st.size, mtime: Math.round(st.mtimeMs) });
const isStill = (st, known) => st.size === known.size && Math.abs(st.mtimeMs - known.mtime) <= 2000;

async function writeJson(file, value) {
  const temp = `${file}.tmp`;
  const fh = await fsp.open(temp, 'w');
  try { await fh.writeFile(JSON.stringify(value, null, 1)); await fh.sync(); } finally { await fh.close(); }
  await patiently(() => fsp.rename(temp, file));
}

/**
 * The paths involved in one file operation. Built only from checked parts: a world
 * downloaded from the internet could contain a manipulated backup, and that must
 * never be able to point outside the world.
 * @param {object} [layouts] dimension -> folder layout, as noted when the change was made
 * @param {Map} places what was found out so far, shared by the files of one change
 */
async function resolve(world, op, layouts, places) {
  if (!KINDS.includes(op.kind) || !(REGION_NAME.test(op.file) || EXTERNAL_NAME.test(op.file))) throw new WorldError('The backup is damaged.');
  if (typeof op.dim !== 'string' || !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(op.dim) || op.dim.includes('..')) throw new WorldError('The backup is damaged.');
  let at = places.get(op.dim);
  if (!at) {
    const dim = world.dims.get(op.dim) || await newDimension(world, op.dim);
    const dirs = (layouts && await sameFolders(world, op.dim, layouts[op.dim])) || dim.dirs;
    places.set(op.dim, at = { dirs, layout: dim.dirs === dirs ? dim.layout : layouts[op.dim] });
  }
  if (!at.dirs[op.kind]) throw new WorldError('The backup is damaged.');
  return {
    live: path.join(at.dirs[op.kind], op.file),
    stored: path.join(op.dim.replace(/[:/]/g, '+'), op.kind, op.file),
    layout: at.layout,
  };
}

// ── The transaction ──────────────────────────────────────────────────────────

function newId(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}-${randomBytes(6).toString('hex')}`;
}

/**
 * Swaps files in. `fresh` is the folder the new files come from, relative to the
 * tool folder: a staging folder, or an older backup when undoing.
 * @param {Array<{dim, kind, file, put:boolean}>} ops put=false removes the file
 */
async function commit(world, id, ops, fresh, { layouts, ...details }, onProgress = () => {}) {
  const steps = [], places = new Map(), folders = {};
  for (const op of ops) {
    const { live, stored, layout } = await resolve(world, op, layouts, places);
    folders[op.dim] = layout;
    const there = await exists(live);
    if (!there && !op.put) continue;
    let after;
    if (op.put) {
      try { after = signature(await fsp.stat(toolDir(world, fresh, stored))); } catch { throw failure('nothing has been changed', `The file ${op.kind}/${op.file} is missing from the backup.`); }
    }
    steps.push({ dim: op.dim, kind: op.kind, file: op.file, action: !op.put ? 'delete' : there ? 'replace' : 'create', after, live, stored });
  }
  const before = await manifests(world);
  const manifest = {
    format: 1, id, seq: 1 + (before.length ? before[0].seq : 0), here: id, there: await stateOf(world, before) || `start-${id}`, at: new Date().toISOString(), tool: version, ...details, layouts: folders,
    ops: steps.map(({ dim, kind, file, action, after }) => ({ dim, kind, file, action, after })),
  };
  const backup = toolDir(world, 'backups', id);
  await fsp.mkdir(path.join(backup, 'files'), { recursive: true });
  if (!await exists(toolDir(world, 'README.txt'))) await fsp.writeFile(toolDir(world, 'README.txt'), NOTE);

  // The journal comes first and goes last. That way a backup without a journal is always
  // complete, and one without a manifest has not moved a single file.
  let begun = false;
  try {
    await writeJson(toolDir(world, 'journal.json'), { id, fresh });
    begun = true;
    await writeJson(path.join(backup, 'manifest.json'), manifest);
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.action !== 'create') await move(s.live, path.join(backup, 'files', s.stored));
      if (s.action !== 'delete') await move(toolDir(world, fresh, s.stored), s.live);
      onProgress(i + 1, steps.length);
    }
    await writeJson(toolDir(world, 'state.json'), { at: manifest.here });
    await patiently(() => fsp.unlink(toolDir(world, 'journal.json')));
  } catch (e) {
    if (!begun) {
      await fsp.rm(backup, CLEAN).catch(() => {}); // still empty
      throw failure('nothing has been changed', explain(e));
    }
    try { if (!(await rollback(world)).recovered) throw new Error('the journal is missing'); } catch (again) {
      throw new WorldError(`Writing failed (${e.message}) and so did putting the files back (${again.message}). Nothing is lost: free the file, open the world in the tool again and choose "Put everything back".`);
    }
    throw failure('everything was put back the way it was', explain(e));
  }
  return manifest;
}

/** An error whose reason can be told apart from what it means for the world. */
const failure = (outcome, reason) => Object.assign(new WorldError(`Writing failed, so ${outcome}. ${reason}`), { reason });

function explain(e) {
  if (['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) return 'Another program is using one of the files. Close Minecraft and any backup or sync software, then try again.';
  if (e.code === 'ENOSPC') return 'The disk is full.';
  if (e.code === 'EROFS') return 'The disk is write protected.';
  return `(${e.message})`;
}

/** Reads the journal of an interrupted change, or null if there is none. */
async function pending(world) {
  let text;
  try { text = await fsp.readFile(toolDir(world, 'journal.json'), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new WorldError(`The notes about an earlier change to this world cannot be read. ${explain(e)}`); // never guess that there is none
  }
  try {
    const j = JSON.parse(text);
    const [folder, id, files] = String(j.fresh).split('/');
    const ok = ID.test(j.id) && ID.test(id) && ((folder === 'staging' && files === undefined) || (folder === 'backups' && files === 'files'));
    return ok ? j : null;
  } catch { return null; }
}

/**
 * Puts everything back after a change that did not finish, once the user asks for it.
 * @returns {Promise<{recovered: boolean, aside: number}>} aside: files the game had saved
 *          since. They are kept in set-aside/.
 */
async function recover(world) {
  if (await isInUse(world.path)) throw new WorldError(`"${world.name}" is open in Minecraft. Close it first.`);
  return rollback(world);
}

/** Safe to repeat, in case it gets interrupted as well. */
async function rollback(world) {
  const j = await pending(world);
  if (!j) return { recovered: false, aside: 0 };
  const backup = toolDir(world, 'backups', j.id);
  let ops = [], layouts, there;
  // No manifest: nothing was moved yet, or everything is back and only the clean-up was cut short.
  try { ({ ops, layouts, there } = JSON.parse(await fsp.readFile(path.join(backup, 'manifest.json'), 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const places = new Map();
  const staged = j.fresh.startsWith('staging/'); // staging is thrown away below, a backup is not
  let aside = 0;
  const setAside = async (file, stored) => {
    const { dir, name, ext } = path.parse(toolDir(world, 'set-aside', j.id, stored));
    let to = path.join(dir, name + ext);
    for (let n = 2; await exists(to); n++) to = path.join(dir, `${name} (${n})${ext}`);
    await move(file, to);
    aside++;
  };
  for (const op of [...ops].reverse()) {
    const { live, stored } = await resolve(world, op, layouts, places);
    const kept = path.join(backup, 'files', stored), source = toolDir(world, j.fresh, stored);
    const hasKept = await exists(kept), isNew = op.action !== 'delete', hasSource = isNew && await exists(source);
    if (op.action !== 'create' && !hasKept) continue; // not reached yet, or back already
    if (await exists(live)) {
      if (hasKept && (hasSource || !isNew) && await sameContent(live, kept)) { await fsp.unlink(kept); continue; } // only copied so far, see move()
      if (hasSource && await sameContent(live, source)) await fsp.unlink(live); // the same, the other way round
      else if (op.action === 'create' && hasSource) continue; // made by the game, our file never got here
      // The game may have been started since and saved into the new file. Then it is not ours to discard.
      else if (isNew && !hasSource && (!staged || (op.after && isStill(await fsp.stat(live), op.after)))) await move(live, source);
      else await setAside(live, stored);
    }
    if (hasKept) await move(kept, live);
  }
  if (there) await writeJson(toolDir(world, 'state.json'), { at: there });
  if (await holdsFiles(path.join(backup, 'files'))) throw new Error('some files are still in the backup'); // cannot happen, but this is not the place to rely on that
  await fsp.rm(backup, CLEAN);
  if (staged) await fsp.rm(toolDir(world, 'staging'), CLEAN);
  await patiently(() => fsp.unlink(toolDir(world, 'journal.json')));
  return { recovered: true, aside };
}

async function holdsFiles(dir) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory() ? await holdsFiles(path.join(dir, e.name)) : !e.name.endsWith('.part')) return true;
  }
  return false;
}

// ── Applying a plan ──────────────────────────────────────────────────────────

async function freeSpace(dir) {
  try { const s = await fsp.statfs(dir); return s.bavail * s.bsize; } catch { return null; }
}

const megabytes = (n) => `${Math.ceil(n / 1048576).toLocaleString('en')} MB`;

/**
 * @param {object} plan from buildPlan()
 * @param {object} options
 * @param {Pool} options.pool
 * @param {object} options.project stored in the backup so the layout can be reopened
 * @param {string} [options.note]
 * @param {(p:{phase, done, total}) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 */
async function applyPlan(plan, { pool, project, note = '', onProgress = () => {}, signal }) {
  const world = plan.target;
  const blocked = plan.warnings.find((w) => w.level === 'block');
  if (blocked) throw new WorldError(blocked.text);
  if (await pending(world)) throw new WorldError('An earlier change to this world was interrupted. Put everything back first.');

  const free = await freeSpace(world.path);
  if (free !== null && free < plan.totals.bytes + SPARE) {
    throw new WorldError(`There is not enough space on the disk. This needs about ${megabytes(plan.totals.bytes + SPARE)}, and ${megabytes(free)} are free.`);
  }

  const id = newId();
  const staging = `staging/${id}`;
  await fsp.rm(toolDir(world, 'staging'), CLEAN); // left over from a crash
  await fsp.mkdir(toolDir(world, staging), { recursive: true });

  const jobs = plan.dims.flatMap((d) => d.jobs.map((job) => ({ d, job })));
  const ops = [];
  const problems = [];
  const stats = { blockEntities: 0, entities: 0, ticks: 0, structures: 0, points: 0, modded: 0, unsure: 0, healed: 0 };
  const clashes = [];
  let done = 0, changed = 0;
  onProgress({ phase: 'build', done, total: jobs.length });

  const stop = new AbortController();
  const abort = () => stop.abort();
  if (signal) signal.addEventListener('abort', abort, { once: true });
  try {
    // Wait for every worker, also after a failure: none may still be writing when
    // the staging folder is cleaned up.
    const outcomes = await Promise.allSettled(jobs.map(async ({ d, job }) => {
      const out = {};
      for (const kind of KINDS) out[kind] = toolDir(world, staging, d.id.replace(/[:/]/g, '+'), kind);
      let r;
      try { r = await pool.run('compose', { ...job, current: d.dirs, out }, { priority: 10, signal: stop.signal }); } catch (e) {
        stop.abort(); // one failure stops the rest
        throw e;
      }
      let any = false;
      for (const kind of KINDS) {
        const f = r.files[kind];
        if (f.action === 'keep') continue;
        any = true;
        ops.push({ dim: d.id, kind, file: regionName(job.rx, job.rz), put: f.action === 'write' });
        for (const name of f.externals) ops.push({ dim: d.id, kind, file: name, put: true });
        // Oversized chunks of the old file live in files of their own.
        for (const name of await externalsOf(d.dirs[kind], job.rx, job.rz)) {
          if (!f.externals.includes(name)) ops.push({ dim: d.id, kind, file: name, put: false });
        }
      }
      if (any) changed++;
      for (const k of Object.keys(stats)) stats[k] += r.stats[k];
      for (const at of r.stats.clashes) clashes.push({ dim: d.id, ...at });
      for (const p of r.problems) problems.push({ dim: d.id, ...p });
      onProgress({ phase: 'build', done: ++done, total: jobs.length });
    }));
    if (signal && signal.aborted) throw new Cancelled();
    const failed = outcomes.find((o) => o.status === 'rejected' && !(o.reason instanceof Cancelled));
    if (failed) throw new WorldError(`Building the new files failed, so nothing has been changed. ${explain(failed.reason)}`);
    if (await isInUse(world.path)) throw new WorldError(`"${world.name}" was opened in Minecraft in the meantime. Nothing has been changed. Close it and try again.`);

    const result = { id: null, changed, regions: jobs.length, stats, clashes, problems };
    if (!ops.length) return result;
    onProgress({ phase: 'swap', done: 0, total: ops.length });
    await commit(world, id, ops, staging, { kind: 'apply', note, project, totals: plan.totals, stats },
      (n, total) => onProgress({ phase: 'swap', done: n, total }));
    return { ...result, id };
  } finally { // whatever went wrong is passed on, also after a click on Cancel
    if (signal) signal.removeEventListener('abort', abort);
    // The journal is gone unless putting files back failed; then staging is still needed.
    // Whether the clean-up works or not changes nothing about the result.
    if (!await pending(world).catch(() => true)) await fsp.rm(toolDir(world, 'staging'), CLEAN).catch(() => {});
    await tidy(world).catch(() => {});
  }
}

async function externalsOf(dir, rx, rz) {
  let names;
  try { names = await fsp.readdir(dir); } catch { return []; }
  return names.filter((n) => {
    const m = EXTERNAL_NAME.exec(n);
    return m && Number(m[1]) >> 5 === rx && Number(m[2]) >> 5 === rz;
  });
}

// ── History ──────────────────────────────────────────────────────────────────

// The history is a tree. Every change is an edge between two states of the world, and
// its backup holds the files that lead to the other end (`there`). Undoing a change
// walks along its edge and turns it around, so that the new backup leads back. After
// an undo something else can be done as well; that only starts another branch, and
// every earlier state stays within reach.

async function readManifest(world, id) {
  if (!ID.test(id)) throw new WorldError('Unknown backup.');
  try {
    const m = JSON.parse(await fsp.readFile(toolDir(world, 'backups', id, 'manifest.json'), 'utf8'));
    if (m.id !== id || !Array.isArray(m.ops) || !m.here || !m.there) throw new Error();
    return m;
  } catch { throw new WorldError('That backup cannot be read.'); }
}

/**
 * All readable manifests, newest first. They count up, because a clock can be set back.
 * An undo takes over the files of the backup it came from. That one is then removed, but
 * after a crash at the wrong moment it can still be there, empty, and is left out here.
 */
async function manifests(world, spent = false) {
  let ids;
  try { ids = (await fsp.readdir(toolDir(world, 'backups'))).filter((n) => ID.test(n)); } catch { return []; }
  const all = [];
  for (const id of ids) try { all.push(await readManifest(world, id)); } catch { /* not one of ours, or damaged */ }
  const replaced = new Set(all.map((m) => m.replaces).filter(Boolean));
  return all.filter((m) => replaced.has(m.id) === spent).sort((x, y) => y.seq - x.seq);
}
async function removeSpent(world) {
  for (const m of await manifests(world, true)) await fsp.rm(toolDir(world, 'backups', m.id), CLEAN).catch(() => {}); // does no harm if it stays
}

/**
 * The state the world is in. It is written down on its own, because the newest backup
 * may be missing: someone could have deleted its folder by hand.
 */
async function stateOf(world, all) {
  try { const { at } = JSON.parse(await fsp.readFile(toolDir(world, 'state.json'), 'utf8')); if (typeof at === 'string') return at; } catch { /* then the newest change tells */ }
  return all.length ? all[0].here : null;
}

/** Finds ways through the history, starting at the state `at`. */
function treeOf(all, at) {
  /** Which change was walked along to reach each state, starting at `from` and not using `without`. */
  const explore = (from, without) => {
    const via = new Map([[from, null]]);
    for (const state of via.keys()) {
      for (const m of all) {
        const next = m === without ? undefined : m.here === state ? m.there : m.there === state ? m.here : undefined;
        if (next !== undefined && !via.has(next)) via.set(next, { m, from: state });
      }
    }
    return via;
  };
  const reached = explore(at);
  return {
    /** The changes to walk along, in this order, to get to the other end of `m`. `m` is the last. Null if there is no way. */
    pathTo(m) {
      if (!reached.has(m.there)) return null;
      const path_ = [];
      for (let step = reached.get(m.there); step; step = reached.get(step.from)) path_.unshift(step.m);
      return path_[path_.length - 1] === m ? path_ : null;
    },
    /** The changes that cannot be reached any more without `m`. */
    beyond(m) { const far = explore(m.there, m); return all.filter((o) => o !== m && far.has(o.here) && far.has(o.there)); },
  };
}

/**
 * Newest first. For each change: `path`, the others that are undone or redone on the
 * way to it (null if it cannot be reached), `beyond`, those that need it, and
 * `playedSince`, the regions the game has saved again since the tool last wrote them.
 */
async function history(world) {
  const all = await manifests(world), tree = treeOf(all, await stateOf(world, all)), judged = new Set(), out = [];
  for (const m of all) {
    let playedSince = 0;
    const places = new Map();
    for (const op of m.ops) {
      const name = `${op.dim} ${op.file}`;
      if (op.kind !== 'region' || judged.has(name)) continue;
      judged.add(name); // an older change has nothing to say about this file any more
      // Where files were deleted, the game makes new ones as soon as someone goes there.
      try {
        const st = await fsp.stat((await resolve(world, op, m.layouts, places)).live);
        if (!op.after || !isStill(st, op.after)) playedSince++;
      } catch { /* no file */ }
    }
    const way = tree.pathTo(m);
    out.push({
      id: m.id, at: m.at, kind: m.kind, note: m.note || '', totals: m.totals || null, files: m.ops.length,
      size: await folderSize(toolDir(world, 'backups', m.id, 'files')), hasProject: Boolean(m.project), savedAt: m.project?.savedAt || null, playedSince,
      path: way && way.slice(0, -1).map((o) => o.id), beyond: tree.beyond(m).map((o) => o.id),
    });
  }
  return out;
}

async function folderSize(dir) {
  let total = 0;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await folderSize(p);
    else try { total += (await fsp.stat(p)).size; } catch { /* gone */ }
  }
  return total;
}

/**
 * Takes the world to the other end of the change `id`: before it, or after it if it had
 * been undone. Changes that lie in between are undone or redone on the way.
 * @returns {{ undone: number, project: object|null }} the layout of change `id`
 */
async function undo(world, id, onProgress = () => {}) {
  if (await isInUse(world.path)) throw new WorldError(`"${world.name}" is open in Minecraft. Close it first.`);
  if (await pending(world)) throw new WorldError('An earlier change to this world was interrupted. Put everything back first.');
  await removeSpent(world);
  const all = await manifests(world), goal = all.find((m) => m.id === id);
  if (!goal) throw new WorldError('Unknown backup.');
  const way = treeOf(all, await stateOf(world, all)).pathTo(goal);
  if (!way) throw new WorldError('This change cannot be undone any more, because a later backup it depends on is missing.');
  let steps = 0;
  for (const m of way) {
    try {
      const ops = await reversed(world, m);
      await commit(world, newId(), ops, `backups/${m.id}/files`, {
        kind: m.kind === 'undo' ? 'apply' : 'undo', note: m.note, project: m.project, totals: m.totals, stats: m.stats,
        replaces: m.id, layouts: m.layouts, here: m.there, there: m.here,
      }, (n, total) => onProgress({ phase: 'swap', done: n, total }));
    } catch (e) {
      if (!steps) throw e;
      throw new WorldError(`This took ${way.length} steps, and ${steps === 1 ? 'the first one' : `the first ${steps}`} worked. The change from ${m.at.slice(0, 10)} ("${m.note}") is still as it was. ${e.reason || e.message}`);
    }
    await removeSpent(world);
    steps++;
  }
  return { undone: steps, project: goal.project || null };
}

/** What has to be done to undo a change: everything it did, the other way round. */
async function reversed(world, m) {
  const ops = m.ops.map((op) => ({ dim: op.dim, kind: op.kind, file: op.file, put: op.action !== 'create' }));
  // The game may have moved a chunk that has grown too large into a file of its own since.
  // It belongs to the region file that is about to be replaced, so it goes along.
  const known = new Set(ops.map((op) => `${op.dim} ${op.kind} ${op.file}`)), places = new Map();
  for (const { dim, kind, file } of m.ops) {
    const [, x, z] = REGION_NAME.exec(file) || [];
    if (x === undefined) continue;
    const { live } = await resolve(world, { dim, kind, file }, m.layouts, places);
    for (const name of await externalsOf(path.dirname(live), Number(x), Number(z))) if (!known.has(`${dim} ${kind} ${name}`)) ops.push({ dim, kind, file: name, put: false });
  }
  return ops;
}

/**
 * Deletes a backup, and with it all that could only be reached through it. Without this
 * one, the others would bring back a mixture.
 */
async function forget(world, id) {
  if (await pending(world)) throw new WorldError('An earlier change to this world was interrupted. Put everything back first.');
  await removeSpent(world);
  const all = await manifests(world), m = all.find((o) => o.id === id);
  if (!m) throw new WorldError('Unknown backup.');
  for (const o of [...treeOf(all, await stateOf(world, all)).beyond(m).reverse(), m]) await fsp.rm(toolDir(world, 'backups', o.id), CLEAN);
  await tidy(world);
}

/** Removes the tool's folder once there is nothing in it any more. Whatever was set aside stays. */
async function tidy(world) {
  const empty = async (dir) => { try { await fsp.rmdir(dir); return true; } catch (e) { return e.code === 'ENOENT'; } };
  if (!await empty(toolDir(world, 'backups'))) return;
  if ((await fsp.readdir(toolDir(world)).catch(() => [])).every((n) => n === 'README.txt' || n === 'state.json')) {
    for (const n of ['README.txt', 'state.json']) await fsp.rm(toolDir(world, n), { force: true });
    await empty(toolDir(world));
  }
}

/** The layout a change was made with. */
async function projectOf(world, id) { return (await readManifest(world, id)).project || null; }

// ── Working on a copy ────────────────────────────────────────────────────────

/**
 * Copies a whole world next to the original under a new name.
 * @returns {Promise<{path: string, folders: string[]}>} the new world, and every folder made for it
 */
async function duplicate(world, name, onProgress = () => {}, signal) {
  const clean = String(name).trim();
  if (!clean || clean.length > 100 || /[<>:"/\\|?*\u0000-\u001f]/.test(clean) || /^\.+$/.test(clean) || /[. ]$/.test(clean)
    || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean)) {
    throw new WorldError('That name cannot be used for a folder.');
  }
  if (await pending(world)) throw new WorldError('An earlier change to this world was interrupted. Put everything back first.');
  const target = path.join(path.dirname(world.path), clean);
  const roots = [[world.path, target]];
  for (const d of world.dims.values()) { // Spigot and Paper keep the Nether and End next door
    if (d.layout === 'split') { const from = path.dirname(d.base); roots.push([from, target + from.slice(world.path.length)]); }
  }
  for (const [, to] of roots) if (await exists(to)) throw new WorldError(`A folder named "${path.basename(to)}" already exists there.`);

  const files = [];
  let bytes = 0;
  const walk = async (from, to, top) => {
    for (const e of await fsp.readdir(from, { withFileTypes: true })) {
      // Not the lock, not the backups, and not the ID by which Bukkit servers tell worlds apart.
      if (top && ['session.lock', 'uid.dat', TOOL_DIR].includes(e.name)) continue;
      const st = await fsp.stat(path.join(from, e.name)).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) await walk(path.join(from, e.name), path.join(to, e.name), false);
      else if (st.isFile()) { files.push([path.join(from, e.name), path.join(to, e.name)]); bytes += st.size; }
    }
  };
  for (const [from, to] of roots) await walk(from, to, true);
  const free = await freeSpace(path.dirname(world.path));
  if (free !== null && free < bytes + SPARE) throw new WorldError(`There is not enough space for a copy. It needs about ${megabytes(bytes + SPARE)}, and ${megabytes(free)} are free.`);

  const folders = [];
  try {
    for (const [, to] of roots) { await fsp.mkdir(to); folders.push(to); }
    for (let i = 0; i < files.length; i++) {
      if (signal && signal.aborted) throw new Cancelled();
      const [from, to] = files[i];
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.copyFile(from, to);
      onProgress({ phase: 'copy', done: i + 1, total: files.length });
    }
    if (await exists(path.join(target, 'level.dat'))) await rename(target, clean);
  } catch (e) {
    await discard(folders);
    throw e;
  }
  return { path: target, folders };
}

/** Removes an unfinished copy. Only ever called with folders that duplicate() has just made. */
async function discard(folders) { for (const f of folders) await fsp.rm(f, CLEAN); }

/** Gives a world the name shown in the game's world list. */
async function rename(dir, name) {
  const zlib = require('zlib');
  const { parse, serialize, get, T } = require('./nbt');
  const { unpack } = require('./worlds');
  const file = path.join(dir, 'level.dat');
  const tree = parse(unpack(await fsp.readFile(file)));
  const data = get(tree, 'Data');
  if (!data) return;
  data.value.set('LevelName', { type: T.STRING, value: name });
  await fsp.writeFile(file, zlib.gzipSync(serialize(tree)));
}

module.exports = { applyPlan, history, manifests, undo, forget, projectOf, pending, recover, rollback, duplicate, discard, rename, commit, toolDir };
