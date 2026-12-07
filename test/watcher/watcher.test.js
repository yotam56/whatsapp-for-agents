import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, getMeta, setMeta } from '../../src/store/db.js';
import { createSend, getRequest } from '../../src/store/requests.js';
import { activeFaults, raiseFault } from '../../src/store/faults.js';
import { runWatcher } from '../../src/watcher/watcher.js';
import { fakeClock, fakeScheduler, settle } from '../helpers/clock.js';
import { FakeEngine, message } from '../helpers/fake-engine.js';
import { BASE, CONFIG, recordingFetch } from '../helpers/watcher-ctx.js';

const MIN = 60 * 1000;

function start({ db = openDb(':memory:'), clock = fakeClock(BASE), engine, fetch = recordingFetch(), logs = [] } = {}) {
  engine ??= new FakeEngine({ clock });
  const scheduler = fakeScheduler(clock);
  const controller = new AbortController();
  const done = runWatcher({
    config: CONFIG, engine, db, clock, fetch, scheduler, signal: controller.signal,
    log: entry => logs.push(entry), watchdog: false,
  });
  const stop = async (reason = 'SIGTERM') => { controller.abort(reason); await scheduler.advance(0); return done; };
  return { db, clock, engine, fetch, logs, scheduler, controller, done, stop };
}

test('fresh install: attach, baseline, then a live message is posted with no clock advance', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  engine.store(message({ id: 'OLD', ts: BASE - 5 * MIN }));
  const w = start({ clock, engine });
  await settle();
  assert.equal(engine.calls.attach, 1);
  assert.ok(getMeta(w.db, 'baseline_at'), 'baseline set at first attach');
  assert.equal(w.fetch.calls.length, 0, 'history never wakes');
  engine.emit(message({ id: 'LIVE', ts: clock.now() }));
  assert.equal(w.fetch.calls.length, 1, 'posted synchronously');
  assert.equal(w.fetch.events()[0].message.id, 'LIVE');
  assert.equal(await w.stop(), 143);
});

test('heartbeat, health snapshot and lock are kept in meta', async () => {
  const w = start();
  await settle();
  await w.scheduler.advance(5000);
  assert.equal(Number(getMeta(w.db, 'heartbeat_at')), w.clock.now());
  const health = JSON.parse(getMeta(w.db, 'health'));
  assert.equal(health.session, 'WORKING');
  assert.equal(health.engine, 'whatsapp_web');
  assert.equal(health.login, 'logged_in');
  assert.equal(health.listener, 'store');
  assert.deepEqual(health.account, w.engine.account);
  assert.equal(health.pid, process.pid);
  assert.ok(getMeta(w.db, 'watcher_lock'));
  assert.equal(await w.stop('SIGINT'), 130);
  assert.equal(getMeta(w.db, 'watcher_lock'), null, 'lock released');
  assert.equal(JSON.parse(getMeta(w.db, 'health')).session, 'STOPPED');
  assert.equal(getMeta(w.db, 'heartbeat_at'), null, 'a stopped watcher leaves no live heartbeat');
});

test('SIGTERM returns 143 and a second watcher is refused while the first runs', async () => {
  const db = openDb(':memory:');
  const first = start({ db });
  await settle();
  await assert.rejects(runWatcher({ config: CONFIG, engine: new FakeEngine(), db, clock: first.clock,
    scheduler: fakeScheduler(first.clock), signal: new AbortController().signal, log: () => {}, watchdog: false }),
  { code: 'watcher_already_running' });
  assert.equal(await first.stop('SIGTERM'), 143);
});

test('restart: nothing is replayed, live or from catch-up', async () => {
  const db = openDb(':memory:');
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const fetch = recordingFetch();
  const a = start({ db, clock, engine, fetch });
  await settle();
  engine.emit(message({ id: 'M1', ts: clock.now() }));
  await settle();
  assert.equal(fetch.events().length, 1);
  await a.stop();
  clock.advance(30_000);
  engine.disconnect();
  const b = start({ db, clock, engine, fetch });
  await settle();
  assert.equal(engine.attached, true);
  engine.emit(message({ id: 'M1', ts: BASE }));
  await b.scheduler.advance(31_000);
  assert.equal(fetch.events().length, 1);
  await b.stop();
});

