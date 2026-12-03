// Faults and session state derived from engine health, and best-effort fault webhooks (spec 6.6).
import { readFileSync } from 'node:fs';
import { CONDITION_FAULT_AFTER_MS } from '../constants.js';
import { postWebhook } from '../delivery/webhook.js';
import { activeFaults, clearFault, faultsToPost, markPosted, markRecoveredPosted, raiseFault } from '../store/faults.js';

// The condition faults this module owns: raised and cleared from each health check.
export const HEALTH_CODES = new Set([
  'chrome_unreachable', 'whatsapp_tab_missing', 'multiple_whatsapp_tabs', 'logged_out', 'account_conflict',
  'account_restricted', 'version_deprecated', 'socket_disconnected', 'listener_unavailable',
]);

// Faults that stop the session from working (webhook_failing and attention items do not).
const FAILING = new Set([...HEALTH_CODES, 'database_error']);
FAILING.delete('logged_out');

const ACCOUNT_STATES = [
  [/^UNPAIRED/, 'logged_out'],
  [/^CONFLICT$/, 'account_conflict'],
  [/^(?:SMB_)?TOS_BLOCK$/, 'account_restricted'],
  [/^DEPRECATED_VERSION$/, 'version_deprecated'],
];

// health: engine.health() output. socketStalledMs: how long the watcher has seen socket.stalled.
export function deriveFaults(health, { socketStalledMs = 0 } = {}) {
  const faults = new Set();
  if (!health) return faults;
  if (health.chrome === 'unreachable') return faults.add('chrome_unreachable');
  if (health.tab === 'missing') return faults.add('whatsapp_tab_missing');
  if (health.tab === 'multiple') return faults.add('multiple_whatsapp_tabs');
  if (!health.attached) return faults;
  for (const [pattern, code] of ACCOUNT_STATES) {
    if (typeof health.state === 'string' && pattern.test(health.state)) faults.add(code);
  }
  if (faults.size) return faults; // the account state explains everything else
  if (health.store === false || health.listener !== 'store') faults.add('listener_unavailable');
  if (health.socket?.stalled && socketStalledMs > CONDITION_FAULT_AFTER_MS) faults.add('socket_disconnected');
  return faults;
}

// True when attached and the socket is up (possibly still syncing): no state reports it down or
// stalled. Unreadable socket fields (null, 'UNKNOWN') do not count against it.
export function connectionUp(health) {
  if (!health || !health.attached || health.socket?.stalled) return false;
  if (typeof health.state === 'string' && health.state !== 'CONNECTED') return false;
  const socketState = health.socket?.state;
  return !(typeof socketState === 'string' && socketState !== 'CONNECTED' && socketState !== 'UNKNOWN');
}

// True when the socket is up and WhatsApp Web is not syncing: only then can a coverage pass claim
// that what the store holds is complete (a reconnect burst may still be arriving). An unreadable
// syncing signal (null) counts as not syncing only while the socket positively reports CONNECTED.
export function connectionSettled(health) {
  if (!connectionUp(health) || health.syncing === true) return false;
  if (health.syncing === false) return true;
  return health.state === 'CONNECTED' || health.socket?.state === 'CONNECTED';
}

// 'STARTING' | 'SCAN_QR_CODE' | 'WORKING' | 'FAILED'. STOPPED is decided by status from the heartbeat.
export function deriveSession(health, faults, attached) {
  const codes = new Set(faults ?? []);
  if (codes.has('logged_out')) return 'SCAN_QR_CODE';
  for (const code of codes) if (FAILING.has(code)) return 'FAILED';
  if (!health || !attached || health.syncing === true || health.state !== 'CONNECTED' || health.listener !== 'store') {
    return 'STARTING';
  }
  return 'WORKING';
}

// Makes the active HEALTH_CODES faults equal `codes`: raises new ones, clears ended ones, and logs
// each change as one JSON line. Faults with other codes are left alone.
export function syncHealthFaults(ctx, codes, managed = HEALTH_CODES) {
  const { db, clock } = ctx;
  const now = clock.now();
  const active = new Set(activeFaults(db).filter(f => managed.has(f.code) && f.key === '').map(f => f.code));
  for (const code of codes) {
    if (!managed.has(code) || active.has(code)) continue;
    raiseFault(db, code, '', null, now);
    ctx.log?.({ level: 'warn', event: 'fault', code, key: '' });
  }
  for (const code of active) {
    if (codes.has(code)) continue;
    clearFault(db, code, '', now);
    ctx.log?.({ level: 'info', event: 'recovered', code, key: '' });
  }
}

let cachedVersion = null;
function packageVersion() {
  if (cachedVersion) return cachedVersion;
  try { cachedVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; }
  catch { cachedVersion = 'unknown'; }
  return cachedVersion;
}

const iso = ms => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
function parseDetail(detail) {
  if (detail === null || detail === undefined) return null;
  try { return JSON.parse(detail); } catch { return detail; }
}

// Posts due fault and recovered envelopes; a fault is marked posted only after a 2xx.
// ctx = { db, config, account, clock, fetch, log }. Never throws.
export async function publishFaults(ctx) {
  const { db, config, clock } = ctx;
  if (!config?.webhookUrl || !config?.webhookKey) return { posted: 0 };
  let due;
  try { due = faultsToPost(db, clock.now()); } catch (error) {
    ctx.log?.({ level: 'error', event: 'publish_failed', message: error?.message || String(error) });
    return { posted: 0 };
  }
  const webhook = { url: config.webhookUrl, key: config.webhookKey, version: config.version ?? packageVersion() };
  const envelope = (type, fault) => ({
    object: 'whatsapp_web', type, engine: 'whatsapp_web', account: ctx.account?.() ?? null, fault,
  });
  const items = [
    ...due.faults.map(f => ({ row: f, type: 'fault', mark: markPosted,
      fault: { id: f.id, reason: f.code, key: f.key, since: iso(f.since), detail: parseDetail(f.detail) } })),
    ...due.recovered.map(f => ({ row: f, type: 'recovered', mark: markRecoveredPosted,
      fault: { id: f.id, reason: f.code, key: f.key, since: iso(f.since), recovered_at: iso(f.cleared_at) } })),
  ];
  let posted = 0;
  for (const item of items) {
    const result = await postWebhook(webhook, envelope(item.type, item.fault), { fetch: ctx.fetch });
    if (!result.ok) {
      ctx.log?.({ level: 'warn', event: 'fault_post_failed', fault_id: item.row.id, error: result.error });
      continue;
    }
    try {
      item.mark(db, item.row.id, clock.now());
      posted++;
    } catch (error) {
      ctx.log?.({ level: 'error', event: 'publish_failed', message: error?.message || String(error) });
    }
  }
  return { posted };
}
