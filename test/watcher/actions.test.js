import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryRequest, createSend, getRequest, parseRequest } from '../../src/store/requests.js';
import { activeFaults, raiseFault } from '../../src/store/faults.js';
import { processRequests } from '../../src/watcher/actions.js';
import { ingestMessage } from '../../src/watcher/ingest.js';
import { message } from '../helpers/fake-engine.js';
import { openDb } from '../../src/store/db.js';
import { BASE, watcherCtx } from '../helpers/watcher-ctx.js';

const req = (t, id) => parseRequest(getRequest(t.db, id));

test('send happy path: sending, then sent with the message id', async () => {
  const t = watcherCtx();
  let stateDuringSend = null;
  t.engine.sendScript.push(args => {
    stateDuringSend = getRequest(t.db, r.id).state;
    assert.equal(args.chatId, '1555000@c.us');
    assert.equal(args.text, 'hello there');
    return { status: 'sent', messageId: 'WAID1', echo: false };
  });
  const r = createSend(t.db, { chat: '1555000@c.us', text: 'hello there', now: BASE });
  await processRequests(t.ctx, t.engine);
  assert.equal(stateDuringSend, 'sending', 'durable before the browser action');
  const row = req(t, r.id);
  assert.equal(row.state, 'sent');
  assert.equal(row.result.message_id, 'WAID1');
});

test('a send whose echo arrives first still ends sent with the id', async () => {
  const t = watcherCtx();
  t.ctx.dispatcher = t.dispatcher;
  t.engine.onMessage(m => ingestMessage(t.ctx, m, {}));
  const r = createSend(t.db, { chat: '1555000@c.us', text: 'hi', now: BASE });
  await processRequests(t.ctx, t.engine);
  const row = req(t, r.id);
  assert.equal(row.state, 'sent');
  assert.equal(row.result.message_id, 'SENT1');
});

test('a failed send is recorded with its code and nothing is retried', async () => {
  const t = watcherCtx();
  t.engine.sendScript.push({ status: 'failed', code: 'chat_mismatch' });
  const r = createSend(t.db, { chat: '1555000@c.us', text: 'x', now: BASE });
  await processRequests(t.ctx, t.engine);
  const row = req(t, r.id);
  assert.equal(row.state, 'failed');
  assert.equal(row.error.code, 'chat_mismatch');
  assert.equal(row.error.retryable, false);
  await processRequests(t.ctx, t.engine);
  assert.equal(t.engine.sends.length, 1);
});

test('a send timeout becomes unknown with send_unknown, is never retried, and an echo resolves it', async () => {
  const t = watcherCtx();
  t.engine.sendScript.push('timeout');
  const r = createSend(t.db, { chat: '1555000@c.us', text: 'maybe sent', now: BASE });
  await processRequests(t.ctx, t.engine);
  assert.equal(req(t, r.id).state, 'unknown');
  let faults = activeFaults(t.db);
  assert.equal(faults.length, 1);
  assert.equal(faults[0].code, 'send_unknown');
  assert.equal(faults[0].key, r.id);
  await processRequests(t.ctx, t.engine);
  await processRequests(t.ctx, t.engine);
  assert.equal(t.engine.sends.length, 1, 'never resent');
  ingestMessage(t.ctx, message({ id: 'ECHO', ts: BASE + 3000, fromMe: true, text: 'maybe sent' }), {});
  assert.equal(req(t, r.id).state, 'sent');
  assert.equal(req(t, r.id).result.message_id, 'ECHO');
  faults = activeFaults(t.db);
  assert.equal(faults.length, 0);
});

test('an unexpected throw from engine.send is treated as unknown, not failed', async () => {
  const t = watcherCtx();
  t.engine.sendScript.push(() => { throw new Error('boom'); });
  const r = createSend(t.db, { chat: '1555000@c.us', text: 'x', now: BASE });
  await processRequests(t.ctx, t.engine);
  assert.equal(req(t, r.id).state, 'unknown');
});

test('account_restricted blocks sends without touching the browser', async () => {
  const t = watcherCtx();
  raiseFault(t.db, 'account_restricted', '', null, BASE);
  const r = createSend(t.db, { chat: '1555000@c.us', text: 'x', now: BASE });
  await processRequests(t.ctx, t.engine);
  const row = req(t, r.id);
  assert.equal(row.state, 'failed');
  assert.equal(row.error.code, 'account_restricted');
  assert.equal(t.engine.sends.length, 0);
});