test('outage: messages stored while detached are caught up once on re-attach, with catch_up: true', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const w = start({ clock, engine });
  await settle();
  await w.scheduler.advance(30_000);
  engine.disconnect();
  await w.scheduler.advance(2000);
  engine.store(message({ id: 'GONE1', ts: clock.now() }));
  engine.store(message({ id: 'GONE2', ts: clock.now() + 1, chat: '1666000@c.us' }));
  await w.scheduler.advance(5000);
  const events = w.fetch.events();
  assert.deepEqual(events.map(e => e.message.id), ['GONE1', 'GONE2']);
  assert.ok(events.every(e => e.catch_up));
  await w.scheduler.advance(60_000);
  assert.equal(w.fetch.events().length, 2);
  await w.stop();
});

test('restart while a send is sending: it becomes unknown with send_unknown and is never resent', async () => {
  const db = openDb(':memory:');
  setMeta(db, 'baseline_at', BASE - MIN);
  const r = createSend(db, { chat: '1555000@c.us', text: 'in flight', now: BASE - 1000 });
  db.prepare("UPDATE requests SET state = 'sending' WHERE id = ?").run(r.id);
  const w = start({ db });
  await settle();
  await w.scheduler.advance(2000);
  assert.equal(getRequest(db, r.id).state, 'unknown');
  const fault = activeFaults(db).find(f => f.code === 'send_unknown');
  assert.equal(fault.key, r.id);
  assert.equal(w.engine.sends.length, 0);
  await w.stop();
});

test('a slow engine.send does not delay ingest of a concurrent message', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  let finish;
  engine.sendScript.push(() => new Promise(resolve => { finish = resolve; }));
  const w = start({ clock, engine });
  await settle();
  const r = createSend(w.db, { chat: '1555000@c.us', text: 'slow', now: clock.now() });
  await w.scheduler.advance(100);
  assert.equal(engine.sends.length, 1);
  assert.equal(getRequest(w.db, r.id).state, 'sending');
  engine.emit(message({ id: 'DURING', ts: clock.now(), chat: '1666000@c.us' }));
  assert.equal(w.fetch.events().length, 1, 'posted while the send is still running');
  finish({ status: 'sent', messageId: 'S1', echo: false });
  await settle();
  assert.equal(getRequest(w.db, r.id).state, 'sent');
  await w.stop();
});

test('drain waits for an in-flight send up to 10 s, then exits anyway', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  engine.sendScript.push(() => new Promise(() => {}));
  const w = start({ clock, engine });
  await settle();
  createSend(w.db, { chat: '1555000@c.us', text: 'stuck', now: clock.now() });
  await w.scheduler.advance(100);
  let code = null;
  w.controller.abort('SIGTERM');
  w.done.then(c => { code = c; });
  await settle();
  await w.scheduler.advance(5000);
  assert.equal(code, null, 'still draining');
  await w.scheduler.advance(5000);
  assert.equal(code, 143);
});

test('persistent database write errors for more than 60 s raise database_error, and recovery clears it', async () => {
  const real = openDb(':memory:');
  let failing = false;
  const err = () => Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  // Fails meta writes (heartbeat, snapshot) and request claims; fault rows still work.
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return sql => {
          if (failing && /^\s*(INSERT INTO meta|UPDATE requests)/.test(sql)) throw err();
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const logs = [];
  const w = start({ db, logs });
  await settle();
  failing = true;
  await w.scheduler.advance(60_000);
  assert.equal(activeFaults(real).filter(f => f.code === 'database_error').length, 0, 'not at 60 s');
  await w.scheduler.advance(2000);
  assert.equal(activeFaults(real).filter(f => f.code === 'database_error').length, 1);
  assert.ok(logs.some(l => l?.code === 'database_error' && l.event === 'fault'));
  failing = false;
  await w.scheduler.advance(2000);
  assert.equal(activeFaults(real).filter(f => f.code === 'database_error').length, 0);
  assert.equal(await w.stop(), 143);
});

test('health faults are raised from engine health and cleared when it recovers', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const w = start({ clock, engine });
  await settle();
  engine.view.state = 'TOS_BLOCK';
  await w.scheduler.advance(5000);
  assert.deepEqual(activeFaults(w.db).map(f => f.code), ['account_restricted']);
  assert.equal(JSON.parse(getMeta(w.db, 'health')).session, 'FAILED');
  engine.view.state = 'CONNECTED';
  await w.scheduler.advance(5000);
  assert.deepEqual(activeFaults(w.db).map(f => f.code), []);
  await w.stop();
});

