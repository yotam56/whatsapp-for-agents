import { messageKey } from '../ids.js';
import { setMeta, withTx } from './db.js';

const columnsOf = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
const tableExists = (db, name) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

export const has02Tables = db => tableExists(db, 'seen') || tableExists(db, 'web_events');

// Additive, in place. 0.2 tables stay untouched. Detects columns instead of assuming a schema,
// so it accepts both 0.2 on main and 0.2 plus the retry columns.
export function migrateFrom02(db, now) {
  withTx(db, () => {
    if (tableExists(db, 'web_contact_aliases')) {
      db.prepare(`INSERT OR IGNORE INTO aliases (lid, pn, source)
        SELECT lid, pn, source FROM web_contact_aliases`).run();
    }
    // 0.3 keys use the phone chat for a LID with a known alias; do the same for imported rows.
    const phoneFor = chat => db.prepare('SELECT pn FROM aliases WHERE lid = ?').get(chat)?.pn ?? chat;
    const keyFor = (chat, id) => {
      const bare = id.startsWith(`${chat}\x1f`) ? id.slice(chat.length + 1) : id;
      const canon = phoneFor(chat);
      return { chat: canon, key: messageKey(canon, bare) };
    };
    if (tableExists(db, 'seen')) {
      const insert = db.prepare(`INSERT OR IGNORE INTO messages
        (key, chat, id, ts, from_me, type, state, json, observed_at, woke)
        VALUES (?, ?, ?, NULL, NULL, NULL, 'legacy', NULL, ?, 1)`);
      for (const row of db.prepare('SELECT message_id, chat FROM seen').all()) {
        const { chat, key } = keyFor(row.chat, row.message_id);
        insert.run(key, chat, key.slice(key.indexOf('\x1f') + 1), now);
      }
    }
    if (tableExists(db, 'web_events')) {
      const cols = columnsOf(db, 'web_events');
      const notAccepted = cols.has('delivery') ? "delivery != 'accepted'" : '1';
      const heldReply = cols.has('reply') ? "reply = 'held'" : '0';
      const attempts = cols.has('delivery_attempts') ? 'COALESCE(delivery_attempts, 0)' : '0';
      const insert = db.prepare(`INSERT OR IGNORE INTO events (id, message_key, chat, catch_up, state,
        attempts, next_attempt_at, observed_at, last_error)
        VALUES (?, ?, ?, 0, 'parked', ?, ?, ?, 'imported from 0.2 undelivered')`);
      const rows = db.prepare(`SELECT id, chat, message_id, received_at, ${attempts} AS attempts
        FROM web_events WHERE ${notAccepted} OR ${heldReply} ORDER BY seq`).all();
      for (const row of rows) {
        const received = Date.parse(row.received_at);
        const event = keyFor(row.chat, row.message_id);
        insert.run(row.id, event.key, event.chat, row.attempts, now,
          Number.isFinite(received) ? received : now);
      }
    }
    // Upgrade time: older messages never wake. The first attach still owes a baseline pass that
    // records what WhatsApp Web holds as seen (spec 11), without moving baseline_at.
    setMeta(db, 'baseline_at', now);
    setMeta(db, 'baseline_owed', '1');
  });
}
