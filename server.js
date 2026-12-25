#!/usr/bin/env node
'use strict';
/**
 * MC Region Tool: start with `node server.js`, or start.bat / start.sh.
 *
 *   --port <number>   use another port than 25599
 *   --no-open         do not open the browser
 *   --help, --version
 */

const major = Number(process.versions.node.split('.')[0]);
if (major < 18) {
  console.error(`\n  MC Region Tool needs Node.js 18 or newer. This is ${process.version}.\n  Get the current version from https://nodejs.org\n`);
  process.exit(1);
}

const http = require('http');
const { version } = require('./package.json');
const { Pool } = require('./src/pool');
const { createServer } = require('./src/http');
const { createApi, openBrowser } = require('./src/api');

const DEFAULT_PORT = 25599;

function options(argv) {
  const o = { port: Number(process.env.PORT) || DEFAULT_PORT, open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') o.port = Number(argv[++i]);
    else if (a === '--no-open') o.open = false;
    else if (a === '--version' || a === '-v') { console.log(version); process.exit(0); }
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node server.js [--port <number>] [--no-open]\n\nMerge, move, trim and repair Java Edition worlds in your browser.');
      process.exit(0);
    } else { console.error(`Unknown option: ${a}\nTry --help.`); process.exit(1); }
  }
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) { console.error('The port has to be a number from 1 to 65535.'); process.exit(1); }
  return o;
}

/** Is the program on this port another copy of this tool? */
function isOurs(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', headers: { Host: `localhost:${port}` }, timeout: 1500 }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => { try { resolve(JSON.parse(text).app === 'mc-region-tool'); } catch { resolve(false); } });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function main() {
  const opt = options(process.argv.slice(2));
  const pool = new Pool();
  const quit = () => { console.log('\n  Goodbye.\n'); process.exit(0); };
  const server = createServer(createApi({ pool, version, onQuit: quit }), { version });

  const started = () => {
    const url = `http://localhost:${server.address().port}`;
    console.log(`\n  MC Region Tool ${version}\n  Running at ${url}\n\n  Keep this window open while you use the tool. Press Ctrl+C to stop it.\n`);
    if (opt.open) openBrowser(url);
  };

  let tries = 0;
  server.on('error', async (e) => {
    if (e.code !== 'EADDRINUSE') { console.error(`\n  Could not start: ${e.message}\n`); process.exit(1); }
    const port = opt.port + tries;
    if (await isOurs(port)) {
      const url = `http://localhost:${port}`;
      console.log(`\n  MC Region Tool is already running at ${url}\n`);
      if (opt.open) openBrowser(url);
      setTimeout(() => process.exit(0), 500);
      return;
    }
    if (++tries > 20) { console.error(`\n  Ports ${opt.port} to ${port} are all in use. Pick another with --port.\n`); process.exit(1); }
    server.listen(opt.port + tries, '127.0.0.1');
  });
  server.listen(opt.port, '127.0.0.1', started);
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}

if (require.main === module) main();

module.exports = { options };