test('a live message arriving while the fresh-install baseline waits for sync is held, then wakes', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  engine.view.syncing = true;
  const w = start({ clock, engine });
  await settle();
  engine.emit(message({ id: 'EARLY', ts: clock.now() }));
  assert.equal(w.fetch.calls.length, 0, 'held while the baseline is pending');
  engine.view.syncing = false;
  await w.scheduler.advance(1000);
  assert.deepEqual(w.fetch.events().map(e => e.message.id), ['EARLY']);
  await w.stop();
});

test('an engine that throws everywhere never crashes the watcher or leaks a rejection', async () => {
  const rejections = [];
  const spy = reason => rejections.push(reason);
  process.on('unhandledRejection', spy);
  try {
    const engine = new FakeEngine();
    const boom = async () => { throw new Error('cdp gone'); };
    Object.assign(engine, { health: boom, attach: boom, listChats: boom, loadMessages: boom, send: boom });
    const logs = [];
    const w = start({ engine, logs });
    createSend(w.db, { chat: '1555000@c.us', text: 'x', now: BASE });
    await w.scheduler.advance(40_000);
    await settle();
    assert.equal(rejections.length, 0);
    assert.ok(logs.some(l => l?.event === 'step_failed' && l.step === 'health'));
    assert.equal(await w.stop(), 143);
  } finally {
    process.off('unhandledRejection', spy);
  }
});

test('pruneStore drops old delivered work and keeps pending, parked, unresolved and open items', async () => {
  const { pruneStore } = await import('../../src/watcher/watcher.js');
  const db = openDb(':memory:');
  const old = BASE - 31 * 24 * 60 * MIN;
  const msg = (key, state) => db.prepare(`INSERT INTO messages (key, chat, id, ts, from_me, type, state, json, observed_at)
    VALUES (?, 'c@c.us', ?, ?, 0, 'text', ?, '{}', ?)`).run(key, key, old, state, old);
  const evt = (id, key, state) => db.prepare(`INSERT INTO events (id, message_key, chat, catch_up, state, next_attempt_at,
    observed_at, delivered_at) VALUES (?, ?, 'c@c.us', 0, ?, 0, ?, ?)`).run(id, key, state, old, state === 'delivered' ? old : null);
  msg('m1', 'ok'); evt('e1', 'm1', 'delivered');
  msg('m2', 'ok'); evt('e2', 'm2', 'parked');
  msg('m3', 'ok'); evt('e3', 'm3', 'pending');
  msg('m4', 'pending_decrypt');
  const req = (id, state) => db.prepare(`INSERT INTO requests (id, kind, payload, state, created_at, updated_at)
    VALUES (?, 'send', '{}', ?, ?, ?)`).run(id, state, old, old);
  req('r1', 'sent'); req('r2', 'unknown'); req('r3', 'failed');
  db.prepare(`INSERT INTO faults (id, code, key, since, cleared_at) VALUES ('f1', 'chrome_unreachable', '', ?, ?)`).run(old, old);
  db.prepare(`INSERT INTO faults (id, code, key, since) VALUES ('f2', 'coverage_gap', 'c@c.us', ?)`).run(old);
  pruneStore(db, BASE);
  const ids = sql => db.prepare(sql).all().map(r => Object.values(r)[0]).sort();
  assert.deepEqual(ids('SELECT key FROM messages'), ['m2', 'm3', 'm4']);
  assert.deepEqual(ids('SELECT id FROM events'), ['e2', 'e3']);
  assert.deepEqual(ids('SELECT id FROM requests'), ['r2']);
  assert.deepEqual(ids('SELECT id FROM faults'), ['f2']);
});

test('a reconcile pass that cannot load a chat is followed by a catch-up from covered_until', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const w = start({ clock, engine });
  await settle();
  await w.scheduler.advance(30_000);
  const covered = Number(getMeta(w.db, 'covered_until'));
  engine.store(message({ id: 'X', ts: clock.now() }));
  engine.loadFails.add('1555000@c.us');
  await w.scheduler.advance(30_000);
  assert.equal(Number(getMeta(w.db, 'covered_until')), covered, 'not advanced');
  engine.loadFails.clear();
  const before = engine.calls.loadMessages.length;
  await w.scheduler.advance(30_000);
  assert.equal(engine.calls.loadMessages[before].sinceMs, covered - 15 * MIN, 'catch-up range');
  assert.deepEqual(w.fetch.events().map(e => [e.message.id, e.catch_up]), [['X', true]]);
  await w.stop();
});

