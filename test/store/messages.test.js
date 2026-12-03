import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setMeta, getMeta } from '../../src/store/db.js';
import { recordMessage, history, rememberAlias, canonicalChat, getMessage, eventFromRow }
  from '../../src/store/messages.js';
import { messageKey } from '../../src/ids.js';

const BASE = Date.parse('2026-12-03T10:00:00.000Z');
const MIN = 60_000;

function fresh() {
  const db = openDb(':memory:');
  setMeta(db, 'baseline_at', BASE);
  return db;
}

function msg(over = {}) {
  const { chat, ...rest } = over;
  return {
    id: 'M1',
    chat: { id: '1555@c.us', type: 'direct', name: 'Contact', ...chat },
    from: { id: '1555@c.us', phone: '1555', name: 'Contact', lid: null },
    from_me: false,
    timestamp: new Date(BASE + MIN).toISOString(),
    type: 'text',
    text: { body: 'hi' },
    raw_type: 'chat',
    ...rest,
  };
}

test('a new direct text produces one event, and only once', () => {
  const db = fresh();
  const first = recordMessage(db, msg(), { now: BASE + 2 * MIN, wake: true });
  assert.equal(first.stored, true);
  assert.equal(first.event.chat.id, '1555@c.us');
  assert.equal(first.event.message.text.body, 'hi');
  assert.equal(first.event.catch_up, false);
  assert.match(first.event.id, /^evt_/);
  const again = recordMessage(db, msg(), { now: BASE + 3 * MIN, wake: true });
  assert.equal(again.event, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 1);
});

test('catchUp flag is carried into the event', () => {
  const db = fresh();
  const r = recordMessage(db, msg(), { now: BASE + 2 * MIN, wake: true, catchUp: true });
  assert.equal(r.event.catch_up, true);
});

test('messages older than baseline minus skew are stored without an event', () => {
  const db = fresh();
  const old = msg({ id: 'OLD', timestamp: new Date(BASE - 6 * MIN).toISOString() });
  const r = recordMessage(db, old, { now: BASE + MIN, wake: true });
  assert.equal(r.stored, true);
  assert.equal(r.event, null);
  const within = msg({ id: 'SKEW', timestamp: new Date(BASE - 4 * MIN).toISOString() });
  assert.ok(recordMessage(db, within, { now: BASE + MIN, wake: true }).event);
});

test('no baseline means no wake', () => {
  const db = openDb(':memory:');
  assert.equal(recordMessage(db, msg(), { now: BASE, wake: true }).event, null);
});

test('wake:false stores without an event and never wakes later', () => {
  const db = fresh();
  assert.equal(recordMessage(db, msg(), { now: BASE, wake: false }).event, null);
  assert.equal(recordMessage(db, msg(), { now: BASE, wake: true }).event, null);
});

