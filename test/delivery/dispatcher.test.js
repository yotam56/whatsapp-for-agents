import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setMeta } from '../../src/store/db.js';
import { recordMessage } from '../../src/store/messages.js';
import { activeFaults } from '../../src/store/faults.js';
import { createDispatcher } from '../../src/delivery/dispatcher.js';
import { fakeClock } from '../helpers/clock.js';

const BASE = Date.parse('2026-12-03T10:00:00.000Z');
const config = { webhookUrl: 'https://example.test/hook', webhookKey: 'secret-key', version: '0.3.0' };
const account = () => ({ id: '1999@c.us', phone: '1999' });

function setup(fetch, { chats = ['1555@c.us'] } = {}) {
  const db = openDb(':memory:');
  setMeta(db, 'baseline_at', BASE);
  const clock = fakeClock(BASE + 5000);
  const logs = [];
  const dispatcher = createDispatcher({ db, config, account, clock, fetch, log: m => logs.push(m), random: () => 0.5 });
  let n = 0;
  const add = (chat = chats[0]) => {
    const i = n++;
    return recordMessage(db, {
      id: `M${i}`, chat: { id: chat, type: 'direct', name: 'C' }, from: { id: chat }, from_me: false,
      timestamp: new Date(BASE + 1000).toISOString(), type: 'text', text: { body: `private text ${i}` }, raw_type: 'chat',
    }, { now: BASE + 1000 + i, wake: true }).event.id;
  };
  const row = id => db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  return { db, clock, dispatcher, add, row, logs };
}

test('kick posts immediately: fetch is called before kick returns', async () => {
  const calls = [];
  const t = setup(async (url, init) => { calls.push({ url, init }); return { status: 200 }; });
  const id = t.add();
  t.dispatcher.kick();
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(body).sort(), ['account', 'engine', 'event', 'object', 'type']);
  assert.equal(body.object, 'whatsapp_web');
  assert.equal(body.type, 'message');
  assert.deepEqual(body.account, account());
  assert.equal(body.event.id, id);
  assert.equal(calls[0].init.headers['X-Event-Id'], id);
  assert.equal(calls[0].init.headers['X-Delivery-Attempt'], '1');
  await t.dispatcher.idle();
  assert.equal(t.row(id).state, 'delivered');
  assert.equal(t.row(id).first_dispatch_at, BASE + 5000);
});

test('at most 4 posts are in flight, and the backlog drains as slots free', async () => {
  let active = 0, peak = 0, started = 0;
  const releases = [];
  const t = setup(() => {
    started++; active++; peak = Math.max(peak, active);
    return new Promise(resolve => releases.push(() => { active--; resolve({ status: 200 }); }));
  });
  const ids = Array.from({ length: 7 }, () => t.add());
  t.dispatcher.kick();
  t.dispatcher.tick();
  t.dispatcher.kick();
  assert.equal(started, 4);
  while (releases.length) { releases.shift()(); await new Promise(r => setImmediate(r)); }
  await t.dispatcher.idle();
  assert.equal(started, 7);
  assert.equal(peak, 4);
  assert.ok(ids.every(id => t.row(id).state === 'delivered'));
});

test('an event is never posted twice concurrently', async () => {
  let started = 0;
  const t = setup(() => { started++; return new Promise(() => {}); });
  t.add();
  t.dispatcher.kick(); t.dispatcher.kick(); t.dispatcher.tick();
  assert.equal(started, 1);
});

test('a parked event never blocks a later event in the same chat', async () => {
  const t = setup(async (url, init) => ({ status: JSON.parse(init.body).event.id === first ? 400 : 200 }));
  const first = t.add();
  const second = t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  assert.equal(t.row(first).state, 'parked');
  assert.equal(t.row(second).state, 'delivered');
});

test('a 302 parks the event', async () => {
  const t = setup(async () => ({ status: 302 }));
  const id = t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  assert.equal(t.row(id).state, 'parked');
  assert.equal(t.row(id).last_error, 'HTTP 302');
});

test('a retryable failure is rescheduled with backoff and retried by tick', async () => {
  let status = 503, posts = 0;
  const attempts = [];
  const t = setup(async (u, init) => { posts++; attempts.push(init.headers['X-Delivery-Attempt']); return { status }; });
  const id = t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  assert.equal(t.row(id).state, 'pending');
  assert.equal(t.row(id).attempts, 1);
  assert.equal(t.row(id).next_attempt_at, t.clock.now() + 2000);
  t.clock.advance(1000); t.dispatcher.tick(); await t.dispatcher.idle();
  assert.equal(posts, 1);
  status = 200;
  t.clock.advance(1000); t.dispatcher.tick(); await t.dispatcher.idle();
  assert.equal(posts, 2);
  assert.deepEqual(attempts, ['1', '2']);
  assert.equal(t.row(id).state, 'delivered');
});

test('webhook_failing is raised after 5 min of failures and cleared on success', async () => {
  let status = 503;
  const t = setup(async () => ({ status }));
  t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  t.clock.advance(4 * 60_000); t.dispatcher.tick(); await t.dispatcher.idle();
  assert.equal(activeFaults(t.db).some(f => f.code === 'webhook_failing'), false);
  t.clock.advance(61_000); t.dispatcher.tick(); await t.dispatcher.idle();
  assert.equal(activeFaults(t.db).some(f => f.code === 'webhook_failing'), true);
  status = 200;
  t.clock.advance(5 * 60_000); t.dispatcher.tick(); await t.dispatcher.idle();
  assert.equal(activeFaults(t.db).some(f => f.code === 'webhook_failing'), false);
});

test('the log never contains the key or message text', async () => {
  const t = setup(async () => ({ status: 503 }));
  t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  const all = t.logs.join('\n');
  assert.ok(t.logs.length > 0);
  assert.equal(all.includes('secret-key'), false);
  assert.equal(all.includes('private text'), false);
});

test('a fetch that throws is retryable and does not break the dispatcher', async () => {
  const t = setup(async () => { throw new Error('ECONNRESET'); });
  const id = t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  assert.equal(t.row(id).state, 'pending');
  assert.equal(t.row(id).last_error, 'ECONNRESET');
});