test('a socket seen stalled for more than 60 s raises socket_disconnected; reconnecting clears it', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const w = start({ clock, engine });
  await settle();
  engine.view.state = 'TIMEOUT';
  engine.view.socket = { state: 'TIMEOUT', stalled: true, reconnect: 'requested', attemptAt: null, stream: null };
  await w.scheduler.advance(65_000); // first seen stalled at +5 s: exactly 60 s so far
  assert.deepEqual(activeFaults(w.db).map(f => f.code), []);
  await w.scheduler.advance(5000);
  assert.deepEqual(activeFaults(w.db).map(f => f.code), ['socket_disconnected']);
  engine.view.state = 'CONNECTED';
  engine.view.socket = { state: 'CONNECTED', stalled: false, reconnect: null, attemptAt: null, stream: null };
  await w.scheduler.advance(5000);
  assert.deepEqual(activeFaults(w.db).map(f => f.code), []);
  await w.stop();
});

test('fresh install: a history request waits for the baseline, so a held live message still wakes once', async () => {
  const { createHistoryRequest } = await import('../../src/store/requests.js');
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  engine.view.syncing = true; // the baseline waits for sync
  const w = start({ clock, engine });
  await settle();
  engine.emit(message({ id: 'LIVE', ts: clock.now() }));
  const h = createHistoryRequest(w.db, { chat: '1555000@c.us', limit: 20, now: clock.now() });
  const s = createSend(w.db, { chat: '1666000@c.us', text: 'x', now: clock.now() + 1 });
  await w.scheduler.advance(500);
  assert.equal(getRequest(w.db, h.id).state, 'queued', 'deferred until the baseline is done');
  assert.equal(getRequest(w.db, s.id).state, 'sent', 'sends are not blocked');
  engine.view.syncing = false;
  await w.scheduler.advance(2000);
  assert.deepEqual(w.fetch.events().map(e => e.message.id), ['LIVE']);
  assert.equal(getRequest(w.db, h.id).state, 'done');
  await w.stop();
});

test('a 20 min socket outage with the tab attached is caught up from covered_until once it reconnects', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const w = start({ clock, engine });
  await settle();
  await w.scheduler.advance(30_000);
  const covered = Number(getMeta(w.db, 'covered_until'));
  const outageStart = clock.now();
  engine.view.state = 'TIMEOUT';
  engine.view.socket = { state: 'TIMEOUT', stalled: true, reconnect: 'requested', attemptAt: null, stream: null };
  await w.scheduler.advance(20 * MIN);
  assert.equal(Number(getMeta(w.db, 'covered_until')), covered, 'not advanced during the outage');
  engine.view.state = 'CONNECTED';
  engine.view.socket = { state: 'CONNECTED', stalled: false, reconnect: null, attemptAt: null, stream: null };
  // Delivered in the reconnect burst with its original timestamp; the listener missed it.
  engine.store(message({ id: 'QUEUED', ts: outageStart + 2 * MIN }));
  await w.scheduler.advance(40_000);
  assert.deepEqual(w.fetch.events().map(e => [e.message.id, e.catch_up]), [['QUEUED', true]]);
  await w.scheduler.advance(60_000);
  assert.equal(w.fetch.events().length, 1);
  await w.stop();
});

test('a 20 min clock jump between passes owes a catch-up; the stale reconcile does not advance', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const w = start({ clock, engine });
  await settle();
  await w.scheduler.advance(30_000);
  const covered = Number(getMeta(w.db, 'covered_until'));
  const slept = clock.now();
  engine.store(message({ id: 'WHILE_ASLEEP', ts: slept + MIN }));
  clock.advance(20 * MIN); // the laptop sleeps; overdue timers fire on wake
  await w.scheduler.advance(0);
  assert.equal(Number(getMeta(w.db, 'covered_until')), covered, 'the stale reconcile pass did not advance');
  await w.scheduler.advance(6000); // the owed catch-up runs on the next health tick
  const sinceValues = engine.calls.loadMessages.map(c => c.sinceMs);
  assert.ok(sinceValues.includes(covered - 15 * MIN), 'caught up from covered_until');
  assert.deepEqual(w.fetch.events().map(e => [e.message.id, e.catch_up]), [['WHILE_ASLEEP', true]]);
  await w.stop();
});

