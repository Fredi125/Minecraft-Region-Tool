'use strict';
/**
 * The web server behind the interface. It only listens on this computer, but any
 * website open in the same browser could still try to talk to it, so:
 *
 *  - every API call must carry a secret that is new on each start and only appears
 *    in the page itself, which other sites cannot read;
 *  - the Host header must be ours, which stops DNS rebinding;
 *  - the page may not be framed, and may only run the script it was served with.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomBytes, timingSafeEqual } = require('crypto');
const { WorldError } = require('./worlds');
const { Cancelled } = require('./pool');

const PAGE = path.join(__dirname, '..', 'public', 'index.html');
const MAX_BODY = 64 * 1024 * 1024; // large projects carry chunk masks

const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { ...HEADERS, 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store', ...extra });
  res.end(data);
}

async function readBody(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected JSON.');
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY) throw new HttpError(413, 'That is too large.');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new HttpError(400, 'Malformed request.'); }
}

/**
 * @param {object} routes "GET /api/name" -> async (query|body, {res, signal}) => JSON value, or a
 *        { type, data, headers } object for other content
 * @param {{version:string}} info
 */
function createServer(routes, info) {
  const token = randomBytes(24).toString('hex');
  const secret = Buffer.from(token);
  const allowed = (given) => { const g = Buffer.from(String(given || '')); return g.length === secret.length && timingSafeEqual(g, secret); };

  const server = http.createServer(async (req, res) => {
    try {
      const { port } = server.address();
      const host = req.headers.host || '';
      if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) throw new HttpError(403, 'Wrong host.');
      const url = new URL(req.url, `http://${host}`);

      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Not allowed.');
        if (url.pathname !== '/') throw new HttpError(404, 'Not found.');
        const nonce = randomBytes(16).toString('base64');
        const page = fs.readFileSync(PAGE, 'utf8').replaceAll('{{NONCE}}', nonce).replace('{{TOKEN}}', token).replaceAll('{{VERSION}}', info.version);
        send(res, 200, page, 'text/html; charset=utf-8', {
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        });
        return;
      }

      if (url.pathname === '/api/ping') { send(res, 200, { app: 'mc-region-tool', version: info.version }); return; }
      if (!allowed(req.headers['x-token'])) throw new HttpError(401, 'The tool was restarted. Reload this page.');
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) throw new HttpError(404, 'Not found.');

      const gone = new AbortController();
      res.on('close', () => { if (!res.writableEnded) gone.abort(); });
      const input = req.method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams);
      const out = await route(input, { signal: gone.signal });
      if (gone.signal.aborted) return;
      if (out && out.type && out.data) send(res, 200, out.data, out.type, out.headers); else send(res, 200, out === undefined ? {} : out);
    } catch (e) {
      if (e instanceof Cancelled || res.destroyed) { res.destroy(); return; }
      const known = e instanceof WorldError || e instanceof HttpError;
      if (!known) console.error(e);
      if (!res.headersSent) send(res, e.status || (known ? 400 : 500), { error: known ? e.message : `Something went wrong: ${e.message}` });
      else res.destroy();
    }
  });
  server.token = token;
  return server;
}

module.exports = { createServer, HttpError };
