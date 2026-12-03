import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../src/store/db.js';
import { acquireLock, refreshLock, releaseLock } from '../../src/watcher/lock.js';

const NOW = Date.parse('2026-12-03T10:00:00.000Z');

test('a second acquireLock throws watcher_already_running while the holder is alive and fresh', () => {
  const db = openDb(':memory:');
  const token = acquireLock(db, process.pid, NOW);
  assert.equal(typeof token, 'string');
  assert.throws(() => acquireLock(db, process.pid, NOW + 5000), { code: 'watcher_already_running' });
});

test('a lease older than 10 s is taken over', () => {
  const db = openDb(':memory:');
  acquireLock(db, process.pid, NOW);
  const token = acquireLock(db, process.pid, NOW + 10_000);
  assert.equal(typeof token, 'string');
});

test('a fresh lease whose process is dead is taken over', () => {
  const db = openDb(':memory:');
  acquireLock(db, 1234567, NOW, { isAlive: () => false });
  assert.doesNotThrow(() => acquireLock(db, process.pid, NOW + 1000, { isAlive: () => false }));
});

test('refreshLock keeps the lease alive and reports when it was lost', () => {
  const db = openDb(':memory:');
  const token = acquireLock(db, process.pid, NOW);
  assert.equal(refreshLock(db, token, NOW + 8000), true);
  assert.throws(() => acquireLock(db, process.pid, NOW + 16_000), { code: 'watcher_already_running' });
  const other = acquireLock(db, process.pid, NOW + 30_000);
  assert.equal(refreshLock(db, token, NOW + 30_001), false);
  assert.equal(refreshLock(db, other, NOW + 30_002), true);
});

test('releaseLock frees the lease for the next watcher, and only for its own token', () => {
  const db = openDb(':memory:');
  const token = acquireLock(db, process.pid, NOW);
  releaseLock(db, 'not-mine');
  assert.throws(() => acquireLock(db, process.pid, NOW + 1), { code: 'watcher_already_running' });
  releaseLock(db, token);
  assert.doesNotThrow(() => acquireLock(db, process.pid, NOW + 2));
});
