// Coverage: the fresh-install baseline, catch-up on every (re)attach, the 30 s overlapping
// reconcile, and the decrypt timeout (spec 6.1).
import { DECRYPT_TIMEOUT_MS, OVERLAP_MS, SYNCING_FALLBACK_MS } from '../constants.js';
import { getMeta, setMeta } from '../store/db.js';
import { raiseFault } from '../store/faults.js';
import { recordMessage } from '../store/messages.js';
import { connectionSettled } from './health.js';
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

// Waits until WhatsApp Web has left its syncing state (offline delivery finished), or 5 min.
// Returns true when the signal came, false on the fallback.
async function waitForSync(ctx, engine) {
  const sleep = ctx.sleep ?? defaultSleep;
  const deadline = ctx.clock.now() + SYNCING_FALLBACK_MS;
  for (;;) {
    if (ctx.stopping?.()) return false;
    let health = null;
    try { health = await engine.health(); } catch { health = null; }
    if (health?.syncing === false) return true;
    if (ctx.clock.now() >= deadline) return false;
    await sleep(SYNC_POLL_MS);
  }
}

// On the first attach of a fresh install: record what the store holds as seen, without waking.
// `skip(msg)` excludes messages the listener delivered live while the baseline ran: they are new,
// not install-time history, and are ingested normally afterwards.
export async function runBaseline(ctx, engine, { skip = () => false } = {}) {
  const { db, clock } = ctx;
  if (getMeta(db, 'baseline_at')) return { ok: true, ran: false };
  await waitForSync(ctx, engine);
  const start = clock.now();
  const since = start - OVERLAP_MS; // older messages can never wake (baseline - skew rule)
  const chats = await engine.listChats(since);
  for (const chat of chats) {
    const { messages } = await engine.loadMessages(chat.id, since);
    for (const msg of messages) if (!skip(msg)) recordMessage(db, msg, { now: clock.now(), wake: false });
  }
  setMeta(db, 'baseline_at', start);
  setMeta(db, 'covered_until', start);
  ctx.log?.({ level: 'info', event: 'baseline', chats: chats.length });
  return { ok: true, ran: true };
}

// Loads every active chat since `since`, ingests what is unrecorded in timestamp order, and
// raises coverage_gap for a chat whose messages cannot be loaded back far enough.
// Returns whether every chat was either covered or has an open coverage_gap.
async function scan(ctx, engine, { since, passStart, catchUp }) {
  const chats = (await engine.listChats(since)).filter(chat => !(chat.lastTs < since));
  const collected = [];
  let covered = true;
  for (const chat of chats) {
    if (ctx.stopping?.()) return false;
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
      const { isNew } = raiseFault(ctx.db, 'coverage_gap', chat.id, { from: iso(since), to: iso(passStart) }, ctx.clock.now());
      if (isNew) ctx.log?.({ level: 'warn', event: 'fault', code: 'coverage_gap', key: chat.id });
    }
  }
  collected.sort(byTimestamp);
  for (const msg of collected) ingestMessage(ctx, msg, { catchUp });
  return covered;
}

async function settledNow(engine) {
  try { return connectionSettled(await engine.health()); } catch { return false; }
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
  const synced = await waitForSync(ctx, engine);
  const passStart = clock.now();
  const covered = await scan(ctx, engine, { since: coveredUntil - OVERLAP_MS, passStart, catchUp: true });
  const complete = synced && covered && !ctx.stopping?.() && await settledNow(engine);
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
  const previous = metaNumber(db, 'last_reconcile_at');
  const gap = previous !== null && passStart - previous > OVERLAP_MS;
  const covered = await scan(ctx, engine, { since: passStart - OVERLAP_MS, passStart, catchUp: false });
  const complete = covered && !gap && !ctx.stopping?.() && await settledNow(engine);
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
