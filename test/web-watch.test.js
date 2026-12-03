import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { claimDelivery, expireReplyLeases, finishDelivery, openWebInbox, recordSnapshot, webStatus } from '../src/web.js';
import { chromeLauncher, faultReporter, runWebWatcher, scanIsStalled, scanWatcher } from '../src/web-watch.js';

const chat = 'fixture@c.us';
const snapshot = (...ids) => ({ chat, messages: ids.map(id => ({ id, outgoing: false, text: id })) });

test('listed history gaps catch up and re-anchor without duplicate events', () => {
  const db = openWebInbox(':memory:');
  try {
    recordSnapshot(db, snapshot('one', 'two'));
    recordSnapshot(db, snapshot('two', 'three'));
    recordSnapshot(db, snapshot('fifty', 'fifty-one'), new Date(5000), { catchUp: true });
    recordSnapshot(db, snapshot('fifty-one', 'fifty-two'), new Date(6000), { catchUp: true });
    recordSnapshot(db, snapshot('fifty', 'fifty-one', 'fifty-two'), new Date(7000), { catchUp: true });
    assert.deepEqual(db.prepare('SELECT message_id FROM web_events ORDER BY seq').all().map(row => row.message_id),
      ['three', 'fifty', 'fifty-one', 'fifty-two']);
    assert.equal(db.prepare("SELECT value FROM web_runtime WHERE key = 'lastHistoryGapAt'").get().value,
      new Date(5000).toISOString());
  } finally { db.close(); }
});

test('webhook backoff preserves FIFO then a held webhook releases the chat', () => {
  const db = openWebInbox(':memory:');
  try {
    recordSnapshot(db, snapshot('old'));
    recordSnapshot(db, snapshot('old', 'retry', 'next'));
    let time = 10_000;
    const first = claimDelivery(db, time);
    let event = first;
    for (const delay of [5000, 10_000, 20_000, 40_000]) {
      finishDelivery(db, event, 'retry', time);
      assert.equal(claimDelivery(db, time + delay - 1), undefined);
      time += delay;
      event = claimDelivery(db, time);
      assert.equal(event.id, first.id);
    }
    finishDelivery(db, event, 'retry', time);
    assert.equal(webStatus(db).find(item => item.id === first.id).delivery, 'held');
    assert.notEqual(claimDelivery(db, time).id, first.id);
  } finally { db.close(); }
});

test('expired sending leases reuse the event ID and old attempts cannot finish a new claim', () => {
  const db = openWebInbox(':memory:');
  try {
    recordSnapshot(db, snapshot('old'));
    recordSnapshot(db, snapshot('old', 'new'));
    const claimed = claimDelivery(db, 1000);
    const reclaimed = claimDelivery(db, 31_000);
    assert.equal(reclaimed.id, claimed.id);
    assert.equal(finishDelivery(db, claimed, 'accepted', 31_000), 0);
    assert.equal(finishDelivery(db, reclaimed, 'accepted', 31_000), 1);
  } finally { db.close(); }
});

test('accepted events get one renewed lease before releasing the next message', () => {
  const db = openWebInbox(':memory:');
  try {
    recordSnapshot(db, snapshot('old'));
    recordSnapshot(db, snapshot('old', 'new', 'next'));
    const event = claimDelivery(db, 1000);
    finishDelivery(db, event, 'accepted', 1000);
    assert.equal(expireReplyLeases(db, 600_999), 0);
    assert.equal(claimDelivery(db, 600_999), undefined);
    assert.equal(expireReplyLeases(db, 601_000), 0);
    const retried = claimDelivery(db, 601_000);
    assert.equal(retried.id, event.id);
    finishDelivery(db, retried, 'accepted', 601_000);
    assert.equal(expireReplyLeases(db, 1_201_000), 1);
    assert.equal(webStatus(db).find(item => item.id === event.id).reply_block_reason, 'lease');
    assert.notEqual(claimDelivery(db, 1_201_000).id, event.id);
  } finally { db.close(); }
});

test('outage alert retries before acknowledgement, rate limits and emits recovery', async () => {
  let now = 1000;
  const events = [];
  const fault = faultReporter(async event => {
    events.push(event);
    if (events.length === 1) throw new Error('fixture');
  }, () => {}, { clock: () => now, log() {} });
  fault.observe('logged_out');
  now += 59_999;
  await fault.flush();
  assert.equal(events.length, 0);
  now++;
  await fault.flush();
  now += 4999;
  await fault.flush();
  assert.equal(events.length, 1);
  now++;
  await fault.flush();
  assert.equal(events[0].id, events[1].id);
  assert.equal(events[1].type, 'whatsapp.fault');
  assert.equal(events[1].since, new Date(1000).toISOString());
  now += 1_799_999;
  await fault.flush();
  assert.equal(events.length, 2);
  fault.observe('');
  await fault.flush();
  assert.equal(events[2].type, 'whatsapp.recovered');
  await fault.flush();
  assert.equal(events.length, 3);
});

