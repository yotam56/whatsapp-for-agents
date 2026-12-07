// runWatcher: the one long-running process. It owns the engine session, ingests messages, keeps
// coverage, executes requests, publishes faults and writes the heartbeat and status snapshot that
// the CLI reads (spec 5, 6.6, 8).
//
// Loops: requests every 100 ms; heartbeat, lock refresh, dispatcher tick and fault publish every
// 1 s; health, (re)attach, health faults and the status snapshot every 5 s; reconcile (or a
// pending catch-up) and decrypt expiry every 30 s; prune daily. Each loop runs on its own async
// path, so a slow send never blocks ingest, the heartbeat or coverage.
import {
  CONDITION_FAULT_AFTER_MS, DRAIN_MS, HEARTBEAT_INTERVAL_MS, RECONCILE_INTERVAL_MS, RETENTION_MS, WATCHDOG_MS,
} from '../constants.js';
import { createDispatcher } from '../delivery/dispatcher.js';
import { getMeta, setMeta, withTx } from '../store/db.js';
import { activeFaults, clearFault, raiseFault } from '../store/faults.js';
import { getRequest, markStaleSendingUnknown } from '../store/requests.js';
import { processRequests } from './actions.js';
import { HEALTH_CODES, connectionSettled, connectionUp, deriveFaults, deriveSession, publishFaults, syncHealthFaults } from './health.js';
import { ingestMessage } from './ingest.js';
import { acquireLock, refreshLock, releaseLock } from './lock.js';
import { expirePendingDecrypt, runBaseline, runCatchUp, runReconcile } from './reconcile.js';
import { startWatchdog } from './watchdog.js';

const REQUEST_INTERVAL_MS = 100;
const HEALTH_INTERVAL_MS = 5000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BUFFER_MAX = 10_000; // live messages held while the fresh-install baseline runs
const STEP_LOG_EVERY_MS = 60_000; // a repeating step failure is logged at most once a minute

