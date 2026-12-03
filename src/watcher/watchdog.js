// Off-loop watchdog (spec 6.6): a worker thread watches a shared counter that the main loop
// bumps with beat(). If it does not change for timeoutMs, the worker logs one JSON line to
// stderr (fd 2 directly, since a blocked main thread cannot relay worker output) and SIGKILLs the
// process so the supervisor restarts it. Tests pass onStall instead, which is called once.
import { Worker } from 'node:worker_threads';
import { WATCHDOG_MS } from '../constants.js';

const SOURCE = `
const { workerData, parentPort } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const { shared, timeoutMs, checkMs, report } = workerData;
const counter = new Int32Array(shared);
let last = Atomics.load(counter, 0);
let changedAt = Date.now();
const timer = setInterval(() => {
  const value = Atomics.load(counter, 0);
  if (value !== last) { last = value; changedAt = Date.now(); return; }
  if (Date.now() - changedAt < timeoutMs) return;
  clearInterval(timer);
  if (report) { parentPort.postMessage({ type: 'stall', stalledMs: Date.now() - changedAt }); return; }
  try {
    writeSync(2, JSON.stringify({ time: new Date().toISOString(), level: 'error', event: 'watchdog',
      code: 'main_loop_stalled', stalled_ms: Date.now() - changedAt }) + '\\n');
  } catch {}
  process.kill(process.pid, 'SIGKILL');
}, checkMs);
`;

export function startWatchdog({ timeoutMs = WATCHDOG_MS, onStall = null } = {}) {
  const shared = new SharedArrayBuffer(4);
  const counter = new Int32Array(shared);
  const checkMs = Math.max(10, Math.min(1000, Math.floor(timeoutMs / 4)));
  const worker = new Worker(SOURCE, { eval: true, workerData: { shared, timeoutMs, checkMs, report: Boolean(onStall) } });
  worker.unref(); // never keeps the process alive on its own
  if (onStall) worker.on('message', message => { if (message?.type === 'stall') onStall(message); });
  worker.on('error', () => { /* a dead watchdog must not crash the watcher */ });
  return {
    beat() { Atomics.add(counter, 0, 1); },
    stop() { return worker.terminate().then(() => undefined, () => undefined); },
  };
}
