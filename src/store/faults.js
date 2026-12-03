import { randomUUID } from 'node:crypto';
import { CONDITION_FAULT_AFTER_MS, CONDITION_REPOST_MS } from '../constants.js';
import { withTx } from './db.js';

// Cleared only by `resolve` (or, for send_unknown, by echo correlation); all others self-clear.
export const ATTENTION_CODES = new Set(['coverage_gap', 'send_unknown']);

const detailJson = detail => (detail === null || detail === undefined ? null
  : typeof detail === 'string' ? detail : JSON.stringify(detail));

export function raiseFault(db, code, key = '', detail = null, now) {
  return withTx(db, () => {
    const active = db.prepare('SELECT id FROM faults WHERE code = ? AND key = ? AND cleared_at IS NULL').get(code, key);
    if (active) return { id: active.id, isNew: false };
    const id = `flt_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    db.prepare('INSERT INTO faults (id, code, key, detail, since) VALUES (?, ?, ?, ?, ?)')
      .run(id, code, key, detailJson(detail), now);
    return { id, isNew: true };
  });
}

// Returns true when an active fault was cleared.
export function clearFault(db, code, key = '', now) {
  return Number(db.prepare('UPDATE faults SET cleared_at = ? WHERE code = ? AND key = ? AND cleared_at IS NULL')
    .run(now, code, key).changes) > 0;
}

export function resolveFault(db, id, now) {
  const row = db.prepare('SELECT code, resolved_at FROM faults WHERE id = ?').get(id);
  if (!row || !ATTENTION_CODES.has(row.code) || row.resolved_at !== null) return false;
  db.prepare('UPDATE faults SET resolved_at = ?, cleared_at = COALESCE(cleared_at, ?) WHERE id = ?').run(now, now, id);
  return true;
}

export const activeFaults = db =>
  db.prepare('SELECT * FROM faults WHERE cleared_at IS NULL ORDER BY since, rowid').all();

export const markPosted = (db, id, now) =>
  void db.prepare('UPDATE faults SET last_posted_at = ? WHERE id = ?').run(now, id);

export const markRecoveredPosted = (db, id, now) =>
  void db.prepare('UPDATE faults SET recovered_posted_at = ? WHERE id = ?').run(now, id);

export function faultsToPost(db, now) {
  const faults = activeFaults(db).filter(f => {
    if (ATTENTION_CODES.has(f.code)) return f.last_posted_at === null;
    return f.last_posted_at === null
      ? f.since <= now - CONDITION_FAULT_AFTER_MS
      : f.last_posted_at <= now - CONDITION_REPOST_MS;
  });
  const recovered = db.prepare(`SELECT * FROM faults WHERE cleared_at IS NOT NULL
    AND last_posted_at IS NOT NULL AND recovered_posted_at IS NULL ORDER BY cleared_at, rowid`).all();
  return { faults, recovered };
}