export const realScheduler = {
  every(ms, fn) { const t = setInterval(fn, ms); return () => clearInterval(t); },
  after(ms, fn) { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
};

// One JSON line per entry on stderr. Entries never carry message text or the webhook key.
export function stderrLog(entry) {
  const body = typeof entry === 'string' ? { level: 'info', message: entry } : entry;
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), ...body })}\n`);
}

export function isDatabaseError(error) {
  return error?.code === 'ERR_SQLITE_ERROR' || typeof error?.errcode === 'number'
    || /\bSQLITE_|database is locked|database disk image/i.test(error?.message ?? '');
}

// Delivered events, recorded messages and finished requests older than 30 days. Pending and parked
// events, messages they reference, unresolved sends and open or unreported faults are kept.
export function pruneStore(db, now) {
  const cutoff = now - RETENTION_MS;
  return withTx(db, () => ({
    events: Number(db.prepare("DELETE FROM events WHERE state = 'delivered' AND delivered_at < ?").run(cutoff).changes),
    messages: Number(db.prepare(`DELETE FROM messages WHERE state = 'ok' AND observed_at < ?
      AND NOT EXISTS (SELECT 1 FROM events WHERE events.message_key = messages.key)`).run(cutoff).changes),
    requests: Number(db.prepare(`DELETE FROM requests WHERE state IN ('sent', 'failed', 'done')
      AND updated_at < ?`).run(cutoff).changes),
    faults: Number(db.prepare(`DELETE FROM faults WHERE cleared_at IS NOT NULL AND cleared_at < ?
      AND (last_posted_at IS NULL OR recovered_posted_at IS NOT NULL)`).run(cutoff).changes),
  }));
}

/**
 * Runs until `signal` aborts. Resolves to the exit code: 130 when aborted with reason 'SIGINT',
 * 143 for any other reason (normally 'SIGTERM'), 1 if the single-watcher lease was lost.
 * Rejects with BridgeError('watcher_already_running') when another watcher holds the lease.
 *
 * signal: an AbortSignal; `watch` wires SIGINT/SIGTERM to `controller.abort('SIGINT' | 'SIGTERM')`.
 * scheduler: { every(ms, fn) -> cancel, after(ms, fn) -> cancel } (real timers by default).
 * watchdog: options for startWatchdog, or false to run without one.
 */
export async function runWatcher({
  config, engine, db, signal,
  clock = { now: () => Date.now() },
  log = stderrLog,
  fetch,
  scheduler = realScheduler,
  watchdog: watchdogOptions = {},
  pid = process.pid,
  isAlive,
} = {}) {
  const lockToken = acquireLock(db, pid, clock.now(), isAlive ? { isAlive } : {});

  const safeLog = entry => { try { log(entry); } catch { /* logging must never stop the watcher */ } };

  let stopping = false;
  let exitCode = 143;
  let resolveStop;
  const stopped = new Promise(resolve => { resolveStop = resolve; });
  const requestStop = code => {
    if (stopping) return;
    stopping = true;
    exitCode = code;
    resolveStop();
  };

  // --- failures: logged (rate limited), and database errors tracked for database_error ---
  const lastStepLog = new Map();
  let dbFailingSince = null;
  let dbErrorSinceBeat = false;
  let dbFaultRaised = false;
  let dbFaultLogged = false;

  function noteError(step, error) {
    const now = clock.now();
    const database = isDatabaseError(error);
    if (database) {
      dbFailingSince ??= now;
      dbErrorSinceBeat = true;
    }
    const key = `${step}:${error?.code ?? ''}`;
    const last = lastStepLog.get(key);
    if (last !== undefined && now - last < STEP_LOG_EVERY_MS) return;
    lastStepLog.set(key, now);
    safeLog({ level: 'error', event: 'step_failed', step, database, code: error?.code ?? null,
      message: error?.message || String(error) });
  }
  const guard = (step, fn) => {
    try { return fn(); } catch (error) { noteError(step, error); return undefined; }
  };
  const guardAsync = async (step, fn) => {
    try { return await fn(); } catch (error) { noteError(step, error); return undefined; }
  };
  // A database_error left open by a previous run is ours to clear on the first healthy heartbeat.
  dbFaultRaised = Boolean(guard('database fault', () => activeFaults(db).some(f => f.code === 'database_error')));
  dbFaultLogged = dbFaultRaised;

  // Sleeps used by catch-up's sync wait; all are woken at shutdown so nothing lingers.
  const sleepers = new Set();
  const sleep = ms => new Promise(resolve => {
    const entry = { resolve, cancel: null };
    entry.cancel = scheduler.after(ms, () => { sleepers.delete(entry); resolve(); });
    sleepers.add(entry);
  });

  // --- shared context for the watcher modules ---
  let account = guard('account', () => JSON.parse(getMeta(db, 'account') ?? 'null')) ?? null;
  const accountOf = () => account ?? { id: null, phone: null };
  const dispatcher = createDispatcher({
    db, config, account: accountOf, clock, fetch,
    log: entry => safeLog(typeof entry === 'string' ? { level: 'info', event: 'delivery', message: entry } : entry),
  });
  const ctx = { db, dispatcher, clock, log: safeLog, config, account: accountOf, fetch, sleep,
    stopping: () => stopping, ready: () => ready };

  // --- startup: a send left `sending` by a previous run may or may not have happened ---
  guard('stale sends', () => {
    const now = clock.now();
    // Each send becomes unknown together with its send_unknown fault, or neither changes.
    const ids = withTx(db, () => {
      const stale = markStaleSendingUnknown(db, now);
      for (const id of stale) raiseFault(db, 'send_unknown', id, { request_id: id, chat: getRequest(db, id)?.chat ?? null }, now);
      return stale;
    });
    for (const id of ids) safeLog({ level: 'warn', event: 'fault', code: 'send_unknown', key: id, reason: 'restart' });
  });
  guard('heartbeat', () => setMeta(db, 'heartbeat_at', clock.now()));
  guard('prune', () => pruneStore(db, clock.now()));
  const watchdog = watchdogOptions === false ? null
    : startWatchdog({ timeoutMs: WATCHDOG_MS, ...watchdogOptions });
  safeLog({ level: 'info', event: 'watcher_started', pid });

  // --- engine state ---
  // Not ready until the baseline has run: on a fresh install, or once after a 0.2 upgrade.
  let ready = Boolean(guard('baseline check', () => getMeta(db, 'baseline_at') && getMeta(db, 'baseline_owed') === null));
  let buffer = [];
  const buffered = new Set(); // chat id + message id of each held message
  const liveKey = msg => `${msg.chat?.id}\x1f${msg.id}`;
  let attached = false;
  let listenerOk = false;
  let socketUp = false; // from the last health check: coverage passes run only while it holds
  let needCatchUp = true;
  let stalledSince = null;
  let requestRun = null;
  let healthRun = null;
  let coverageRun = null;
  let publishRun = null;

  const unsubscribe = engine.onMessage(msg => {
    if (!ready) {
      if (buffer.length < BUFFER_MAX) { buffer.push(msg); buffered.add(liveKey(msg)); }
      return;
    }
    guard('ingest', () => ingestMessage(ctx, msg, { catchUp: false }));
  });

  // --- coverage lane: baseline, catch-up and reconcile never overlap ---
  function startCoverage(kind) {
    if (coverageRun || stopping) return;
    coverageRun = (async () => {
      if (!ready) {
        const skip = msg => buffered.has(liveKey(msg));
        const baseline = await guardAsync('baseline', () => runBaseline(ctx, engine, { skip }));
        if (!baseline?.ok) return;
        ready = true;
        const held = buffer;
        buffer = [];
        buffered.clear();
        for (const msg of held) guard('ingest', () => ingestMessage(ctx, msg, { catchUp: false }));
      }
      if (needCatchUp) {
        needCatchUp = false; // a detach during the pass sets it again
        const result = await guardAsync('catch-up', () => runCatchUp(ctx, engine));
        if (!result?.complete) needCatchUp = true;
      } else if (kind === 'reconcile') {
        const result = await guardAsync('reconcile', () => runReconcile(ctx, engine));
        // covered_until did not advance: the next pass catches up from it instead.
        if (!result?.complete) needCatchUp = true;
      }
    })().catch(error => noteError('coverage', error)).finally(() => { coverageRun = null; });
  }

  // --- health lane ---
  function writeSnapshot(session, health, faults) {
    const socket = health?.socket
      ? { state: health.socket.state ?? null, stalled: Boolean(health.socket.stalled), reconnect: health.socket.reconnect ?? null }
      : null;
    const snapshot = {
      updatedAt: clock.now(),
      pid,
      session,
      engine: 'whatsapp_web',
      account,
      chrome: health?.chrome ?? 'unknown',
      tab: health?.tab ?? 'unknown',
      attached,
      login: faults.has('logged_out') ? 'qr' : health?.state === 'CONNECTED' ? 'logged_in' : 'unknown',
      socket,
      listener: health?.listener ?? 'unavailable',
      version: health?.version ?? null,
      syncing: health?.syncing ?? null,
      caughtUp: !needCatchUp,
      faults: [...faults].sort(),
    };
    guard('snapshot', () => setMeta(db, 'health', JSON.stringify(snapshot)));
  }

  async function checkHealth() {
    let health = await guardAsync('health', () => engine.health());
    let attachFault = null;
    if (health && health.chrome === 'ok' && health.tab === 'ok' && !health.attached && !stopping) {
      const result = await guardAsync('attach', () => engine.attach());
      if (result?.ok) {
        safeLog({ level: 'info', event: 'attached' });
        needCatchUp = true;
        health = (await guardAsync('health', () => engine.health())) ?? health;
      } else if (result?.fault) {
        attachFault = result.fault;
      }
    }
    if (health?.chrome === 'unreachable' && typeof engine.ensureChrome === 'function') {
      const launch = await guardAsync('ensure chrome', () => engine.ensureChrome());
      if (launch?.launched) safeLog({ level: 'info', event: 'chrome_launched', attempts: launch.attempts });
    }
    if (stopping) return;
    attached = Boolean(health?.attached);
    const nowListenerOk = attached && health.listener === 'store';
    // Coverage is not claimed while detached, without the listener, or while the socket is down
    // or syncing (a reconnect burst carries old timestamps); catch up once it is back.
    if (!nowListenerOk || !listenerOk || !connectionSettled(health)) needCatchUp = true;
    listenerOk = nowListenerOk;
    socketUp = connectionUp(health);
    if (health?.account?.id && health.account.id !== account?.id) {
      account = { id: health.account.id, phone: health.account.phone ?? null };
      guard('account', () => setMeta(db, 'account', JSON.stringify(account)));
    }
    if (health?.socket?.stalled) stalledSince ??= clock.now();
    else stalledSince = null;

    const faults = deriveFaults(health, { socketStalledMs: stalledSince === null ? 0 : clock.now() - stalledSince });
    if (attachFault && HEALTH_CODES.has(attachFault)) faults.add(attachFault);
    if (health) guard('faults', () => syncHealthFaults(ctx, faults));
    if (dbFaultRaised) faults.add('database_error');
    writeSnapshot(deriveSession(health, faults, attached), health, faults);
    // A catch-up stays owed while the socket is down; it starts once the socket is back (and waits
    // there for syncing to end). Starting passes while offline would only raise false gaps.
    if (listenerOk && socketUp && needCatchUp) startCoverage('catch-up');
  }

  // --- heartbeat lane: liveness, the lease, delivery retries, fault reports, database health ---
  function heartbeat() {
    watchdog?.beat();
    const now = clock.now();
    let wrote = false;
    try {
      const ours = withTx(db, () => {
        setMeta(db, 'heartbeat_at', now);
        return refreshLock(db, lockToken, now);
      });
      wrote = true;
      if (!ours) {
        safeLog({ level: 'error', event: 'lock_lost', message: 'Another watcher took the lease; stopping.' });
        requestStop(1);
        return;
      }
    } catch (error) {
      noteError('heartbeat', error);
    }
    if (wrote && !dbErrorSinceBeat) {
      dbFailingSince = null;
      if (dbFaultRaised) {
        guard('database fault', () => {
          clearFault(db, 'database_error', '', now);
          dbFaultRaised = false;
          dbFaultLogged = false;
          safeLog({ level: 'info', event: 'recovered', code: 'database_error', key: '' });
        });
      }
    }
    dbErrorSinceBeat = false;
    if (dbFailingSince !== null && now - dbFailingSince > CONDITION_FAULT_AFTER_MS && !dbFaultRaised) {
      if (!dbFaultLogged) {
        dbFaultLogged = true;
        safeLog({ level: 'error', event: 'fault', code: 'database_error', key: '', since: new Date(dbFailingSince).toISOString() });
      }
      try {
        raiseFault(db, 'database_error', '', { since: dbFailingSince }, now);
        dbFaultRaised = true;
      } catch { /* the database is down; stderr above is the authoritative report */ }
    }
    guard('dispatch', () => dispatcher.tick());
    if (!publishRun) publishRun = publishFaults(ctx).catch(error => noteError('publish', error)).finally(() => { publishRun = null; });
  }

  function pumpRequests() {
    if (requestRun || stopping) return;
    requestRun = guardAsync('requests', () => processRequests(ctx, engine)).finally(() => { requestRun = null; });
  }

  function healthTick() {
    if (healthRun || stopping) return;
    healthRun = checkHealth().catch(error => noteError('health', error)).finally(() => { healthRun = null; });
  }

  function reconcileTick() {
    guard('decrypt expiry', () => expirePendingDecrypt(ctx));
    if (listenerOk && socketUp) startCoverage('reconcile');
  }

  const cancels = [
    scheduler.every(REQUEST_INTERVAL_MS, pumpRequests),
    scheduler.every(HEARTBEAT_INTERVAL_MS, heartbeat),
    scheduler.every(HEALTH_INTERVAL_MS, healthTick),
    scheduler.every(RECONCILE_INTERVAL_MS, reconcileTick),
    scheduler.every(PRUNE_INTERVAL_MS, () => guard('prune', () => pruneStore(db, clock.now()))),
  ];
  const onAbort = () => requestStop(signal?.reason === 'SIGINT' ? 130 : 143);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  healthTick();

  await stopped;

  // --- shutdown: stop the loops, drain in-flight work for up to 10 s, release the lease ---
  for (const cancel of cancels) cancel();
  signal?.removeEventListener('abort', onAbort);
  safeLog({ level: 'info', event: 'watcher_stopping', exit_code: exitCode });
  for (const entry of sleepers) { entry.cancel(); entry.resolve(); }
  sleepers.clear();
  let cancelDrain = () => {};
  const timeout = new Promise(resolve => { cancelDrain = scheduler.after(DRAIN_MS, resolve); });
  const work = [requestRun, coverageRun, healthRun, publishRun, dispatcher.idle()].filter(Boolean);
  await Promise.race([Promise.allSettled(work), timeout]);
  cancelDrain();
  unsubscribe();
  attached = false;
  writeSnapshot('STOPPED', null, new Set());
  // A stopped watcher is not alive: without this, status and doctor would trust the last
  // heartbeat for up to 10 s after a clean stop.
  guard('clear heartbeat', () => db.prepare("DELETE FROM meta WHERE key = 'heartbeat_at'").run());
  guard('release lock', () => releaseLock(db, lockToken));
  await watchdog?.stop();
  try { engine.close(); } catch { /* already closed */ }
  safeLog({ level: 'info', event: 'watcher_stopped', exit_code: exitCode });
  return exitCode;
}
