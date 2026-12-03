import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setMeta } from '../../src/store/db.js';
import { recordMessage } from '../../src/store/messages.js';
import { activeFaults } from '../../src/store/faults.js';
import { createDispatcher } from '../../src/delivery/dispatcher.js';
import { run as status } from '../../src/commands/status.js';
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

// ---- Fix round 1 ----

test('webhook_failing does not flap while a poison event keeps failing and others succeed', async () => {
  let poison;
  const t = setup(async (u, init) => ({ status: JSON.parse(init.body).event.id === poison ? 500 : 200 }));
  poison = t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  t.clock.advance(5 * 60_000 + 1000); t.dispatcher.tick(); await t.dispatcher.idle();
  const before = activeFaults(t.db).filter(f => f.code === 'webhook_failing');
  assert.equal(before.length, 1);
  for (let i = 0; i < 3; i++) {
    t.add();
    t.dispatcher.kick(); await t.dispatcher.idle();
    t.clock.advance(1000); t.dispatcher.tick(); await t.dispatcher.idle();
    const now = activeFaults(t.db).filter(f => f.code === 'webhook_failing');
    assert.equal(now.length, 1);
    assert.equal(now[0].id, before[0].id);
  }
  const total = t.db.prepare("SELECT count(*) AS n FROM faults WHERE code = 'webhook_failing'").get().n;
  assert.equal(total, 1);
});

test('bookkeeping that throws after a 2xx leaves the event delivered and posted once', async () => {
  let posts = 0;
  const t = setup(async () => { posts++; return { status: 200 }; });
  const id = t.add();
  const dispatcher = createDispatcher({ db: t.db, config, account, clock: t.clock,
    fetch: async () => { posts++; return { status: 200 }; }, log: m => { if (m.startsWith('delivered')) throw new Error('log broke'); } });
  posts = 0;
  dispatcher.kick();
  await dispatcher.idle();
  assert.equal(t.row(id).state, 'delivered');
  t.clock.advance(10 * 60_000); dispatcher.tick(); await dispatcher.idle();
  assert.equal(posts, 1);
});

test('a throwing claimDue does not crash the process and the next tick recovers', async () => {
  const rejections = [];
  const onRejection = e => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  try {
    const t = setup(async () => ({ status: 200 }));
    const a = t.add(), b = t.add();
    const orig = t.db.prepare.bind(t.db);
    let failNext = 1;
    t.db.prepare = sql => {
      if (sql.includes("state = 'pending' AND next_attempt_at") && failNext > 0) { failNext--; throw new Error('SQLITE_BUSY'); }
      return orig(sql);
    };
    assert.doesNotThrow(() => t.dispatcher.kick());
    assert.doesNotThrow(() => t.dispatcher.tick());
    await t.dispatcher.idle();
    assert.equal(t.row(a).state, 'delivered');
    // failure inside the finally-triggered relaunch
    const c = t.add();
    failNext = 0;
    let calls = 0;
    t.db.prepare = sql => {
      if (sql.includes("state = 'pending' AND next_attempt_at") && ++calls === 2) throw new Error('SQLITE_BUSY');
      return orig(sql);
    };
    t.dispatcher.kick();
    await t.dispatcher.idle();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(rejections, []);
    t.dispatcher.tick(); await t.dispatcher.idle();
    assert.ok([a, b, c].every(id => t.row(id).state === 'delivered'));
  } finally { process.off('unhandledRejection', onRejection); }
});

// ---- Final review ----

const failingFaults = db => activeFaults(db).filter(f => f.code === 'webhook_failing');

test('a wrong key (401) parks events, raises webhook_failing after 5 min, makes status exit 1; a 2xx clears it', async () => {
  let code = 401;
  const t = setup(async () => ({ status: code }));
  const first = t.add();
  t.dispatcher.kick();
  await t.dispatcher.idle();
  assert.equal(t.row(first).state, 'parked');
  t.clock.advance(4 * 60_000); t.dispatcher.tick();
  assert.equal(failingFaults(t.db).length, 0, 'not before 5 min');
  t.add(); t.dispatcher.kick(); await t.dispatcher.idle(); // a second park
  t.clock.advance(61_000); t.dispatcher.tick();
  const [fault] = failingFaults(t.db);
  assert.ok(fault, 'webhook_failing is raised for parked deliveries');
  assert.deepEqual(JSON.parse(fault.detail), { since: BASE + 5000, last_status: 401, parked: 2 });
  setMeta(t.db, 'heartbeat_at', t.clock.now());
  const report = await status({ args: [], db: t.db, now: () => t.clock.now() });
  assert.equal(report.exitCode, 1);
  assert.ok(report.output.faults.some(f => f.code === 'webhook_failing'));
  code = 200;
  t.add(); t.dispatcher.kick(); await t.dispatcher.idle();
  assert.equal(failingFaults(t.db).length, 0, 'the next 2xx clears it');
  t.clock.advance(60_000); t.dispatcher.tick();
  assert.equal(failingFaults(t.db).length, 0, 'the older parks no longer count');
  assert.equal(t.row(first).state, 'parked', 'parked events stay parked for retry');
});

test('events imported from 0.2 as parked never raise webhook_failing', async () => {
  const t = setup(async () => ({ status: 200 }));
  const id = t.add();
  t.db.prepare(`UPDATE events SET state = 'parked', failing_since = NULL,
    last_error = 'imported from 0.2 undelivered' WHERE id = ?`).run(id);
  t.clock.advance(60 * 60_000); t.dispatcher.tick();
  assert.equal(failingFaults(t.db).length, 0);
});

test('webhook_failing raise and clear are each logged once as a JSON entry without key or text', async () => {
  let code = 503;
  const t = setup(async () => ({ status: code }));
  t.add();
  t.dispatcher.kick(); await t.dispatcher.idle();
  t.clock.advance(5 * 60_000 + 1000); t.dispatcher.tick(); await t.dispatcher.idle();
  t.clock.advance(1000); t.dispatcher.tick(); await t.dispatcher.idle();
  const entries = () => t.logs.filter(l => typeof l === 'object' && l.code === 'webhook_failing');
  assert.deepEqual(entries().map(e => [e.level, e.event, e.key]), [['warn', 'fault', '']]);
  code = 200;
  t.clock.advance(5 * 60_000); t.dispatcher.tick(); await t.dispatcher.idle();
  assert.deepEqual(entries().map(e => e.event), ['fault', 'recovered']);
  const all = JSON.stringify(t.logs);
  assert.equal(all.includes('secret-key'), false);
  assert.equal(all.includes('private text'), false);
});
