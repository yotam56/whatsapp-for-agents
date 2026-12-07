// Coverage: the fresh-install baseline, catch-up on every (re)attach, the 30 s overlapping
// reconcile, and the decrypt timeout (spec 6.1).
import { DECRYPT_TIMEOUT_MS, OVERLAP_MS, SYNCING_FALLBACK_MS } from '../constants.js';
import { getMeta, setMeta, withTx } from '../store/db.js';
import { raiseFault } from '../store/faults.js';
import { recordMessage } from '../store/messages.js';
import { connectionSettled, connectionUp } from './health.js';
import { ingestMessage } from './ingest.js';

const SYNC_POLL_MS = 1000;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const iso = ms => new Date(ms).toISOString();
const metaNumber = (db, key) => {
  const value = getMeta(db, key);
  const n = value === null ? NaN : Number(value);
  return Number.isFinite(n) ? n : null;
};
const byTimestamp = (a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0);

// Waits until the connection is settled (connected and not syncing, connectionSettled).
// Returns 'settled' when it is; 'fallback' when the socket stayed up but syncing never cleared
// within 5 min; 'down' at once when the socket is down, detached or stalled (or the watcher is
// stopping). A 'down' pass is abandoned: the caller keeps the catch-up owed until it reconnects.
async function waitForSync(ctx, engine) {
  const sleep = ctx.sleep ?? defaultSleep;
  const deadline = ctx.clock.now() + SYNCING_FALLBACK_MS;
  for (;;) {
    if (ctx.stopping?.()) return 'down';
    let health = null;
    try { health = await engine.health(); } catch { health = null; }
    if (connectionSettled(health)) return 'settled';
    if (!connectionUp(health)) return 'down';
    if (ctx.clock.now() >= deadline) return 'fallback';
    await sleep(SYNC_POLL_MS);
  }
}

// On the first attach of a fresh install: record what the store holds as seen, without waking,
// and set baseline_at. After a 0.2 upgrade (baseline_owed set by the migration) the same pass runs
// once on the first attach, from the upgrade baseline_at, which it leaves unchanged.
// `skip(msg)` excludes messages the listener delivered live while the baseline ran: they are new,
// not install-time history, and are ingested normally afterwards.
export async function runBaseline(ctx, engine, { skip = () => false } = {}) {
  const { db, clock } = ctx;
  const baselineAt = metaNumber(db, 'baseline_at');
  const owed = getMeta(db, 'baseline_owed') !== null;
  if (baselineAt !== null && !owed) return { ok: true, ran: false };
  if (await waitForSync(ctx, engine) === 'down') return { ok: false, ran: false };
  const start = clock.now();
  // Older messages can never wake (baseline - skew rule), so the scan starts an overlap earlier.
  const since = Math.min(baselineAt ?? start, start) - OVERLAP_MS;
  const chats = await engine.listChats(since);
  for (const chat of chats) {
    const { messages } = await engine.loadMessages(chat.id, since);
    for (const msg of messages) if (!skip(msg)) recordMessage(db, msg, { now: clock.now(), wake: false });
  }
  withTx(db, () => {
    if (baselineAt === null) setMeta(db, 'baseline_at', start);
    db.prepare("DELETE FROM meta WHERE key = 'baseline_owed'").run();
    advanceCovered(db, start);
  });
  ctx.log?.({ level: 'info', event: 'baseline', chats: chats.length, upgrade: owed });
  return { ok: true, ran: true };
}

// Loads every active chat since `since` and ingests what is unrecorded in timestamp order.
// Returns { covered, gaps }: covered is false when a chat's load failed; gaps lists the chats whose
// messages could not be loaded back far enough. The caller raises the gaps only if the connection
// is still settled at the end of the pass: an incomplete load while offline is not a real gap.
async function scan(ctx, engine, { since, passStart, catchUp }) {
  const chats = (await engine.listChats(since)).filter(chat => !(chat.lastTs < since));
  const collected = [];
  const gaps = [];
  let covered = true;
  for (const chat of chats) {
    if (ctx.stopping?.()) return { covered: false, gaps: [] };
    let result;
    try {
      result = await engine.loadMessages(chat.id, since);
    } catch (error) {
      covered = false;
      ctx.log?.({ level: 'warn', event: 'load_failed', chat: chat.id, code: error?.code ?? 'load_failed' });
      continue;
    }
    collected.push(...result.messages);
    if (!result.complete) {
      const detail = { from: iso(since), to: iso(passStart) };
      if (Array.isArray(result.diag)) detail.load = result.diag; // why loading stopped short
      gaps.push({ chat: chat.id, from: since, detail });
    }
  }
  collected.sort(byTimestamp);
  for (const msg of collected) ingestMessage(ctx, msg, { catchUp });
  return { covered, gaps };
}

