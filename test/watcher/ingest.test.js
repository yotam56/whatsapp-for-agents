import test from 'node:test';
import assert from 'node:assert/strict';
import { getMeta } from '../../src/store/db.js';
import { createSend, getRequest } from '../../src/store/requests.js';
import { activeFaults, raiseFault } from '../../src/store/faults.js';
import { ingestMessage } from '../../src/watcher/ingest.js';
import { message } from '../helpers/fake-engine.js';
import { BASE, watcherCtx } from '../helpers/watcher-ctx.js';

test('a live incoming message is recorded and its webhook is posted at once', () => {
  const t = watcherCtx();
  const result = ingestMessage(t.ctx, message({ id: 'M1', ts: BASE }), { catchUp: false });
  assert.ok(result.event);
  assert.equal(t.fetch.calls.length, 1, 'posted before ingestMessage returned');
  assert.equal(t.fetch.events()[0].message.id, 'M1');
  assert.equal(t.fetch.events()[0].catch_up, false);
  assert.equal(Number(getMeta(t.db, 'last_message_at')), BASE);
});

test('the same message ingested twice posts once', () => {
  const t = watcherCtx();
  ingestMessage(t.ctx, message({ id: 'M1', ts: BASE }), { catchUp: false });
  const again = ingestMessage(t.ctx, message({ id: 'M1', ts: BASE }), { catchUp: true });
  assert.equal(again.event, null);
  assert.equal(t.fetch.calls.length, 1);
});

test('own and group messages are recorded without a webhook', () => {
  const t = watcherCtx();
  ingestMessage(t.ctx, message({ id: 'O1', ts: BASE, fromMe: true }), {});
  ingestMessage(t.ctx, message({ id: 'G1', ts: BASE, chat: '120363000@g.us' }), {});
  assert.equal(t.fetch.calls.length, 0);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
});

test('a direct message carrying both lid and phone teaches the alias', () => {
  const t = watcherCtx();
  ingestMessage(t.ctx, message({ id: 'L1', ts: BASE, chat: '777@lid', from: { id: '777@lid', phone: null, name: 'C', lid: '777@lid' } }), {});
  ingestMessage(t.ctx, message({ id: 'P1', ts: BASE + 1, chat: '1555000@c.us', from: { id: '1555000@c.us', phone: '1555000', name: 'C', lid: '777@lid' } }), {});
  const chats = t.db.prepare('SELECT DISTINCT chat FROM messages').all().map(r => r.chat);
  assert.deepEqual(chats, ['1555000@c.us']);
});

test('an own text message resolves a matching unknown send and clears send_unknown', () => {
  const t = watcherCtx();
  const req = createSend(t.db, { chat: '1555000@c.us', text: 'on my way', now: BASE });
  t.db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(req.id);
  raiseFault(t.db, 'send_unknown', req.id, { request_id: req.id }, BASE);
  ingestMessage(t.ctx, message({ id: 'E1', ts: BASE + 5000, fromMe: true, text: 'on my way' }), { catchUp: true });
  const row = getRequest(t.db, req.id);
  assert.equal(row.state, 'sent');
  assert.equal(JSON.parse(row.result).message_id, 'E1');
  assert.equal(activeFaults(t.db).length, 0);
});

test('an echo on the LID chat matches a send queued for its phone chat', () => {
  const t = watcherCtx();
  t.db.prepare("INSERT INTO aliases (lid, pn, source) VALUES ('777@lid', '1555000@c.us', 'test')").run();
  const req = createSend(t.db, { chat: '1555000@c.us', text: 'hi', now: BASE });
  t.db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(req.id);
  ingestMessage(t.ctx, message({ id: 'E2', ts: BASE + 1000, fromMe: true, text: 'hi', chat: '777@lid' }), {});
  assert.equal(getRequest(t.db, req.id).state, 'sent');
});

