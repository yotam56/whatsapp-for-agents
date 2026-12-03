import { randomUUID } from 'node:crypto';
import { BURST_CHAT_INTERVAL_MS, BURST_PER_MINUTE, BURST_WINDOW_MS, ECHO_WINDOW_MS } from '../constants.js';
import { textHash } from '../ids.js';
import { withTx } from './db.js';

const json = value => (value === undefined ? null : JSON.stringify(value));

export function parseRequest(row) {
  if (!row) return null;
  return { ...row, payload: JSON.parse(row.payload),
    result: row.result ? JSON.parse(row.result) : null, error: row.error ? JSON.parse(row.error) : null };
}

export const getRequest = (db, id) => db.prepare('SELECT * FROM requests WHERE id = ?').get(id) ?? null;

export function createSend(db, { chat, text, quote = null, eventId = null, idempotencyKey = null, now }) {
  return withTx(db, () => {
    if (idempotencyKey) {
      const existing = db.prepare('SELECT * FROM requests WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) return existing;
    }
    const id = `req_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    db.prepare(`INSERT INTO requests (id, kind, idempotency_key, chat, text_hash, payload, state, event_id,
      created_at, updated_at) VALUES (?, 'send', ?, ?, ?, ?, 'queued', ?, ?, ?)`)
      .run(id, idempotencyKey, chat, textHash(text), JSON.stringify({ text, quote }), eventId, now, now);
    return getRequest(db, id);
  });
}

export function createHistoryRequest(db, { chat, limit, before = null, now }) {
  const id = `req_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  db.prepare(`INSERT INTO requests (id, kind, chat, payload, state, created_at, updated_at)
    VALUES (?, 'history', ?, ?, 'queued', ?, ?)`).run(id, chat, JSON.stringify({ limit, before }), now, now);
  return getRequest(db, id);
}

export function checkBurst(db, chat, now) {
  const live = "kind = 'send' AND state IN ('sent', 'sending')";
  const last = db.prepare(`SELECT max(updated_at) AS t FROM requests WHERE ${live} AND chat = ?`).get(chat).t;
  if (last !== null && now - last < BURST_CHAT_INTERVAL_MS) {
    return { ok: false, retryAfterMs: BURST_CHAT_INTERVAL_MS - (now - last) };
  }
  const recent = db.prepare(`SELECT updated_at FROM requests WHERE ${live} AND updated_at > ?
    ORDER BY updated_at`).all(now - BURST_WINDOW_MS);
  if (recent.length >= BURST_PER_MINUTE) {
    return { ok: false, retryAfterMs: recent[recent.length - BURST_PER_MINUTE].updated_at + BURST_WINDOW_MS - now };
  }
  return { ok: true };
}

export function finishRequest(db, id, state, { result, error } = {}, now) {
  db.prepare('UPDATE requests SET state = ?, result = ?, error = ?, updated_at = ? WHERE id = ?')
    .run(state, json(result), json(error), now, id);
}

// Oldest queued request. A send that fails the burst check is failed and the next one is tried.
// `kinds` limits the claim to those request kinds (others stay queued).
export function claimNextRequest(db, now, { kinds = null } = {}) {
  const only = kinds ? `AND kind IN (${kinds.map(() => '?').join(', ')})` : '';
  return withTx(db, () => {
    for (;;) {
      const row = db.prepare(`SELECT * FROM requests WHERE state = 'queued' ${only}
        ORDER BY created_at, rowid LIMIT 1`).get(...(kinds ?? []));
      if (!row) return null;
      if (row.kind !== 'send') return row;
      const burst = checkBurst(db, row.chat, now);
      if (burst.ok) {
        db.prepare("UPDATE requests SET state = 'sending', updated_at = ? WHERE id = ?").run(now, row.id);
        return getRequest(db, row.id);
      }
      finishRequest(db, row.id, 'failed', {
        result: { retry_after_ms: burst.retryAfterMs },
        error: { code: 'rate_limited', message: 'Sending too fast; retry later.', retryable: true },
      }, now);
    }
  });
}

export function markStaleSendingUnknown(db, now) {
  return withTx(db, () => {
    const ids = db.prepare("SELECT id FROM requests WHERE kind = 'send' AND state = 'sending'").all().map(r => r.id);
    db.prepare("UPDATE requests SET state = 'unknown', updated_at = ? WHERE kind = 'send' AND state = 'sending'").run(now);
    return ids;
  });
}

// ts is the echoed message's time in ms. `chat` is one chat id or a list (a phone chat and its
// linked LIDs). A message id already linked to a send is never linked to another one. When more
// than one send could own the echo, none is linked: an echo is proof for one send only.
export function correlateEcho(db, { chat, text, messageId, ts }) {
  const chats = Array.isArray(chat) ? chat : [chat];
  return withTx(db, () => {
    const owned = db.prepare(`SELECT 1 FROM requests WHERE kind = 'send' AND result IS NOT NULL
      AND json_extract(result, '$.message_id') = ?`).get(messageId);
    if (owned) return null;
    const rows = db.prepare(`SELECT id FROM requests WHERE kind = 'send' AND state IN ('sending', 'unknown')
      AND chat IN (${chats.map(() => '?').join(', ')}) AND text_hash = ? AND created_at <= ? AND created_at >= ?
      LIMIT 2`).all(...chats, textHash(text), ts + ECHO_WINDOW_MS, ts - ECHO_WINDOW_MS);
    if (rows.length !== 1) return null;
    const [row] = rows;
    db.prepare("UPDATE requests SET state = 'sent', result = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ message_id: messageId }), ts, row.id);
    return row.id;
  });
}
