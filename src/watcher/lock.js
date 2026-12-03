// Single-watcher lease in meta.watcher_lock: { pid, token, at }. The holder refreshes it every
// heartbeat; a lease younger than 10 s whose process is alive blocks a second watcher.
import { randomUUID } from 'node:crypto';
import { HEARTBEAT_ALIVE_MS } from '../constants.js';
import { BridgeError } from '../errors.js';
import { getMeta, setMeta, withTx } from '../store/db.js';

const KEY = 'watcher_lock';

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM'; // exists, owned by someone else
  }
}

function readLease(db) {
  const value = getMeta(db, KEY);
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

export function acquireLock(db, pid, now, { isAlive = processAlive } = {}) {
  return withTx(db, () => {
    const lease = readLease(db);
    if (lease && now - lease.at < HEARTBEAT_ALIVE_MS && isAlive(lease.pid)) {
      throw new BridgeError('watcher_already_running', `Another watcher (pid ${lease.pid}) is running.`,
        { retryable: false, detail: { pid: lease.pid } });
    }
    const token = randomUUID();
    setMeta(db, KEY, JSON.stringify({ pid, token, at: now }));
    return token;
  });
}

// True while the lease is ours (a missing lease is re-taken); false once another watcher holds it.
export function refreshLock(db, token, now) {
  return withTx(db, () => {
    const lease = readLease(db);
    if (lease && lease.token !== token) return false;
    setMeta(db, KEY, JSON.stringify({ pid: lease?.pid ?? process.pid, token, at: now }));
    return true;
  });
}

export function releaseLock(db, token) {
  withTx(db, () => {
    if (readLease(db)?.token === token) db.prepare('DELETE FROM meta WHERE key = ?').run(KEY);
  });
}
