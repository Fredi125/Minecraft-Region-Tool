'use strict';
/** What other websites, and other programs, must not be able to do. */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Pool } = require('../src/pool');
const H = require('./helpers');

function serve(t) {
  process.env.MC_REGION_TOOL_CACHE = H.tempDir(t);
  const { createServer } = require('../src/http');
  const { createApi } = require('../src/api');
  const pool = new Pool(1), server = createServer(createApi({ pool, version: 'test' }), { version: 'test' });
  t.after(async () => { server.close(); await pool.close(); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const ask = (method, url, { headers = {}, body } = {}) => new Promise((done, failed) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: `localhost:${port}`, ...headers } }, (res) => {
          const parts = []; res.on('data', (d) => parts.push(d)); res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
        });
        req.on('error', failed); req.end(body);
      });
      const api = async (method, name, data) => {
        const r = await ask(method, `/api/${name}`, { headers: { 'X-Token': server.token, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) }, body: method === 'POST' ? JSON.stringify(data) : undefined });
        return { status: r.status, body: /json/.test(r.headers['content-type']) ? JSON.parse(r.body) : r.body };
      };
      const finish = async ({ body: { job } }) => { for (;;) { const j = (await api('GET', `job?id=${job}`)).body; if (j.state !== 'running') return j; await new Promise((r) => { setTimeout(r, 20); }); } };
      resolve({ ask, api, finish, token: server.token, port });
    });
  });
}

test('nothing works without the secret, however the request is made', async (t) => {
  const s = await serve(t);
  for (const [method, url, options] of [['GET', '/api/start', {}], ['GET', '/api/browse?path=/', {}], ['GET', '/api/start', { headers: { 'X-Token': 'x'.repeat(48) } }], ['GET', `/api/start?token=${s.token}`, {}],
    ['POST', '/api/quit', { headers: { 'Content-Type': 'text/plain' }, body: '{}' }], ['POST', '/api/apply', { headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' }]]) assert.equal((await s.ask(method, url, options)).status, 401, `${method} ${url}`);
  assert.equal((await s.api('GET', 'start')).status, 200);
});

test('other host names are refused, which stops DNS rebinding', async (t) => {
  const s = await serve(t);
  for (const host of ['evil.example', `evil.example:${s.port}`, `localhost.evil.example:${s.port}`, 'localhost']) {
    assert.equal((await s.ask('GET', '/', { headers: { Host: host } })).status, 403, host);
    assert.equal((await s.ask('GET', '/api/start', { headers: { Host: host, 'X-Token': s.token } })).status, 403, host);
  }
  assert.equal((await s.ask('GET', '/', { headers: { Host: `127.0.0.1:${s.port}` } })).status, 200);
});

test('the page is locked down and only the page is served', async (t) => {
  const s = await serve(t), page = await s.ask('GET', '/'), text = page.body.toString();
  const nonce = /script-src 'nonce-([^']+)'/.exec(page.headers['content-security-policy'])[1];
  assert.ok(text.includes(`<script nonce="${nonce}">`)); assert.ok(text.includes(s.token)); assert.doesNotMatch(text, /\{\{[A-Z]+\}\}/, 'every placeholder is filled in');
  assert.match(page.headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/); assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.notEqual(/nonce-([^']+)/.exec((await s.ask('GET', '/')).headers['content-security-policy'])[1], nonce);
  for (const url of ['/server.js', '/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/.git/config']) assert.equal((await s.ask('GET', url)).status, 404, url);
  assert.equal((await s.ask('PUT', '/')).status, 405);
});

test('malformed requests get an answer, not a crash', async (t) => {
  const s = await serve(t), headers = { 'X-Token': s.token };
  assert.equal((await s.ask('POST', '/api/plan', { headers: { ...headers, 'Content-Type': 'application/json' }, body: '{' })).status, 400);
  assert.equal((await s.ask('POST', '/api/plan', { headers, body: '{}' })).status, 415);
  assert.equal((await s.api('POST', 'plan', {})).status, 400); assert.equal((await s.api('POST', 'plan', { project: { dims: 5 } })).status, 400);
  assert.equal((await s.api('GET', 'nothing')).status, 404); assert.equal((await s.api('GET', 'job?id=x')).status, 404); assert.equal((await s.api('GET', 'tile?world=/nowhere&x=0&z=0')).status, 400);
  assert.equal((await s.api('POST', 'open', { path: 12 })).status, 400);
});

test('a merge through the server, from opening to undo', async (t) => {
  const s = await serve(t), dir = H.tempDir(t);
  const target = H.makeWorld(path.join(dir, 'target')), source = H.makeWorld(path.join(dir, 'source'), { name: 'Source', seed: 1 });
  H.writeRegion(`${target}/region`, 0, 0, { '0,0': H.chunk(0, 0) }); H.writeRegion(`${source}/region`, 0, 0, { '0,0': H.chunk(0, 0, { mark: 's' }) });
  const before = H.fingerprint(target);
  const opened = (await s.api('POST', 'open', { path: target })).body;
  assert.equal(opened.dims[0].regions[0][3], 1); assert.equal(opened.inUse, false); assert.equal(opened.interrupted, false);
  const tile = await s.api('GET', `tile?${new URLSearchParams({ world: target, dim: 'minecraft:overworld', x: 0, z: 0, size: 128 })}`);
  assert.equal(tile.body.readUInt32BE(0), 0x89504e47);
  const project = { format: 2, target: { path: target }, dims: { 'minecraft:overworld': { layers: [{ id: 's', name: 'Source', world: source, ox: 32, oz: 0 }] } } };
  assert.equal((await s.api('POST', 'plan', { project })).body.totals.added, 1);
  const done = await s.finish(await s.api('POST', 'apply', { project }));
  assert.equal(done.state, 'done', done.error); assert.equal(H.readChunk(target, 'region', 32, 0).Mark, 's');
  const { entries } = (await s.api('GET', `history?world=${encodeURIComponent(target)}`)).body;
  assert.equal(entries[0].note, 'Source'); assert.ok(entries[0].hasProject);
  const undone = await s.finish(await s.api('POST', 'undo', { world: target, id: entries[0].id }));
  assert.equal(undone.state, 'done'); assert.deepEqual(undone.result.project, project); assert.equal(H.fingerprint(target), before);
  // A world folder that was renamed still knows its layout, under the new name.
  const again = await s.finish(await s.api('POST', 'apply', { project: { ...project, dims: { 'minecraft:overworld': { layers: [...project.dims['minecraft:overworld'].layers, { id: 'home', name: 'Target', world: target, ox: 0, oz: 0 }] } } } }));
  const renamed = path.join(dir, 'renamed');
  fs.renameSync(target, renamed);
  const adjusted = (await s.finish(await s.api('POST', 'undo', { world: renamed, id: again.result.id }))).result.project;
  assert.equal(adjusted.target.path, renamed); assert.deepEqual(adjusted.dims['minecraft:overworld'].layers.map((l) => l.world), [source, renamed]);
  fs.renameSync(renamed, target);
  const copied = await s.finish(await s.api('POST', 'apply', { project, copyAs: 'Copy' }));
  assert.equal(copied.result.path, path.join(dir, 'Copy')); assert.equal(H.fingerprint(target), before); assert.equal(H.readChunk(copied.result.path, 'region', 32, 0).Mark, 's');
  const bad = await s.finish(await s.api('POST', 'apply', { project, copyAs: '../out' }));
  assert.equal(bad.state, 'failed'); assert.equal(fs.existsSync(path.join(dir, '..', 'out')), false);
});
