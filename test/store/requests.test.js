import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../src/store/db.js';
import { createSend, createHistoryRequest, claimNextRequest, checkBurst, finishRequest, getRequest,
  markStaleSendingUnknown, correlateEcho, parseRequest } from '../../src/store/requests.js';

const T = 1_000_000;
const send = (db, over = {}) => createSend(db, { chat: '1@c.us', text: 'hello', now: T, ...over });

test('createSend is idempotent on the key', () => {
  const db = openDb(':memory:');
  const a = send(db, { idempotencyKey: 'k1' });
  const b = send(db, { idempotencyKey: 'k1', text: 'other', now: T + 5 });
  assert.equal(a.id, b.id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 1);
  assert.notEqual(send(db).id, a.id);
  assert.deepEqual(parseRequest(a).payload, { text: 'hello', quote: null });
});

test('claimNextRequest returns oldest queued and moves sends to sending', () => {
  const db = openDb(':memory:');
  const a = send(db, { now: T });
  const h = createHistoryRequest(db, { chat: '1@c.us', limit: 5, now: T + 1 });
  const c1 = claimNextRequest(db, T + 10);
  assert.equal(c1.id, a.id);
  assert.equal(c1.state, 'sending');
  const c2 = claimNextRequest(db, T + 20);
  assert.equal(c2.id, h.id);
  assert.equal(c2.kind, 'history');
  finishRequest(db, h.id, 'done', { result: { n: 1 } }, T + 30);
  assert.equal(claimNextRequest(db, T + 40), null);
  assert.deepEqual(parseRequest(getRequest(db, h.id)).result, { n: 1 });
});

test('checkBurst blocks the same chat within 1 s', () => {
  const db = openDb(':memory:');
  send(db);
  claimNextRequest(db, T);
  assert.deepEqual(checkBurst(db, '1@c.us', T + 400), { ok: false, retryAfterMs: 600 });
  assert.deepEqual(checkBurst(db, '1@c.us', T + 1000), { ok: true });
  assert.deepEqual(checkBurst(db, '2@c.us', T + 400), { ok: true });
});

test('a rate-limited send fails with rate_limited and the next is tried', () => {
  const db = openDb(':memory:');
  const a = send(db, { now: T });
  const b = send(db, { now: T + 1 });
  claimNextRequest(db, T + 2);
  assert.equal(claimNextRequest(db, T + 3), null);
  const failed = parseRequest(getRequest(db, b.id));
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error.code, 'rate_limited');
  assert.ok(failed.result.retry_after_ms > 0);
  assert.equal(getRequest(db, a.id).state, 'sending');
});

test('the 21st send within a minute is blocked', () => {
  const db = openDb(':memory:');
  for (let i = 0; i < 20; i++) {
    const r = createSend(db, { chat: `${i}@c.us`, text: 'x', now: T + i * 100 });
    assert.equal(claimNextRequest(db, T + i * 100).id, r.id);
  }
  const check = checkBurst(db, '99@c.us', T + 2500);
  assert.equal(check.ok, false);
  assert.equal(check.retryAfterMs, 60_000 - 2500);
  assert.equal(checkBurst(db, '99@c.us', T + 60_001).ok, true);
});

test('markStaleSendingUnknown flips sending to unknown', () => {
  const db = openDb(':memory:');
  const a = send(db);
  claimNextRequest(db, T);
  const queued = send(db, { chat: '2@c.us' });
  assert.deepEqual(markStaleSendingUnknown(db, T + 100), [a.id]);
  assert.equal(getRequest(db, a.id).state, 'unknown');
  assert.equal(getRequest(db, queued.id).state, 'queued');
});

test('correlateEcho links within 2 min and ignores 3 min', () => {
  const db = openDb(':memory:');
  const a = send(db, { text: 'Hi there', now: T });
  claimNextRequest(db, T);
  assert.equal(correlateEcho(db, { chat: '1@c.us', text: 'Hi there', messageId: 'W1', ts: T + 3 * 60_000 }), null);
  assert.equal(correlateEcho(db, { chat: '2@c.us', text: 'Hi there', messageId: 'W1', ts: T + 1000 }), null);
  assert.equal(correlateEcho(db, { chat: '1@c.us', text: 'other', messageId: 'W1', ts: T + 1000 }), null);
  assert.equal(correlateEcho(db, { chat: '1@c.us', text: ' Hi there\r\n', messageId: 'W1', ts: T + 90_000 }), a.id);
  const row = parseRequest(getRequest(db, a.id));
  assert.equal(row.state, 'sent');
  assert.equal(row.result.message_id, 'W1');
  assert.equal(correlateEcho(db, { chat: '1@c.us', text: 'Hi there', messageId: 'W2', ts: T + 91_000 }), null);
});

test('correlateEcho never links a message id that already belongs to another send', () => {
  const db = openDb(':memory:');
  const first = send(db, { text: 'Got it' });
  finishRequest(db, first.id, 'sent', { result: { message_id: 'W1' } }, T + 500);
  const second = send(db, { text: 'Got it', now: T + 60_000 });
  db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(second.id);
  assert.equal(correlateEcho(db, { chat: '1@c.us', text: 'Got it', messageId: 'W1', ts: T + 1000 }), null);
  assert.equal(getRequest(db, second.id).state, 'unknown');
  assert.equal(correlateEcho(db, { chat: '1@c.us', text: 'Got it', messageId: 'W2', ts: T + 61_000 }), second.id);
});

test('correlateEcho links nothing when more than one send could own the echo', () => {
  const db = openDb(':memory:');
  const a = send(db, { text: 'ok', now: T });
  finishRequest(db, a.id, 'unknown', {}, T + 1000);
  const b = send(db, { text: 'ok', now: T + 30_000 });
  db.prepare("UPDATE requests SET state = 'sending' WHERE id = ?").run(b.id);
  assert.equal(correlateEcho(db, { chat: '1@c.us', text: 'ok', messageId: 'B_MSG', ts: T + 31_000 }), null);
  assert.equal(getRequest(db, a.id).state, 'unknown', 'the unknown send is not marked sent without proof');
  assert.equal(getRequest(db, a.id).result, null);
  assert.equal(getRequest(db, b.id).state, 'sending');
});

test('correlateEcho counts candidates across every chat id it is given', () => {
  const db = openDb(':memory:');
  const a = send(db, { chat: '777@lid', text: 'ok', now: T });
  db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(a.id);
  const b = send(db, { chat: '1@c.us', text: 'ok', now: T + 1000 });
  db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(b.id);
  assert.equal(correlateEcho(db, { chat: ['1@c.us', '777@lid'], text: 'ok', messageId: 'W', ts: T + 2000 }), null);
  assert.equal(correlateEcho(db, { chat: ['1@c.us'], text: 'ok', messageId: 'W', ts: T + 2000 }), b.id);
});

test('claimNextRequest can be limited to sends, leaving history queued', () => {
  const db = openDb(':memory:');
  const h = createHistoryRequest(db, { chat: '1@c.us', limit: 5, now: T });
  const s = send(db, { now: T + 1 });
  assert.equal(claimNextRequest(db, T + 2, { kinds: ['send'] }).id, s.id);
  assert.equal(claimNextRequest(db, T + 3, { kinds: ['send'] }), null);
  assert.equal(claimNextRequest(db, T + 4).id, h.id);
});