function raiseGaps(ctx, gaps) {
  for (const gap of gaps) {
    const { isNew } = raiseFault(ctx.db, 'coverage_gap', gap.chat, gap.detail, ctx.clock.now());
    if (isNew) ctx.log?.({ level: 'warn', event: 'fault', code: 'coverage_gap', key: gap.chat });
  }
}

// True when the pass may count: the watcher is running and the connection is still settled.
// Only then are the pass's gaps raised, and only those the listener does not already cover.
async function finishPass(ctx, engine, gaps, coveredBefore) {
  if (ctx.stopping?.()) return false;
  let health = null;
  try { health = await engine.health(); } catch { health = null; }
  if (!connectionSettled(health)) return false;
  raiseGaps(ctx, gaps.filter(gap => !listenerCovers(health, gap.from, coveredBefore)));
  return true;
}

// An incomplete load is not a gap when this process's listener has run without a break since a
// time already covered: earlier passes proved the window up to covered_until (or the window starts
// later), and every message from listenerSince on reached the listener. WhatsApp Web unloads the
// older messages of idle chats, so without this rule a quiet, healthy watcher raises gaps it can
// never clear.
function listenerCovers(health, from, coveredBefore) {
  const since = health?.listenerSince;
  if (typeof since !== 'number' || !Number.isFinite(since)) return false;
  return since <= Math.max(from, coveredBefore ?? -Infinity);
}

const advanceCovered = (db, value) => {
  const current = metaNumber(db, 'covered_until');
  if (current === null || value > current) setMeta(db, 'covered_until', value);
};

// After every (re)attach. `complete` is true when the pass advanced covered_until.
export async function runCatchUp(ctx, engine) {
  const { db, clock } = ctx;
  const coveredUntil = metaNumber(db, 'covered_until') ?? metaNumber(db, 'baseline_at');
  if (coveredUntil === null) return { complete: false };
  const wait = await waitForSync(ctx, engine);
  if (wait === 'down') return { complete: false };
  const synced = wait === 'settled';
  const passStart = clock.now();
  const { covered, gaps } = await scan(ctx, engine, { since: coveredUntil - OVERLAP_MS, passStart, catchUp: true });
  const complete = await finishPass(ctx, engine, gaps, metaNumber(db, 'covered_until')) && synced && covered;
  if (complete) {
    advanceCovered(db, passStart - OVERLAP_MS);
    setMeta(db, 'last_reconcile_at', passStart);
  }
  ctx.log?.({ level: 'info', event: 'catch_up', complete, synced });
  return { complete };
}

// Every 30 s: chats active within the overlap, their messages since now - overlap.
// It does not advance covered_until when more than the overlap passed since the previous pass
// (sleep, a stalled loop) or while the socket is not settled: anything older than the window
// could have been missed, so the caller owes a catch-up from covered_until instead.
export async function runReconcile(ctx, engine) {
  const { db, clock } = ctx;
  const passStart = clock.now();
  const coveredBefore = metaNumber(db, 'covered_until');
  const previous = metaNumber(db, 'last_reconcile_at');
  const gap = previous !== null && passStart - previous > OVERLAP_MS;
  const { covered, gaps } = await scan(ctx, engine, { since: passStart - OVERLAP_MS, passStart, catchUp: false });
  const complete = await finishPass(ctx, engine, gaps, coveredBefore) && covered && !gap;
  if (complete) {
    advanceCovered(db, passStart - OVERLAP_MS);
    setMeta(db, 'last_reconcile_at', passStart);
  }
  return { complete };
}

// A message still ciphertext 10 min after it was first seen is delivered once as unsupported.
export function expirePendingDecrypt(ctx) {
  const { db, clock } = ctx;
  const now = clock.now();
  const rows = db.prepare(`SELECT json FROM messages WHERE state = 'pending_decrypt' AND json IS NOT NULL
    AND observed_at <= ? ORDER BY ts, observed_at`).all(now - DECRYPT_TIMEOUT_MS);
  let woke = 0;
  for (const row of rows) {
    const msg = JSON.parse(row.json);
    const expired = { ...msg, type: 'unsupported', unsupported: { raw_type: 'ciphertext' }, raw_type: msg.raw_type ?? 'ciphertext' };
    const result = recordMessage(db, expired, { now, wake: true });
    if (result.event) woke++;
  }
  if (woke) ctx.dispatcher.kick();
  return { expired: rows.length, woke };
}
