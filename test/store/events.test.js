import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setMeta } from '../../src/store/db.js';
import { recordMessage } from '../../src/store/messages.js';
import { buildEvent, claimDue, markDelivered, markFailed, markDispatched, retryEvents, undelivered,
  recentEvents, outboxCounts, latencyStats, oldestFailingSince } from '../../src/store/events.js';

const BASE = Date.parse('2026-12-03T10:00:00.000Z');

function seed(n, db = openDb(':memory:')) {
  setMeta(db, 'baseline_at', BASE);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const r = recordMessage(db, {
      id: `M${i}`, chat: { id: '1555@c.us', type: 'direct', name: 'C' }, from: { id: '1555@c.us' },
      from_me: false, timestamp: new Date(BASE + 1000).toISOString(), type: 'text',
      text: { body: `t${i}` }, raw_type: 'chat',
    }, { now: BASE + 1000 + i, wake: true });
    ids.push(r.event.id);
  }
  return { db, ids };
}

test('buildEvent joins the message', () => {
  const { db, ids } = seed(1);
  const row = claimDue(db, BASE + 5000, 10)[0];
  assert.equal(buildEvent(db, row).id, ids[0]);
  assert.equal(buildEvent(db, row).message.text.body, 't0');
});

test('claimDue skips future attempts and excluded ids, oldest first', () => {
  const { db, ids } = seed(3);
  const now = BASE + 5000;
  assert.deepEqual(claimDue(db, now, 10).map(r => r.id), ids);
  assert.deepEqual(claimDue(db, now, 10, new Set([ids[0]])).map(r => r.id), [ids[1], ids[2]]);
  assert.equal(claimDue(db, now, 1).length, 1);
  markFailed(db, ids[0], now, { retryable: true, error: 'x', nextAttemptAt: now + 2000 });
  assert.deepEqual(claimDue(db, now, 10).map(r => r.id), [ids[1], ids[2]]);
  assert.equal(claimDue(db, now + 2000, 10).length, 3);
});

test('markFailed retryable stays pending, non-retryable parks', () => {
  const { db, ids } = seed(2);
  markFailed(db, ids[0], BASE + 2000, { retryable: true, error: 'e', nextAttemptAt: BASE + 4000 });
  markFailed(db, ids[1], BASE + 2000, { retryable: false, error: 'bad' });
  const [a, b] = ids.map(id => db.prepare('SELECT * FROM events WHERE id = ?').get(id));
  assert.equal(a.state, 'pending');
  assert.equal(a.attempts, 1);
  assert.equal(a.failing_since, BASE + 2000);
  assert.equal(b.state, 'parked');
  assert.equal(b.attempts, 1);
  markFailed(db, ids[0], BASE + 9000, { retryable: true, error: 'e', nextAttemptAt: BASE + 12000 });
  assert.equal(db.prepare('SELECT failing_since FROM events WHERE id = ?').get(ids[0]).failing_since, BASE + 2000);
  assert.equal(oldestFailingSince(db), BASE + 2000);
});

test('retryEvents re-queues parked events', () => {
  const { db, ids } = seed(3);
  markFailed(db, ids[0], BASE, { retryable: false, error: 'a' });
  markFailed(db, ids[1], BASE, { retryable: false, error: 'b' });
  assert.equal(retryEvents(db, { id: ids[0] }, BASE + 2010), 1);
  assert.equal(retryEvents(db, { id: ids[2] }, BASE + 2010), 0);
  assert.equal(retryEvents(db, { parked: true }, BASE + 2020), 1);
  assert.equal(claimDue(db, BASE + 2020, 10).length, 3);
});

test('delivered events leave the undelivered list; counts and recent', () => {
  const { db, ids } = seed(3);
  markDelivered(db, ids[0], BASE + 3000);
  markFailed(db, ids[1], BASE + 3000, { retryable: true, error: 'e', nextAttemptAt: BASE + 9000 });
  assert.equal(undelivered(db).length, 2);
  assert.equal(recentEvents(db, 2).length, 2);
  const counts = outboxCounts(db, BASE + 11000);
  assert.deepEqual({ ...counts }, { pending: 1, retrying: 1, parked: 0, oldestPendingMs: 11000 - 1001 });
});

test('latencyStats computes percentiles over dispatch latency', () => {
  const { db, ids } = seed(20);
  ids.forEach((id, i) => {
    const row = db.prepare('SELECT observed_at FROM events WHERE id = ?').get(id);
    markDispatched(db, id, row.observed_at + (i + 1));
  });
  assert.deepEqual(latencyStats(db, BASE), { p50: 10, p95: 19, p99: 20, count: 20 });
  assert.equal(latencyStats(db, BASE + 10 ** 6).count, 0);
});
