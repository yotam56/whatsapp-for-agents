import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const staleAttemptMs = 30_000;

export function openInbox(path = '.whatsapp-for-agents/events.sqlite', { readOnly = false, mustExist = false } = {}) {
  if (path !== ':memory:') {
    path = resolve(path);
    if ((mustExist || readOnly) && !existsSync(path)) throw new Error(`Cloud inbox does not exist at ${path}.`);
    if (!mustExist && !readOnly) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
  }
  const db = new DatabaseSync(path, { readOnly });
  try {
    if (readOnly) return { status: () => inboxStatus(db), close: () => db.close() };
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;

      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS notifications (
        sequence INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        received_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'accepted', 'held', 'dismissed')),
        attempted_at INTEGER,
        reason TEXT
      );
      CREATE INDEX IF NOT EXISTS notifications_by_state
        ON notifications (state, sequence);
    `);
    const columns = new Set(db.prepare('PRAGMA table_info(notifications)').all().map(row => row.name));
    if (!columns.has('attempts')) db.exec('ALTER TABLE notifications ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('retry_at')) db.exec('ALTER TABLE notifications ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0');
    db.exec('COMMIT');
    return createInbox(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function createInbox(db) {
  const insert = db.prepare(`
    INSERT INTO notifications (id, received_at, state) VALUES (?, ?, 'pending')
    ON CONFLICT (id) DO NOTHING
  `);
  const holdStale = db.prepare(`
    UPDATE notifications
    SET state = ?, reason = 'Bridge stopped during delivery'
    WHERE state = 'sending' AND attempted_at <= ?
  `);
  const claim = db.prepare(`
    UPDATE notifications SET state = 'sending', attempted_at = ?, attempts = attempts + 1
    WHERE sequence = (SELECT sequence FROM notifications WHERE state = 'pending' AND retry_at <= ? ORDER BY sequence LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM notifications WHERE state = 'sending')
    RETURNING id, received_at AS receivedAt, attempted_at AS attemptedAt, attempts
  `);
  const finish = db.prepare(`
    UPDATE notifications SET state = ?, reason = ?, retry_at = ?
    WHERE id = ? AND state = 'sending' AND attempted_at = ? AND attempts = ?
  `);
  const resolve = db.prepare(`
    UPDATE notifications SET state = ?, attempted_at = NULL, reason = NULL, retry_at = 0, attempts = 0
    WHERE id = ? AND state = 'held'
  `);
  return {
    enqueue(notifications) {
      if (notifications.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { id, receivedAt } of notifications) insert.run(id, receivedAt);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    claim(now = Date.now(), reclaim = false) {
      holdStale.run(reclaim ? 'pending' : 'held', now - staleAttemptMs);
      return claim.get(now, now);
    },
    finish(event, reason = null, { retryable = false, now = Date.now() } = {}) {
      const retry = reason !== null && retryable && event.attempts < 5;
      finish.run(reason === null ? 'accepted' : retry ? 'pending' : 'held', reason,
        retry ? now + Math.min(60_000, 5000 * 2 ** (event.attempts - 1)) : 0, event.id, event.attemptedAt, event.attempts);
      return retry;
    },
    status() { return inboxStatus(db); },
    resolve(id, action) {
      return resolve.run(action === 'retry' ? 'pending' : 'dismissed', id).changes === 1;
    },
    close() {
      db.close();
    },
  };
}

function inboxStatus(db) {
  const counts = db.prepare('SELECT state, count(*) AS count FROM notifications GROUP BY state');
  const held = db.prepare(`
    SELECT id, received_at AS receivedAt, reason
    FROM notifications WHERE state = 'held' ORDER BY sequence LIMIT 20
  `);

  return { counts: Object.fromEntries(counts.all().map(({ state, count }) => [state, count])), held: held.all() };
}