test('an echo that two sends could own resolves neither, and send_unknown stays open', () => {
  const t = watcherCtx();
  t.db.prepare("INSERT INTO aliases (lid, pn, source) VALUES ('777@lid', '1555000@c.us', 'test')").run();
  const a = createSend(t.db, { chat: '777@lid', text: 'ok', now: BASE });
  t.db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(a.id);
  raiseFault(t.db, 'send_unknown', a.id, { request_id: a.id }, BASE);
  const b = createSend(t.db, { chat: '1555000@c.us', text: 'ok', now: BASE + 30_000 });
  t.db.prepare("UPDATE requests SET state = 'sending' WHERE id = ?").run(b.id);
  ingestMessage(t.ctx, message({ id: 'E3', ts: BASE + 31_000, fromMe: true, text: 'ok' }), {});
  assert.equal(getRequest(t.db, a.id).state, 'unknown');
  assert.equal(getRequest(t.db, b.id).state, 'sending');
  assert.deepEqual(activeFaults(t.db).map(f => f.key), [a.id]);
});

test('re-ingesting an already recorded own message never resolves a later send with the same text', async () => {
  const { runReconcile } = await import('../../src/watcher/reconcile.js');
  const { processRequests } = await import('../../src/watcher/actions.js');
  const t = watcherCtx();
  t.engine.onMessage(m => ingestMessage(t.ctx, m, {}));
  const first = createSend(t.db, { chat: '1555000@c.us', text: 'Got it', now: BASE });
  await processRequests(t.ctx, t.engine); // sent, its echo X recorded
  assert.equal(getRequest(t.db, first.id).state, 'sent');
  t.clock.advance(60_000);
  const second = createSend(t.db, { chat: '1555000@c.us', text: 'Got it', now: t.clock.now() });
  // A reconcile pass runs while the second send is in flight, then the send times out.
  t.engine.sendScript.push(async () => { await runReconcile(t.ctx, t.engine); return 'timeout'; });
  await processRequests(t.ctx, t.engine);
  assert.equal(getRequest(t.db, second.id).state, 'unknown');
  assert.equal(activeFaults(t.db).find(f => f.code === 'send_unknown')?.key, second.id);
});

test('after a restart, catch-up re-reading an earlier send echo leaves the unknown send unresolved', async () => {
  const { runCatchUp } = await import('../../src/watcher/reconcile.js');
  const { setMeta } = await import('../../src/store/db.js');
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 10 * 60_000);
  const first = createSend(t.db, { chat: '1555000@c.us', text: 'Got it', now: BASE - 60_000 });
  t.db.prepare("UPDATE requests SET state = 'sending' WHERE id = ?").run(first.id);
  ingestMessage(t.ctx, t.engine.store(message({ id: 'X', ts: BASE - 59_000, fromMe: true, text: 'Got it' })), {});
  assert.equal(getRequest(t.db, first.id).state, 'sent');
  const second = createSend(t.db, { chat: '1555000@c.us', text: 'Got it', now: BASE });
  t.db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(second.id);
  raiseFault(t.db, 'send_unknown', second.id, null, BASE);
  await runCatchUp(t.ctx, t.engine);
  assert.equal(getRequest(t.db, second.id).state, 'unknown');
  assert.equal(activeFaults(t.db).length, 1);
});

test('a first-seen own message whose id another send already holds does not resolve a different send', () => {
  const t = watcherCtx();
  const first = createSend(t.db, { chat: '1555000@c.us', text: 'Got it', now: BASE });
  t.db.prepare(`UPDATE requests SET state = 'sent', result = '{"message_id":"X"}' WHERE id = ?`).run(first.id);
  const second = createSend(t.db, { chat: '1555000@c.us', text: 'Got it', now: BASE + 30_000 });
  t.db.prepare("UPDATE requests SET state = 'unknown' WHERE id = ?").run(second.id);
  ingestMessage(t.ctx, message({ id: 'X', ts: BASE + 1000, fromMe: true, text: 'Got it' }), {});
  assert.equal(getRequest(t.db, second.id).state, 'unknown');
});
