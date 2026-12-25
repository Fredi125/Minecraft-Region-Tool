'use strict';
/**
 * Applies a project, or undoes a change, but dies without warning at the n-th step.
 * Used by apply.test.js: node crash-child.js '{"project":{...}}' 3
 */
const fs = require('fs');
const { Pool } = require('../src/pool');
const { openWorld } = require('../src/worlds');
const { buildPlan } = require('../src/plan');
const { applyPlan, undo } = require('../src/apply');

const [{ project, world, id, drives }, dieAt] = [JSON.parse(process.argv[2]), Number(process.argv[3])];
let n = 0;
/** Counts calls of a file system function and dies before the chosen one. */
function count(name, before = () => {}) {
  const real = fs.promises[name];
  fs.promises[name] = async (...args) => {
    if (n++ === dieAt) {
      if (name === 'copyFile') fs.writeFileSync(args[1], fs.readFileSync(args[0]).subarray(0, 5000)); // halfway through
      process.kill(process.pid, 'SIGKILL');
    }
    before(...args);
    return real.apply(fs.promises, args);
  };
}
// With "drives", the world and its region-tool folder pretend to be on different drives.
const inTool = (p) => /[\\/]region-tool[\\/]/.test(p);
count('rename', (from, to) => { if (drives && inTool(from) !== inTool(to)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); });
if (drives) { count('copyFile'); count('unlink'); }

(async () => {
  if (id) await undo(await openWorld(world), id);
  else await applyPlan(await buildPlan(project, openWorld), { pool: new Pool(1), project });
  console.log(`finished after ${n} steps`);
  process.exit(0);
})();