test('requests run one at a time, oldest first', async () => {
  const t = watcherCtx();
  let active = 0, peak = 0;
  const slow = () => { active++; peak = Math.max(peak, active); return new Promise(r => setImmediate(() => { active--; r({ status: 'sent', echo: false }); })); };
  t.engine.sendScript.push(slow, slow);
  const a = createSend(t.db, { chat: '1555000@c.us', text: 'a', now: BASE });
  t.clock.advance(5000);
  const b = createSend(t.db, { chat: '1666000@c.us', text: 'b', now: BASE + 5000 });
  await processRequests(t.ctx, t.engine);
  assert.equal(peak, 1);
  assert.deepEqual(t.engine.sends.map(s => s.text), ['a', 'b']);
  assert.equal(req(t, a.id).state, 'sent');
  assert.equal(req(t, b.id).state, 'sent');
});

test('a history request loads messages into the store and finishes done', async () => {
  const t = watcherCtx({ baseline: BASE });
  t.engine.store(message({ id: 'OLD1', ts: BASE - 3 * 86400000 }));
  t.engine.store(message({ id: 'OLD2', ts: BASE - 2 * 86400000 }));
  const r = createHistoryRequest(t.db, { chat: '1555000@c.us', limit: 20, now: BASE });
  await processRequests(t.ctx, t.engine);
  const row = req(t, r.id);
  assert.equal(row.state, 'done');
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
  assert.equal(t.fetch.calls.length, 0, 'history older than the baseline never wakes');
});

test('a history request that cannot load fails and does not block the queue', async () => {
  const t = watcherCtx();
  t.engine.loadFails.add('1555000@c.us');
  const h = createHistoryRequest(t.db, { chat: '1555000@c.us', limit: 5, now: BASE });
  const s = createSend(t.db, { chat: '1555000@c.us', text: 'x', now: BASE + 1 });
  await processRequests(t.ctx, t.engine);
  assert.equal(req(t, h.id).state, 'failed');
  assert.equal(req(t, h.id).error.code, 'engine_unavailable');
  assert.equal(req(t, s.id).state, 'sent');
});

test('history wakes a new message only inside covered_until - overlap; older or pruned ones never wake', async () => {
  const { setMeta } = await import('../../src/store/db.js');
  const DAY = 86400000;
  const t = watcherCtx({ baseline: BASE - 90 * DAY }); // an install older than the retention
  setMeta(t.db, 'covered_until', BASE - 20 * 60_000);
  t.engine.store(message({ id: 'PRUNED', ts: BASE - 40 * DAY }));   // delivered long ago, row pruned
  t.engine.store(message({ id: 'OLDER', ts: BASE - 2 * DAY }));     // before covered_until - overlap
  t.engine.store(message({ id: 'MISSED', ts: BASE - 30 * 60_000 })); // inside covered_until - overlap
  const r = createHistoryRequest(t.db, { chat: '1555000@c.us', limit: 20, now: BASE });
  await processRequests(t.ctx, t.engine);
  assert.equal(req(t, r.id).state, 'done');
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM messages').get().n, 3);
  assert.deepEqual(t.fetch.events().map(e => e.message.id), ['MISSED']);
});

test('history requests wait while ctx.ready() is false; sends still run', async () => {
  const t = watcherCtx();
  let ready = false;
  t.ctx.ready = () => ready;
  const h = createHistoryRequest(t.db, { chat: '1555000@c.us', limit: 5, now: BASE });
  const s = createSend(t.db, { chat: '1555000@c.us', text: 'x', now: BASE + 1 });
  await processRequests(t.ctx, t.engine);
  assert.equal(req(t, h.id).state, 'queued');
  assert.equal(req(t, s.id).state, 'sent');
  ready = true;
  await processRequests(t.ctx, t.engine);
  assert.equal(req(t, h.id).state, 'done');
});

test('marking a send unknown and raising send_unknown happen together or not at all', async () => {
  const real = openDb(':memory:');
  let failFaults = false;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return sql => {
          if (failFaults && /^\s*INSERT INTO faults/.test(sql)) throw new Error('database is locked');
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const t = watcherCtx({ db });
  t.engine.sendScript.push('timeout');
  const r = createSend(db, { chat: '1555000@c.us', text: 'maybe sent', now: BASE });
  failFaults = true;
  await assert.rejects(processRequests(t.ctx, t.engine));
  assert.equal(req(t, r.id).state, 'sending', 'not left unknown without its send_unknown fault');
  assert.deepEqual(activeFaults(real), []);
});
