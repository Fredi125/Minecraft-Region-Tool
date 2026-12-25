'use strict';
/**
 * Checks on public/index.html that need no browser. They cover the kinds of bugs
 * this single-file page has had before, see CLAUDE.md.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const [, script] = /<script nonce="\{\{NONCE\}\}">([\s\S]*)<\/script>/.exec(page);
const style = /<style nonce="\{\{NONCE\}\}">([\s\S]*)<\/style>/.exec(page)[1];

test('the script parses', () => { new vm.Script(script, { filename: 'index.html' }); });

test('no function is defined twice', () => {
  const seen = new Map();
  for (const [, name] of script.matchAll(/^(?:async )?function\s+([\w$]+)/gm)) seen.set(name, (seen.get(name) || 0) + 1);
  assert.ok(seen.size > 80);
  assert.deepEqual([...seen].filter(([, n]) => n > 1), []);
});

test('text from worlds can never become markup', () => {
  // Names of downloaded worlds are untrusted. Everything goes through h(), which only makes text nodes.
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  assert.doesNotMatch(page, /\son[a-z]+="/, 'no inline handlers; the security policy would block them');
  assert.doesNotMatch(page, /\sstyle="/, 'no inline styles; the security policy would block them');
});

test('the page is complete in itself', () => {
  const outside = [...page.matchAll(/(?:src|href)="(?!#|data:)([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(outside, []);
  assert.deepEqual([...page.matchAll(/https?:\/\/[^\s'"<)]+/g)].map((m) => m[0]).filter((u) => !u.startsWith('http://www.w3.org/')), [], 'no requests to other servers');
  assert.doesNotMatch(style, /@import|url\(/);
});

test('every icon and element the script asks for exists', () => {
  const icons = new Set([...page.matchAll(/<symbol id="i-([a-z]+)"/g)].map((m) => m[1]));
  for (const [, name] of [...script.matchAll(/\bicon\('([a-z]+)'\)/g), ...script.matchAll(/\bicon: '([a-z]+)'/g), ...script.matchAll(/(?:iconButton|button|more|tool)\([^,\n]+(?:, '[^']+')?, '([a-z]+)', /g), ...page.matchAll(/href="#i-([a-z]+)"/g)]) assert.ok(icons.has(name), `icon ${name}`);
  const ids = new Set([...page.matchAll(/\sid="([\w-]+)"/g)].map((m) => m[1]));
  for (const [, id] of script.matchAll(/\$\('#([\w-]+)'\)/g)) assert.ok(ids.has(id), `#${id}`);
});

test('the calls the page makes are the ones the server answers', () => {
  const { createApi } = require('../src/api');
  const routes = new Set(Object.keys(createApi({ pool: {}, version: '' })));
  const calls = [...script.matchAll(/api\('(GET|POST)', '([\w-]+)'/g)].map((m) => `${m[1]} /api/${m[2]}`);
  assert.ok(calls.length > 15);
  for (const c of calls) assert.ok(routes.has(c), c);
});

test('the notice Mojang asks for is shown', () => {
  assert.match(page, /Not an official Minecraft product\. Not approved by or associated with Mojang or Microsoft\./);
});