test('a 60 s network outage starts no catch-up and leaves no coverage_gap after recovery', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  engine.store(message({ id: 'M0', ts: BASE - 2 * MIN }));
  const w = start({ clock, engine });
  await settle();
  await w.scheduler.advance(30_000);
  // The network drops: the socket times out and history loading cannot reach back.
  engine.view.state = 'TIMEOUT';
  engine.view.socket = { state: 'TIMEOUT', stalled: true, reconnect: 'requested', attemptAt: null, stream: null };
  engine.incomplete.add('1555000@c.us');
  const before = engine.calls.loadMessages.length;
  await w.scheduler.advance(60_000);
  assert.equal(engine.calls.loadMessages.length - before, 0, 'no coverage pass while the socket is down');
  assert.deepEqual(activeFaults(w.db).map(f => f.code), [], 'no coverage_gap while offline');
  engine.view.state = 'CONNECTED';
  engine.view.socket = { state: 'CONNECTED', stalled: false, reconnect: null, attemptAt: null, stream: null };
  engine.incomplete.clear();
  const recovered = clock.now();
  await w.scheduler.advance(60_000);
  assert.deepEqual(activeFaults(w.db).map(f => f.code), [], 'nothing left open after recovery');
  assert.ok(Number(getMeta(w.db, 'last_reconcile_at')) > recovered, 'the owed catch-up completed once connected');
  await w.stop();
});

test('a parked delivery raises webhook_failing after 5 min and the watcher logs it as a fault entry', async () => {
  const clock = fakeClock(BASE);
  const engine = new FakeEngine({ clock });
  const logs = [];
  const w = start({ clock, engine, logs, fetch: recordingFetch({ status: 401 }) });
  await settle();
  engine.emit(message({ id: 'LIVE', ts: clock.now() }));
  await w.scheduler.advance(5 * MIN + 2000);
  assert.ok(activeFaults(w.db).some(f => f.code === 'webhook_failing'));
  assert.ok(logs.some(l => l.event === 'fault' && l.code === 'webhook_failing' && l.last_status === 401));
  assert.equal(JSON.stringify(logs).includes(CONFIG.webhookKey), false);
  await w.stop();
});

test('a database_error left open by a previous run clears after the first healthy heartbeat', async () => {
  const db = openDb(':memory:');
  raiseFault(db, 'database_error', '', { since: BASE - 2 * MIN }, BASE - MIN);
  const logs = [];
  const w = start({ db, logs });
  await settle();
  await w.scheduler.advance(2000);
  assert.deepEqual(activeFaults(db).filter(f => f.code === 'database_error'), []);
  assert.ok(logs.some(l => l.event === 'recovered' && l.code === 'database_error'));
  await w.stop();
});

test('at startup a stale send is marked unknown only together with its send_unknown fault', async () => {
  const real = openDb(':memory:');
  setMeta(real, 'baseline_at', BASE - MIN);
  const r = createSend(real, { chat: '1555000@c.us', text: 'in flight', now: BASE - 1000 });
  real.prepare("UPDATE requests SET state = 'sending' WHERE id = ?").run(r.id);
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return sql => {
          if (/^\s*INSERT INTO faults/.test(sql)) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const w = start({ db });
  await settle();
  assert.equal(getRequest(real, r.id).state, 'sending', 'rolled back with the failed fault insert');
  assert.deepEqual(activeFaults(real), []);
  await w.stop();
});

test('the first attach after a 0.2 upgrade records the store as seen without waking, then wakes live', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'wfa-upgrade-')), 'web.sqlite');
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE seen (message_id TEXT PRIMARY KEY, chat TEXT NOT NULL)');
  old.prepare('INSERT INTO seen VALUES (?, ?)').run('1555000@c.us\x1fRECORDED', '1555000@c.us');
  old.close();
  const db = openDb(path, { now: BASE }); // a status or doctor run migrates before the watcher starts
  const clock = fakeClock(BASE + 10 * MIN);
  const engine = new FakeEngine({ clock });
  // In the store at first attach, newer than baseline_at - 5 min, never recorded by 0.2.
  engine.store(message({ id: 'RECORDED', ts: BASE - 3 * MIN }));
  engine.store(message({ id: 'UNRECORDED', ts: BASE - 2 * MIN }));
  engine.store(message({ id: 'AFTER_UPGRADE', ts: BASE + 5 * MIN, chat: '1666000@c.us' }));
  const w = start({ db, clock, engine });
  await settle();
  await w.scheduler.advance(60_000);
  assert.deepEqual(w.fetch.events(), [], 'nothing in the store at first attach wakes');
  assert.equal(Number(getMeta(db, 'baseline_at')), BASE, 'baseline_at stays the upgrade time');
  assert.equal(getMeta(db, 'baseline_owed'), null);
  engine.emit(message({ id: 'LIVE', ts: clock.now() }));
  assert.deepEqual(w.fetch.events().map(e => e.message.id), ['LIVE']);
  await w.stop();
  db.close();
});
