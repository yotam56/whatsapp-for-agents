import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, getMeta, withTx } from '../../src/store/db.js';
import { recordMessage } from '../../src/store/messages.js';
import { undelivered } from '../../src/store/events.js';
import { buildEvent } from '../../src/store/events.js';

// DDL copied from the 0.2 code (src/web.js openWebInbox and src/web-scope.js installScope).
const DDL_02 = `
  CREATE TABLE IF NOT EXISTS seen (
    message_id TEXT PRIMARY KEY, chat TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS web_events (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL,
    message_id TEXT NOT NULL, received_at TEXT NOT NULL,
    delivery TEXT NOT NULL DEFAULT 'pending', attempted_at INTEGER,
    reply TEXT NOT NULL DEFAULT 'ready', reply_started_at INTEGER,
    webhook_accepted_at INTEGER, reply_verified_at INTEGER, reply_block_reason TEXT
  );
  CREATE TABLE IF NOT EXISTS web_contact_aliases (
    lid TEXT PRIMARY KEY, pn TEXT NOT NULL, source TEXT NOT NULL
  );
`;
const PR13 = ['delivery_attempts INTEGER NOT NULL DEFAULT 0', 'next_attempt_at INTEGER NOT NULL DEFAULT 0', 'lease_retried INTEGER NOT NULL DEFAULT 0'];

const NOW = Date.parse('2026-12-03T12:00:00.000Z');

function build02({ pr13 = false } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), 'wfa-mig-')), 'web.sqlite');
  const old = new DatabaseSync(path);
  old.exec(DDL_02);
  if (pr13) for (const col of PR13) old.exec(`ALTER TABLE web_events ADD COLUMN ${col}`);
  const seen = old.prepare('INSERT INTO seen VALUES (?, ?)');
  seen.run('1@c.us\x1fAAA', '1@c.us');
  seen.run('true_2@c.us_BBB', '2@c.us');
  seen.run('CCC', '3@c.us');
  old.prepare("INSERT INTO web_contact_aliases VALUES ('9@lid', '1@c.us', 'test')").run();
  const ev = old.prepare(`INSERT INTO web_events (id, chat, message_id, received_at, delivery, reply)
    VALUES (?, ?, ?, '2026-12-03T09:00:00.000Z', ?, ?)`);
  ev.run('evt_pending', '1@c.us', '1@c.us\x1fAAA', 'pending', 'ready');
  ev.run('evt_sending', '2@c.us', '2@c.us\x1fBBB', 'sending', 'ready');
  ev.run('evt_held', '3@c.us', '3@c.us\x1fCCC', 'held', 'ready');
  ev.run('evt_ok', '1@c.us', '1@c.us\x1fDDD', 'accepted', 'sent');
  ev.run('evt_heldreply', '1@c.us', '1@c.us\x1fEEE', 'accepted', 'held');
  if (pr13) old.prepare("UPDATE web_events SET delivery_attempts = 3 WHERE id = 'evt_pending'").run();
  old.close();
  return path;
}

for (const pr13 of [false, true]) {
  test(`migrates a 0.2 database${pr13 ? ' with the PR #13 columns' : ''} without replay`, () => {
    const path = build02({ pr13 });
    const db = openDb(path, { now: NOW });
    assert.equal(getMeta(db, 'schema_version'), '3');
    assert.equal(Number(getMeta(db, 'baseline_at')), NOW);
    assert.equal(getMeta(db, 'baseline_owed'), '1', 'the first attach still records the store as seen');

    const legacy = db.prepare("SELECT key FROM messages WHERE state = 'legacy' ORDER BY key").all().map(r => r.key);
    assert.deepEqual(legacy, ['1@c.us\x1fAAA', '2@c.us\x1fBBB', '3@c.us\x1fCCC']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE woke = 1').get().n, 3);
    assert.equal(db.prepare("SELECT pn FROM aliases WHERE lid = '9@lid'").get().pn, '1@c.us');

    const parked = undelivered(db);
    assert.deepEqual(parked.map(e => e.id).sort(), ['evt_held', 'evt_heldreply', 'evt_pending', 'evt_sending']);
    assert.ok(parked.every(e => e.state === 'parked'));
    assert.equal(parked.find(e => e.id === 'evt_pending').attempts, pr13 ? 3 : 0);
    assert.equal(buildEvent(db, parked[0]).id, parked[0].id);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'web_events'").get().n, 1);
    db.close();
  });
}

test('reopening does not migrate twice', () => {
  const path = build02();
  openDb(path, { now: NOW }).close();
  const late = new DatabaseSync(path);
  late.prepare("INSERT INTO seen VALUES ('4@c.us\x1fZZZ', '4@c.us')").run();
  late.close();
  const db = openDb(path, { now: NOW + 99_000 });
  assert.equal(Number(getMeta(db, 'baseline_at')), NOW);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 3);
  db.close();
});

