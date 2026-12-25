'use strict';
const { parentPort } = require('worker_threads');

const tasks = {
  compose: (job) => require('./compose').composeRegion(job),
  inspect: (job) => require('./compose').inspectRegion(job),
  preview: (job) => require('./preview').renderRegion(job),
  demo: (job) => require('./demo').buildRegion(job),
};

parentPort.on('message', ({ type, data }) => {
  try {
    parentPort.postMessage({ result: tasks[type](data) });
  } catch (e) {
    parentPort.postMessage({ error: { message: e.message, name: e.name, code: e.code } });
  }
});
