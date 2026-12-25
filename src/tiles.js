'use strict';
/**
 * Terrain previews, drawn once per region file and then kept in the system's
 * cache folder. A changed region file gets a new key, so nothing goes stale.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { regionName } = require('./region');

const fsp = fs.promises;
const STYLE = 1; // raise when the drawing changes
const LIMIT = 400 * 1024 * 1024;

function cacheDir() {
  if (process.env.MC_REGION_TOOL_CACHE) return process.env.MC_REGION_TOOL_CACHE;
  const home = os.homedir();
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME || path.join(home, '.cache');
  return path.join(base, 'mc-region-tool');
}

class Tiles {
  constructor(pool, dir = path.join(cacheDir(), 'previews')) {
    this.pool = pool;
    this.dir = dir;
    this.running = new Map();
    this.written = 0;
  }

  fileFor(dim, info) {
    const file = path.join(dim.dirs.region, regionName(info.x, info.z));
    const key = createHash('sha1').update(JSON.stringify([STYLE, file, info.size, info.mtime, dim.id === 'minecraft:the_nether'])).digest('hex');
    return { file, stem: path.join(this.dir, key.slice(0, 2), key) };
  }

  /** @returns {Promise<Buffer>} PNG, 512 or 128 pixels wide */
  async image(dim, info, size, signal) {
    const { stem } = this.fileFor(dim, info);
    const name = `${stem}-${size === 512 ? 512 : 128}.png`;
    try { return await fsp.readFile(name); } catch { /* not drawn yet */ }
    const r = await this.draw(dim, info, signal);
    return size === 512 ? r.large : r.small;
  }

  /** Minutes that players spent near each chunk; -1 where there is no chunk. */
  async minutes(dim, info, signal) {
    const { stem } = this.fileFor(dim, info);
    try { return JSON.parse(await fsp.readFile(`${stem}.json`, 'utf8')).minutes; } catch { /* not drawn yet */ }
    return (await this.draw(dim, info, signal, 5)).minutes;
  }

  /** Draws a region. Several requests for the same one share the work. */
  draw(dim, info, signal, priority = 0) {
    const { file, stem } = this.fileFor(dim, info);
    let job = this.running.get(stem);
    if (!job) {
      const stop = new AbortController();
      job = { waiting: 0, stop };
      job.done = this.pool.run('preview', { file, x: info.x, z: info.z, dim: dim.id }, { signal: stop.signal, priority })
        .then(async (r) => { r.large = Buffer.from(r.large); r.small = Buffer.from(r.small); await this.keep(stem, r); return r; })
        .finally(() => this.running.delete(stem));
      job.done.catch(() => {}); // every waiter handles its own failure
      this.running.set(stem, job);
    }
    job.waiting++;
    if (signal) signal.addEventListener('abort', () => { if (--job.waiting === 0) job.stop.abort(); }, { once: true });
    return job.done;
  }

  async keep(stem, r) {
    try {
      await fsp.mkdir(path.dirname(stem), { recursive: true });
      await Promise.all([
        fsp.writeFile(`${stem}-512.png`, r.large), fsp.writeFile(`${stem}-128.png`, r.small),
        fsp.writeFile(`${stem}.json`, JSON.stringify({ minutes: r.minutes, versions: r.versions, unreadable: r.unreadable })),
      ]);
      this.written += r.large.length + r.small.length;
      if (this.written > LIMIT / 8) { this.written = 0; await this.trim(); }
    } catch { /* a cache that cannot be written is only slower */ }
  }

  /** Drops the oldest previews once the cache has grown too large. */
  async trim(limit = LIMIT) {
    const files = [];
    try {
      for (const sub of await fsp.readdir(this.dir)) {
        for (const n of await fsp.readdir(path.join(this.dir, sub))) {
          const p = path.join(this.dir, sub, n);
          const st = await fsp.stat(p);
          files.push({ p, size: st.size, time: st.mtimeMs });
        }
      }
    } catch { return; }
    let total = files.reduce((a, f) => a + f.size, 0);
    for (const f of files.sort((a, b) => a.time - b.time)) {
      if (total <= limit) break;
      await fsp.rm(f.p, { force: true });
      total -= f.size;
    }
  }
}

module.exports = { Tiles, cacheDir };