test('a message already in seen does not wake after migration', () => {
  const path = build02();
  const db = openDb(path, { now: NOW });
  const r = recordMessage(db, {
    id: 'AAA', chat: { id: '1@c.us', type: 'direct', name: 'C' }, from: { id: '1@c.us' }, from_me: false,
    timestamp: new Date(NOW + 1000).toISOString(), type: 'text', text: { body: 'x' }, raw_type: 'chat',
  }, { now: NOW + 2000, wake: true });
  assert.equal(r.event, null);
  const fresh = recordMessage(db, {
    id: 'NEW', chat: { id: '1@c.us', type: 'direct', name: 'C' }, from: { id: '1@c.us' }, from_me: false,
    timestamp: new Date(NOW + 1000).toISOString(), type: 'text', text: { body: 'y' }, raw_type: 'chat',
  }, { now: NOW + 2000, wake: true });
  assert.ok(fresh.event);
  db.close();
});

test('a fresh database sets no baseline and imports nothing', () => {
  const db = openDb(':memory:', { now: NOW });
  assert.equal(getMeta(db, 'baseline_at'), null);
  assert.equal(getMeta(db, 'schema_version'), '3');
});

test('a second opener does not migrate again (schema_version re-read under the lock)', () => {
  const path = build02();
  const stale = new DatabaseSync(path); // handle that opened before the first migration
  const first = openDb(path, { now: NOW });
  const second = openDb(path, { now: NOW + 99_000 });
  assert.equal(Number(getMeta(second, 'baseline_at')), NOW);
  assert.equal(first.prepare("SELECT count(*) AS n FROM events WHERE state = 'parked'").get().n, 4);
  stale.close(); first.close(); second.close();
});

test('legacy seen rows on a LID chat are re-keyed to the phone chat', () => {
  const path = build02();
  const old = new DatabaseSync(path);
  old.prepare("INSERT INTO seen VALUES ('9@lid\x1fLLL', '9@lid')").run();
  old.prepare("INSERT INTO seen VALUES ('true_9@lid_MMM', '9@lid')").run();
  old.prepare(`INSERT INTO web_events (id, chat, message_id, received_at) VALUES
    ('evt_lid', '9@lid', '9@lid\x1fLLL', '2026-12-03T09:00:00.000Z')`).run();
  old.close();
  const db = openDb(path, { now: NOW });
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE chat = '9@lid'").get().n, 0);
  assert.equal(db.prepare("SELECT chat FROM messages WHERE key = '1@c.us\x1fLLL'").get().chat, '1@c.us');
  const ev = db.prepare("SELECT chat, message_key FROM events WHERE id = 'evt_lid'").get();
  assert.deepEqual({ ...ev }, { chat: '1@c.us', message_key: '1@c.us\x1fLLL' });
  for (const id of ['LLL', 'MMM']) {
    const r = recordMessage(db, {
      id, chat: { id: '9@lid', type: 'direct', name: 'C' }, from: { id: '9@lid' }, from_me: false,
      timestamp: new Date(NOW + 1000).toISOString(), type: 'text', text: { body: 'x' }, raw_type: 'chat',
    }, { now: NOW + 2000, wake: true });
    assert.equal(r.event, null, id);
  }
  db.close();
});

test('withTx nests, and an inner throw rolls the outer back (no db.isTransaction needed)', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE t (x)');
  withTx(db, () => { db.exec('INSERT INTO t VALUES (1)'); withTx(db, () => db.exec('INSERT INTO t VALUES (2)')); });
  assert.equal(db.prepare('SELECT count(*) AS n FROM t').get().n, 2);
  assert.throws(() => withTx(db, () => {
    db.exec('INSERT INTO t VALUES (3)');
    withTx(db, () => { throw new Error('inner'); });
  }), /inner/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM t').get().n, 2);
  withTx(db, () => db.exec('INSERT INTO t VALUES (4)')); // usable again afterwards
  assert.equal(db.prepare('SELECT count(*) AS n FROM t').get().n, 3);
});
