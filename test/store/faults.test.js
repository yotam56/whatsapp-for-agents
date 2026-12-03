import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../src/store/db.js';
import { raiseFault, clearFault, resolveFault, activeFaults, markPosted, markRecoveredPosted, faultsToPost }
  from '../../src/store/faults.js';

const T = 10_000_000;

test('raiseFault twice keeps one active row', () => {
  const db = openDb(':memory:');
  const a = raiseFault(db, 'socket_disconnected', '', null, T);
  const b = raiseFault(db, 'socket_disconnected', '', null, T + 5);
  assert.equal(a.isNew, true);
  assert.equal(b.isNew, false);
  assert.equal(a.id, b.id);
  assert.equal(activeFaults(db).length, 1);
  raiseFault(db, 'coverage_gap', 'chat1', { from: 1 }, T);
  raiseFault(db, 'coverage_gap', 'chat2', { from: 1 }, T);
  assert.equal(activeFaults(db).length, 3);
});

test('a cleared fault can be raised again as a new row', () => {
  const db = openDb(':memory:');
  const a = raiseFault(db, 'webhook_failing', '', null, T);
  clearFault(db, 'webhook_failing', '', T + 1);
  assert.equal(activeFaults(db).length, 0);
  const b = raiseFault(db, 'webhook_failing', '', null, T + 2);
  assert.equal(b.isNew, true);
  assert.notEqual(a.id, b.id);
});

test('conditions post after 60 s and repeat every 30 min', () => {
  const db = openDb(':memory:');
  const { id } = raiseFault(db, 'socket_disconnected', '', null, T);
  assert.equal(faultsToPost(db, T + 59_999).faults.length, 0);
  assert.equal(faultsToPost(db, T + 60_000).faults.length, 1);
  markPosted(db, id, T + 60_000);
  assert.equal(faultsToPost(db, T + 60_000 + 1_799_999).faults.length, 0);
  assert.equal(faultsToPost(db, T + 60_000 + 1_800_000).faults.length, 1);
});

test('attention items post once, immediately', () => {
  const db = openDb(':memory:');
  const { id } = raiseFault(db, 'send_unknown', 'req1', null, T);
  assert.equal(faultsToPost(db, T).faults.length, 1);
  markPosted(db, id, T);
  assert.equal(faultsToPost(db, T + 10 * 3_600_000).faults.length, 0);
});

test('recovered is reported once, only after a post', () => {
  const db = openDb(':memory:');
  const quiet = raiseFault(db, 'socket_disconnected', '', null, T);
  clearFault(db, 'socket_disconnected', '', T + 10);
  assert.equal(faultsToPost(db, T + 20).recovered.length, 0);
  const { id } = raiseFault(db, 'chrome_unreachable', '', null, T);
  markPosted(db, id, T + 60_000);
  clearFault(db, 'chrome_unreachable', '', T + 70_000);
  const due = faultsToPost(db, T + 80_000);
  assert.deepEqual(due.recovered.map(r => r.id), [id]);
  markRecoveredPosted(db, id, T + 80_000);
  assert.equal(faultsToPost(db, T + 90_000).recovered.length, 0);
  assert.ok(quiet.id);
});

test('resolveFault refuses condition codes and clears attention items', () => {
  const db = openDb(':memory:');
  const cond = raiseFault(db, 'socket_disconnected', '', null, T);
  const gap = raiseFault(db, 'coverage_gap', 'c', { range: 1 }, T);
  assert.equal(resolveFault(db, cond.id, T + 1), false);
  assert.equal(activeFaults(db).length, 2);
  assert.equal(resolveFault(db, gap.id, T + 2), true);
  assert.equal(resolveFault(db, gap.id, T + 3), false);
  assert.equal(resolveFault(db, 'nope', T + 3), false);
  const row = db.prepare('SELECT * FROM faults WHERE id = ?').get(gap.id);
  assert.equal(row.resolved_at, T + 2);
  assert.equal(row.cleared_at, T + 2);
  assert.equal(activeFaults(db).length, 1);
});
