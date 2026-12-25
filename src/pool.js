'use strict';
/**
 * A small pool of worker threads. Rebuilding regions and drawing previews are
 * pure number crunching, so they run beside the server instead of blocking it.
 */

const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');

class Cancelled extends Error {
  constructor() { super('Cancelled'); this.name = 'Cancelled'; }
}

class Pool {
  /** Leaves one core for the browser and the server itself. */
  constructor(size = Math.max(1, Math.min(8, os.cpus().length - 1))) {
    this.size = size;
    this.idle = [];
    this.count = 0;
    this.queue = []; // highest priority first
    this.closed = false;
  }

  /**
   * @param {string} type task name, see worker.js
   * @param {object} data
   * @param {{priority?: number, signal?: AbortSignal}} [options]
   */
  run(type, data, { priority = 0, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed || (signal && signal.aborted)) { reject(new Cancelled()); return; }
      const task = { type, data, priority, resolve, reject, signal };
      if (signal) {
        task.abort = () => { // only tasks that have not started can be dropped
          const i = this.queue.indexOf(task);
          if (i >= 0) { this.queue.splice(i, 1); reject(new Cancelled()); }
        };
        signal.addEventListener('abort', task.abort, { once: true });
      }
      let i = this.queue.length;
      while (i > 0 && this.queue[i - 1].priority < priority) i--;
      this.queue.splice(i, 0, task);
      this.next();
    });
  }

  next() {
    while (this.queue.length) {
      const worker = this.idle.pop() || (this.count < this.size ? this.spawn() : null);
      if (!worker) return;
      const task = this.queue.shift();
      if (task.signal) task.signal.removeEventListener('abort', task.abort);
      worker.task = task;
      worker.ref();
      worker.postMessage({ type: task.type, data: task.data });
    }
  }

  spawn() {
    const worker = new Worker(path.join(__dirname, 'worker.js'));
    this.count++;
    worker.on('message', ({ error, result }) => {
      const { task } = worker;
      worker.task = null;
      worker.unref(); // an idle pool must not keep the process alive
      this.idle.push(worker);
      if (error) task.reject(Object.assign(new Error(error.message), { name: error.name, code: error.code }));
      else task.resolve(result);
      this.next();
    });
    const gone = (e) => {
      if (worker.dead) return;
      worker.dead = true;
      this.count--;
      this.idle = this.idle.filter((w) => w !== worker);
      if (worker.task) worker.task.reject(e instanceof Error ? e : new Error('A worker stopped unexpectedly.'));
      this.next();
    };
    worker.on('error', gone);
    worker.on('exit', gone);
    return worker;
  }

  async close() {
    this.closed = true;
    for (const task of this.queue.splice(0)) task.reject(new Cancelled());
    await Promise.all(this.idle.map((w) => w.terminate()));
  }
}

module.exports = { Pool, Cancelled };
