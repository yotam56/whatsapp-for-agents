import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { has02Tables, migrateFrom02 } from './migrate.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS messages (
    key TEXT PRIMARY KEY, chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER, from_me INTEGER,
    type TEXT, state TEXT NOT NULL, json TEXT, observed_at INTEGER NOT NULL,
    woke INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat, ts);
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, message_key TEXT NOT NULL, chat TEXT NOT NULL, catch_up INTEGER NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
    observed_at INTEGER NOT NULL, first_dispatch_at INTEGER, delivered_at INTEGER,
    last_error TEXT, failing_since INTEGER
  );
  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, idempotency_key TEXT UNIQUE, chat TEXT,
    text_hash TEXT, payload TEXT NOT NULL, state TEXT NOT NULL, result TEXT, error TEXT,
    event_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, observed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS faults (
    id TEXT PRIMARY KEY, code TEXT NOT NULL, key TEXT NOT NULL, detail TEXT, since INTEGER NOT NULL,
    cleared_at INTEGER, resolved_at INTEGER, last_posted_at INTEGER, recovered_posted_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS faults_active ON faults(code, key) WHERE cleared_at IS NULL;
  CREATE TABLE IF NOT EXISTS aliases (lid TEXT PRIMARY KEY, pn TEXT NOT NULL, source TEXT);
`;

export function openDb(path, { now = Date.now() } = {}) {
  if (path !== ':memory:') {
    path = resolve(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec(SCHEMA);
    if (getMeta(db, 'schema_version') === null) {
      withTx(db, () => {
        // Re-read under the write lock: another process may have migrated since the check above.
        if (getMeta(db, 'schema_version') !== null) return;
        if (has02Tables(db)) migrateFrom02(db, now);
        setMeta(db, 'schema_version', '3');
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

// Transaction depth per handle. node:sqlite's db.isTransaction only exists from Node 22.16,
// and the floor is 22.13, so we track nesting ourselves.
const depth = new WeakMap();

// Runs fn inside BEGIN IMMEDIATE, or directly when called inside another withTx.
// An error in a nested call propagates to the outermost call, which rolls everything back.
export function withTx(db, fn) {
  if (depth.get(db) > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth.set(db, 1);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back by SQLite */ }
    throw error;
  } finally {
    depth.set(db, 0);
  }
}