test('group, from_me, system and broadcast messages never wake', () => {
  const db = fresh();
  const cases = [
    msg({ id: 'G', chat: { id: '1203@g.us', type: 'group' } }),
    msg({ id: 'F', from_me: true }),
    msg({ id: 'S', type: 'system' }),
    msg({ id: 'B', chat: { id: 'status@broadcast', type: 'broadcast' } }),
  ];
  for (const c of cases) assert.equal(recordMessage(db, c, { now: BASE + MIN, wake: true }).event, null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE chat = 'status@broadcast'").get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 3);
});

test('ciphertext is pending_decrypt, then wakes once it becomes text', () => {
  const db = fresh();
  const wait = msg({ id: 'C', type: 'ciphertext', raw_type: 'ciphertext', text: undefined });
  const r = recordMessage(db, wait, { now: BASE + MIN, wake: true });
  assert.equal(r.event, null);
  const key = messageKey('1555@c.us', 'C');
  assert.equal(db.prepare('SELECT state FROM messages WHERE key = ?').get(key).state, 'pending_decrypt');
  const real = recordMessage(db, msg({ id: 'C', text: { body: 'secret' } }), { now: BASE + 2 * MIN, wake: true });
  assert.equal(real.event.message.text.body, 'secret');
  assert.equal(db.prepare('SELECT state FROM messages WHERE key = ?').get(key).state, 'ok');
  assert.equal(recordMessage(db, msg({ id: 'C' }), { now: BASE + 3 * MIN, wake: true }).event, null);
});

test('ciphertext timed out as unsupported wakes once', () => {
  const db = fresh();
  recordMessage(db, msg({ id: 'C', type: 'ciphertext', raw_type: 'ciphertext' }), { now: BASE + MIN, wake: true });
  const u = msg({ id: 'C', type: 'unsupported', raw_type: 'ciphertext', unsupported: { raw_type: 'ciphertext' } });
  const r = recordMessage(db, u, { now: BASE + 12 * MIN, wake: true });
  assert.equal(r.event.message.unsupported.raw_type, 'ciphertext');
  assert.equal(recordMessage(db, u, { now: BASE + 13 * MIN, wake: true }).event, null);
});

test('history is oldest first, honours beforeTs and the 100 cap', () => {
  const db = fresh();
  for (let i = 0; i < 120; i++) {
    recordMessage(db, msg({ id: `H${i}`, timestamp: new Date(BASE + i * 1000).toISOString() }),
      { now: BASE, wake: false });
  }
  const last = history(db, '1555@c.us', { limit: 3 });
  assert.deepEqual(last.map(m => m.id), ['H117', 'H118', 'H119']);
  assert.equal(history(db, '1555@c.us', { limit: 500 }).length, 100);
  assert.equal(history(db, '1555@c.us').length, 20);
  const before = history(db, '1555@c.us', { limit: 2, beforeTs: BASE + 10_000 });
  assert.deepEqual(before.map(m => m.id), ['H8', 'H9']);
});

test('a LID alias re-keys the chat onto the phone id', () => {
  const db = fresh();
  rememberAlias(db, '99@lid', '1555@c.us', 'test');
  assert.equal(canonicalChat(db, '99@lid'), '1555@c.us');
  const r = recordMessage(db, msg({ id: 'L1', chat: { id: '99@lid' } }), { now: BASE + MIN, wake: true });
  assert.equal(r.event.chat.id, '1555@c.us');
  assert.ok(getMessage(db, messageKey('1555@c.us', 'L1')));
  assert.equal(history(db, '99@lid').length, 1);
});

test('rememberAlias moves existing LID messages and events', () => {
  const db = fresh();
  const r = recordMessage(db, msg({ id: 'L2', chat: { id: '99@lid' } }), { now: BASE + MIN, wake: true });
  assert.equal(r.event.chat.id, '99@lid');
  rememberAlias(db, '99@lid', '1555@c.us', 'test');
  assert.equal(db.prepare('SELECT chat FROM events').get().chat, '1555@c.us');
  assert.equal(history(db, '1555@c.us').length, 1);
});

test('eventFromRow builds the spec shape', () => {
  const row = { id: 'evt_x', chat: '1@c.us', message_key: '1@c.us\x1fA', catch_up: 1, observed_at: BASE };
  const e = eventFromRow(row, msg());
  assert.deepEqual(Object.keys(e), ['id', 'chat', 'message', 'observed_at', 'catch_up']);
  assert.equal(e.observed_at, '2026-12-03T10:00:00.000Z');
  assert.equal(e.message.chat, undefined);
});

test('openDb creates a 0600 file, sets schema_version and WAL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wfa-'));
  const path = join(dir, 'sub', 'web.sqlite');
  const db = openDb(path);
  // Windows has no POSIX permission bits, so the 0600 check runs on macOS and Linux only.
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(getMeta(db, 'schema_version'), '3');
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  db.close();
});

test('a message older than the 30-day retention is never new, even with an older baseline', () => {
  const db = fresh();
  setMeta(db, 'baseline_at', BASE - 90 * 24 * 60 * MIN);
  const old = msg({ id: 'OLD', timestamp: new Date(BASE - 31 * 24 * 60 * MIN).toISOString() });
  assert.equal(recordMessage(db, old, { now: BASE, wake: true }).event, null);
  const recent = msg({ id: 'RECENT', timestamp: new Date(BASE - 29 * 24 * 60 * MIN).toISOString() });
  assert.ok(recordMessage(db, recent, { now: BASE, wake: true }).event);
});