test('watch scope surfaces logout and records socket observations', async () => {
  const written = [];
  const page = { socketHealth: async () => ({ socketState: 'UNPAIRED' }) };
  const deps = { config: { scope: 'listed', allowed: new Set([chat]) }, allowed: () => true,
    targets: async () => [{}], withPage: async (_, work) => work(page),
    withBrowserLock: async (_, work) => { await work(); return true; },
    scanListed: async () => ({ fault: 'logged_out' }), clock: () => 1000, relaunch() {},
    recordSocket: observations => written.push(...observations),
  };
  assert.equal(await scanWatcher(deps), 'logged_out');
  assert.equal(written[0].socketState, 'UNPAIRED');
});

test('watcher tolerates status write errors and reports a signal exit code', async () => {
  const signals = new EventEmitter();
  const logs = [];
  const db = { prepare() { throw new Error('SQLITE_BUSY'); } };
  const code = await runWebWatcher({
    db, claim() {}, expire: () => 0, send: assert.fail,
    recordSocket() { throw new Error('SQLITE_BUSY'); },
  }, { scan: async ({ recordSocket }) => { recordSocket([]); return ''; },
    signals, log: msg => logs.push(msg),
    pause: async () => { signals.emit('SIGTERM'); },
  });
  assert.equal(code, 143);
  assert.ok(logs.some(msg => msg.includes('socket status')));
  assert.ok(logs.some(msg => msg.includes('SIGTERM')));
  assert.equal(scanIsStalled(100, 90_099), false);
  assert.equal(scanIsStalled(100, 90_100), true);
});

test('optional Chrome launcher passes argv directly and backs off', () => {
  const calls = [];
  const launch = chromeLauncher('["chrome","argument with spaces"]', (...args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  }, () => {});
  for (const time of [0, 4999, 5000, 14_999, 15_000]) launch(false, time);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], ['chrome', ['argument with spaces'], { detached: true, stdio: 'ignore' }]);
  launch(true, 16_000);
  launch(false, 16_001);
  assert.equal(calls.length, 4);
});

test('CLI status resolves the database from the env file and exposes old blocking events', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { spawnSync } = await import('node:child_process');
  const directory = mkdtempSync(join(tmpdir(), 'wa-status-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'watch.env');
  writeFileSync(file, 'WHATSAPP_WEB_SCOPE=all\nWHATSAPP_WEB_DB=fixture.sqlite\n');
  const db = openWebInbox(join(directory, 'fixture.sqlite'));
  const insert = db.prepare(`INSERT INTO web_events(id, chat, message_id, received_at, delivery, reply)
    VALUES (?, ?, ?, ?, ?, ?)`);
  insert.run('old-blocker', chat, 'one', new Date().toISOString(), 'accepted', 'unknown');
  for (let i = 0; i < 25; i++) insert.run(`old-${i}`, chat, 'one', new Date().toISOString(), 'accepted', 'sent');
  const cli = fileURLToPath(new URL('../bin/whatsapp-for-agents.js', import.meta.url));
  const launch = () => spawnSync(process.execPath, [cli, '--env-file', file, 'web-status'], {
    cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, WHATSAPP_WEB_DB: 'fixture.sqlite', WHATSAPP_WEB_SCOPE: 'all' },
  });
  try {
    const offline = launch();
    assert.equal(offline.status, 1, offline.stderr);
    assert.equal(JSON.parse(offline.stdout).watcherAlive, false);
    assert.ok(JSON.parse(offline.stdout).events.some(event => event.id === 'old-blocker'));
    db.prepare('INSERT INTO web_runtime VALUES (?, ?)').run('heartbeat', new Date().toISOString());
    db.prepare('INSERT INTO web_runtime VALUES (?, ?)').run('lastScanAt', new Date().toISOString());
    assert.equal(launch().status, 0);
  } finally { db.close(); }
});

test('a hung scan attempts a watchdog alert before returning failure', async () => {
  const db = openWebInbox(':memory:');
  const notifications = [];
  let now = 0;
  let tick;
  let begin;
  const scanning = new Promise(resolve => { begin = resolve; });
  try {
    const running = runWebWatcher({
      db, claim() {}, expire() {}, send: async event => notifications.push(event),
    }, { signals: new EventEmitter(), log() {}, monotonic: () => now,
      scan: () => { begin(); return new Promise(() => {}); },
      schedule: callback => { tick = callback; }, cancel() {},
    });
    await scanning;
    now = 90_000;
    tick();
    assert.equal(await running, 1);
    assert.equal(notifications[0].reason, 'stalled_scan');
  } finally { db.close(); }
});
