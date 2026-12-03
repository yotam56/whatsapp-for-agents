import { SKEW_MS, HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT, RETENTION_MS } from '../constants.js';
import { chatType, eventIdFor, isIgnoredChat, messageKey } from '../ids.js';
import { getMeta, withTx } from './db.js';

const WAKE_TYPES = new Set(['text', 'image', 'video', 'document', 'sticker', 'audio', 'voice']);

const isCiphertext = msg => msg.raw_type === 'ciphertext' || msg.unsupported?.raw_type === 'ciphertext';

export function canonicalChat(db, chatId) {
  if (typeof chatId === 'string' && chatId.endsWith('@lid')) {
    const row = db.prepare('SELECT pn FROM aliases WHERE lid = ?').get(chatId);
    if (row) return row.pn;
  }
  return chatId;
}

// Moves messages and events recorded under a LID chat to the phone chat.
export function rememberAlias(db, lid, pn, source = null) {
  withTx(db, () => {
    const known = db.prepare('SELECT pn FROM aliases WHERE lid = ?').get(lid);
    if (known) return;
    db.prepare('INSERT INTO aliases (lid, pn, source) VALUES (?, ?, ?)').run(lid, pn, source);
    for (const row of db.prepare('SELECT * FROM messages WHERE chat = ?').all(lid)) {
      const key = messageKey(pn, row.id);
      const exists = db.prepare('SELECT 1 FROM messages WHERE key = ?').get(key);
      if (exists) {
        db.prepare('DELETE FROM messages WHERE key = ?').run(row.key);
        db.prepare('DELETE FROM events WHERE message_key = ?').run(row.key);
        continue;
      }
      let json = row.json;
      if (json) {
        const msg = JSON.parse(json);
        if (msg.chat) msg.chat.id = pn;
        json = JSON.stringify(msg);
      }
      db.prepare('UPDATE messages SET key = ?, chat = ?, json = ? WHERE key = ?').run(key, pn, json, row.key);
      db.prepare('UPDATE events SET message_key = ?, chat = ? WHERE message_key = ?').run(key, pn, row.key);
    }
  });
}

export function getMessage(db, key) {
  const row = db.prepare('SELECT json FROM messages WHERE key = ?').get(key);
  return row?.json ? JSON.parse(row.json) : null;
}

export function history(db, chatId, { limit = HISTORY_DEFAULT_LIMIT, beforeTs = Infinity } = {}) {
  const n = Math.max(1, Math.min(HISTORY_MAX_LIMIT, Math.trunc(limit) || HISTORY_DEFAULT_LIMIT));
  const before = Number.isFinite(beforeTs) ? beforeTs : Number.MAX_SAFE_INTEGER;
  const rows = db.prepare(`
    SELECT json FROM messages WHERE chat = ? AND json IS NOT NULL AND ts < ?
    ORDER BY ts DESC, observed_at DESC LIMIT ?`).all(canonicalChat(db, chatId), before, n);
  return rows.reverse().map(row => JSON.parse(row.json));
}

// Spec 6.1 newness plus 6.2 wake rules. A message is new when it has no row yet, or is
// still waiting for decryption, and its timestamp is not older than the baseline minus skew.
// A message older than the retention is never new: its row may simply have been pruned.
export function shouldWake(db, msg, { now = Date.now() } = {}) {
  const chat = canonicalChat(db, msg.chat.id);
  if (chatType(chat) !== 'direct' || msg.from_me) return false;
  const typeOk = WAKE_TYPES.has(msg.type) || (msg.type === 'unsupported' && isCiphertext(msg));
  if (!typeOk) return false;
  const baseline = Number(getMeta(db, 'baseline_at'));
  if (!Number.isFinite(baseline) || !getMeta(db, 'baseline_at')) return false;
  const ts = Date.parse(msg.timestamp);
  if (!Number.isFinite(ts) || ts < baseline - SKEW_MS || ts < now - RETENTION_MS) return false;
  const row = db.prepare('SELECT state FROM messages WHERE key = ?').get(messageKey(chat, msg.id));
  return !row || row.state === 'pending_decrypt';
}

export function eventFromRow(eventRow, msg) {
  const chat = msg?.chat ?? { id: eventRow.chat, type: chatType(eventRow.chat), name: null };
  const { chat: _chat, ...message } = msg ?? { id: eventRow.message_key.split('\x1f')[1] };
  return {
    id: eventRow.id,
    chat,
    message,
    observed_at: new Date(eventRow.observed_at).toISOString(),
    catch_up: Boolean(eventRow.catch_up),
  };
}

export function recordMessage(db, input, { now, wake, catchUp = false }) {
  const chatId = canonicalChat(db, input.chat.id);
  if (isIgnoredChat(chatId)) return { stored: false, event: null };
  const msg = { ...input, chat: { ...input.chat, id: chatId } };
  const key = messageKey(chatId, msg.id);
  const ts = Date.parse(msg.timestamp);
  const pending = msg.type === 'ciphertext';

  return withTx(db, () => {
    const row = db.prepare('SELECT state, woke FROM messages WHERE key = ?').get(key);
    if (row && row.state === 'ok') return { stored: false, event: null };
    if (row && row.state === 'pending_decrypt' && pending) return { stored: false, event: null };

    const willWake = wake && shouldWake(db, msg, { now });
    const state = pending ? 'pending_decrypt' : 'ok';
    const json = JSON.stringify(msg);
    if (!row) {
      db.prepare(`INSERT INTO messages (key, chat, id, ts, from_me, type, state, json, observed_at, woke)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(key, chatId, msg.id, Number.isFinite(ts) ? ts : null, msg.from_me ? 1 : 0, msg.type, state,
          json, now, willWake ? 1 : 0);
    } else {
      // Upgrade a pending-decrypt or legacy row; a legacy row keeps woke=1.
      db.prepare('UPDATE messages SET ts = ?, from_me = ?, type = ?, state = ?, json = ?, woke = ? WHERE key = ?')
        .run(Number.isFinite(ts) ? ts : null, msg.from_me ? 1 : 0, msg.type, state, json,
          willWake ? 1 : row.woke, key);
    }
    if (!willWake) return { stored: true, event: null };
    const eventRow = {
      id: eventIdFor(key), message_key: key, chat: chatId, catch_up: catchUp ? 1 : 0,
      state: 'pending', attempts: 0, next_attempt_at: now, observed_at: now,
    };
    db.prepare(`INSERT OR IGNORE INTO events (id, message_key, chat, catch_up, state, attempts,
      next_attempt_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(eventRow.id, key, chatId, eventRow.catch_up, 'pending', 0, now, now);
    return { stored: true, event: eventFromRow(eventRow, msg) };
  });
}
