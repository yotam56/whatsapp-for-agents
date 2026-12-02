import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const staleAttemptMs = 30_000;

export function openInbox(path = '.whatsapp-for-agents/events.sqlite') {
  if (path !== ':memory:') {
    path = resolve(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;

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
    SET state = 'held', reason = 'Bridge stopped during delivery'
    WHERE state = 'sending' AND attempted_at <= ?
  `);
  const claim = db.prepare(`
    UPDATE notifications SET state = 'sending', attempted_at = ?
    WHERE sequence = (SELECT sequence FROM notifications WHERE state = 'pending' ORDER BY sequence LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM notifications WHERE state = 'sending')
    RETURNING id, received_at AS receivedAt, attempted_at AS attemptedAt
  `);
  const finish = db.prepare(`
    UPDATE notifications SET state = ?, reason = ?
    WHERE id = ? AND state = 'sending' AND attempted_at = ?
  `);
  const resolve = db.prepare(`
    UPDATE notifications SET state = ?, attempted_at = NULL, reason = NULL
    WHERE id = ? AND state = 'held'
  `);
  const counts = db.prepare('SELECT state, count(*) AS count FROM notifications GROUP BY state');
  const held = db.prepare(`
    SELECT id, received_at AS receivedAt, reason
    FROM notifications WHERE state = 'held' ORDER BY sequence LIMIT 20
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
    claim(now = Date.now()) {
      holdStale.run(now - staleAttemptMs);
      return claim.get(now);
    },
    finish(event, reason = null) {
      finish.run(reason === null ? 'accepted' : 'held', reason, event.id, event.attemptedAt);
    },
    status() {
      return {
        counts: Object.fromEntries(counts.all().map(({ state, count }) => [state, count])),
        held: held.all(),
      };
    },
    resolve(id, action) {
      return resolve.run(action === 'retry' ? 'pending' : 'dismissed', id).changes === 1;
    },
    close() {
      db.close();
    },
  };
}
