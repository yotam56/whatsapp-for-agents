// status: health, faults, outbox and recent events (spec 6.6). Exit 1 when any fault is active
// or the watcher is not alive. Parked events are reported prominently but do not change the exit
// code by themselves: spec 6.6 makes only faults and a dead watcher unhealthy. (The watcher raises
// webhook_failing 5 min after a delivery is parked by a 3xx/4xx, so a wrong key does turn it red.)
import { HEARTBEAT_ALIVE_MS } from '../constants.js';
import { getMeta } from '../store/db.js';
import { latencyStats, outboxCounts, recentEvents, undelivered } from '../store/events.js';
import { ATTENTION_CODES, activeFaults } from '../store/faults.js';
import { heartbeatAge, parse } from './shared.js';

const HOUR_MS = 60 * 60 * 1000;
const RECENT = 20;

const iso = ms => (Number.isFinite(Number(ms)) && ms !== null ? new Date(Number(ms)).toISOString() : null);
const metaIso = (db, key) => { const v = getMeta(db, key); return v === null ? null : iso(v); };
const metaJson = (db, key) => { try { return JSON.parse(getMeta(db, key)) ?? null; } catch { return null; } };
const maybeJson = text => { try { return JSON.parse(text); } catch { return text; } };

export async function run({ args, db, now }) {
  parse(args, {}, { name: 'status' });
  const at = now();
  const age = heartbeatAge(db, at);
  const alive = age !== null && age < HEARTBEAT_ALIVE_MS;
  const snap = metaJson(db, 'health') ?? {};
  const live = key => (alive ? snap[key] ?? null : null);

  const faults = activeFaults(db).map(f => ({
    id: f.id, code: f.code, key: f.key || null, since: iso(f.since),
    detail: f.detail === null ? null : maybeJson(f.detail),
    needs_resolve: ATTENTION_CODES.has(f.code),
  }));

  const ids = new Set();
  const rows = [...recentEvents(db, RECENT), ...undelivered(db)].filter(r => !ids.has(r.id) && ids.add(r.id));
  rows.sort((a, b) => a.observed_at - b.observed_at);
  const reply = db.prepare("SELECT min(updated_at) AS t FROM requests WHERE kind = 'send' AND state = 'sent' AND event_id = ?");
  const events = rows.map(r => {
    const repliedAt = reply.get(r.id).t;
    return {
      id: r.id, state: r.state, chat: r.chat, catch_up: Boolean(r.catch_up), attempts: r.attempts,
      observed_at: iso(r.observed_at), last_error: r.last_error,
      observed_to_dispatch_ms: r.first_dispatch_at === null ? null : r.first_dispatch_at - r.observed_at,
      observed_to_reply_ms: repliedAt === null ? null : repliedAt - r.observed_at,
    };
  });

  const counts = outboxCounts(db, at);
  const parkedIds = db.prepare("SELECT id FROM events WHERE state = 'parked' ORDER BY observed_at, rowid").all().map(r => r.id);
  const warnings = [];
  if (parkedIds.length) {
    warnings.push(`${parkedIds.length} event(s) parked and will not be retried on their own. ` +
      'Check the webhook URL and key, then run `retry --parked`.');
  }

  const output = {
    session: alive ? snap.session ?? 'STARTING' : 'STOPPED',
    engine: 'whatsapp_web',
    account: metaJson(db, 'account') ?? snap.account ?? null,
    watcherAlive: alive,
    heartbeatAgeMs: age,
    faults,
    lastMessageAt: metaIso(db, 'last_message_at'),
    lastReconcileAt: metaIso(db, 'last_reconcile_at'),
    coveredUntil: metaIso(db, 'covered_until'),
    chrome: live('chrome'),
    login: live('login'),
    socket: live('socket'),
    listener: live('listener'),
    version: snap.version ?? null,
    outbox: { pending: counts.pending, retrying: counts.retrying, parked: counts.parked,
      oldestPendingAgeMs: counts.oldestPendingMs },
    parked: { count: parkedIds.length, ids: parkedIds },
    events,
    latency: latencyStats(db, at - HOUR_MS),
  };
  if (warnings.length) output.warnings = warnings;
  return { output, exitCode: faults.length || !alive ? 1 : 0 };
}
