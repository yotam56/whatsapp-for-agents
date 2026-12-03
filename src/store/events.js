import { getMessage, eventFromRow } from './messages.js';

export function buildEvent(db, eventRow) {
  return eventFromRow(eventRow, getMessage(db, eventRow.message_key));
}

export function claimDue(db, now, limit, excludeIds = new Set()) {
  const exclude = [...excludeIds];
  const marks = exclude.map(() => '?').join(', ');
  return db.prepare(`
    SELECT * FROM events WHERE state = 'pending' AND next_attempt_at <= ?
    ${exclude.length ? `AND id NOT IN (${marks})` : ''}
    ORDER BY observed_at, rowid LIMIT ?`).all(now, ...exclude, limit);
}

// Records the first dispatch attempt; the latency stats measure it against observed_at.
export function markDispatched(db, id, now) {
  db.prepare('UPDATE events SET first_dispatch_at = COALESCE(first_dispatch_at, ?) WHERE id = ?').run(now, id);
}

export function markDelivered(db, id, now) {
  db.prepare(`UPDATE events SET state = 'delivered', delivered_at = ?,
    first_dispatch_at = COALESCE(first_dispatch_at, ?), failing_since = NULL WHERE id = ?`).run(now, now, id);
}

export function markFailed(db, id, now, { retryable, error, nextAttemptAt }) {
  db.prepare(`UPDATE events SET state = ?, attempts = attempts + 1, last_error = ?,
    next_attempt_at = ?, failing_since = COALESCE(failing_since, ?),
    first_dispatch_at = COALESCE(first_dispatch_at, ?) WHERE id = ?`)
    .run(retryable ? 'pending' : 'parked', error ?? null, retryable ? nextAttemptAt : now, now, now, id);
}

export function retryEvents(db, target, now) {
  const set = `UPDATE events SET state = 'pending', attempts = 0, next_attempt_at = ?,
    failing_since = NULL, last_error = NULL WHERE state = 'parked'`;
  const result = target.parked
    ? db.prepare(set).run(now)
    : db.prepare(`${set} AND id = ?`).run(now, target.id);
  return Number(result.changes);
}

export const undelivered = db =>
  db.prepare("SELECT * FROM events WHERE state != 'delivered' ORDER BY observed_at, rowid").all();

export const recentEvents = (db, n) =>
  db.prepare('SELECT * FROM events ORDER BY observed_at DESC, rowid DESC LIMIT ?').all(n);

export function outboxCounts(db, now = Date.now()) {
  const count = where => db.prepare(`SELECT count(*) AS n FROM events WHERE ${where}`).get().n;
  const oldest = db.prepare("SELECT min(observed_at) AS t FROM events WHERE state = 'pending'").get().t;
  return {
    pending: count("state = 'pending' AND attempts = 0"),
    retrying: count("state = 'pending' AND attempts > 0"),
    parked: count("state = 'parked'"),
    oldestPendingMs: oldest === null ? null : Math.max(0, now - oldest),
  };
}

// Nearest-rank percentiles of first_dispatch_at - observed_at for events observed at or after sinceMs.
export function latencyStats(db, sinceMs) {
  const values = db.prepare(`
    SELECT first_dispatch_at - observed_at AS ms FROM events
    WHERE first_dispatch_at IS NOT NULL AND observed_at >= ? ORDER BY ms`).all(sinceMs).map(row => row.ms);
  if (!values.length) return { p50: null, p95: null, p99: null, count: 0 };
  const at = p => values[Math.max(0, Math.ceil(p * values.length) - 1)];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), count: values.length };
}

// Deliveries that count as failing for webhook_failing: events being retried, and events parked by
// a 3xx/4xx response (a wrong key or URL parks everything). Parked events imported from 0.2,
// re-queued by retry, or parked before a later 2xx have failing_since NULL and do not count.
const FAILING = "failing_since IS NOT NULL AND (state = 'parked' OR (state = 'pending' AND attempts > 0))";

export const oldestFailingSince = db =>
  db.prepare(`SELECT min(failing_since) AS t FROM events WHERE ${FAILING}`).get().t;

// Detail for webhook_failing: the latest failing delivery's HTTP status (null for a network error
// or timeout) and how many parked events count as failing.
export function failingDetail(db) {
  const last = db.prepare(`SELECT last_error FROM events WHERE ${FAILING}
    ORDER BY failing_since DESC, rowid DESC LIMIT 1`).get()?.last_error ?? '';
  const status = /^HTTP (\d{3})$/.exec(last);
  const parked = db.prepare(`SELECT count(*) AS n FROM events WHERE ${FAILING} AND state = 'parked'`).get().n;
  return { last_status: status ? Number(status[1]) : null, parked: Number(parked) };
}

// After a 2xx: earlier parks stop counting as failing (they stay parked, for `retry`).
export function forgiveParked(db) {
  db.prepare("UPDATE events SET failing_since = NULL WHERE state = 'parked' AND failing_since IS NOT NULL").run();
}
