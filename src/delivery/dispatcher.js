import { readFileSync } from 'node:fs';
import { PARALLEL_DELIVERIES, WEBHOOK_FAILING_AFTER_MS } from '../constants.js';
import {
  buildEvent, claimDue, failingDetail, forgiveParked, markDelivered, markDispatched, markFailed, oldestFailingSince,
} from '../store/events.js';
import { clearFault, raiseFault } from '../store/faults.js';
import { backoffMs, postWebhook } from './webhook.js';

const FAULT = 'webhook_failing';

function packageVersion() {
  try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; }
  catch { return 'unknown'; }
}

// log receives a string for delivery progress, or an object (one JSON log entry) for the
// webhook_failing fault and its recovery. Neither ever carries the key or message text.
export function createDispatcher({ db, config, account, clock, fetch, log = () => {}, random = Math.random }) {
  const version = config.version ?? packageVersion();
  const inFlight = new Set();
  const running = new Set();

  // Never throws: used for bookkeeping that must not undo a delivery.
  function safe(label, fn) {
    try { return fn(); } catch (error) {
      try { log(`${label} failed: ${error?.message || error}`); } catch { /* logging must not throw */ }
      return undefined;
    }
  }

  // The single place that raises or clears webhook_failing, driven by oldestFailingSince (retrying
  // events and events parked by a 3xx/4xx). Raising is idempotent (the same active row is kept), so
  // a success never causes clear/re-raise churn. A 2xx first stops earlier parks counting.
  function syncFault({ afterSuccess = false } = {}) {
    const now = clock.now();
    if (afterSuccess) forgiveParked(db);
    const since = oldestFailingSince(db);
    const overdue = since !== null && since !== undefined && since <= now - WEBHOOK_FAILING_AFTER_MS;
    if (overdue) {
      const detail = { since, ...failingDetail(db) };
      if (raiseFault(db, FAULT, '', detail, now).isNew) {
        safe('log', () => log({ level: 'warn', event: 'fault', code: FAULT, key: '', since: new Date(since).toISOString(),
          last_status: detail.last_status, parked: detail.parked }));
      }
    } else if (afterSuccess && clearFault(db, FAULT, '', now)) {
      safe('log', () => log({ level: 'info', event: 'recovered', code: FAULT, key: '' }));
    }
  }

  async function deliver(row) {
    const now = () => clock.now();
    const attempt = row.attempts + 1;
    let result;
    try {
      const event = buildEvent(db, row);
      markDispatched(db, row.id, now());
      const envelope = { object: 'whatsapp_web', type: 'message', engine: 'whatsapp_web', account: account(), event };
      result = await postWebhook({ url: config.webhookUrl, key: config.webhookKey, version }, envelope,
        { eventId: row.id, attempt, fetch });
    } catch (error) {
      result = { ok: false, retryable: true, error: String(error?.message || error) };
    }
    // Record the outcome. A failure here must never turn a delivered event back into a pending one.
    safe(`recording outcome for ${row.id}`, () => {
      if (result.ok) markDelivered(db, row.id, now());
      else markFailed(db, row.id, now(), {
        retryable: result.retryable, error: result.error, nextAttemptAt: now() + backoffMs(attempt, random),
      });
    });
    if (result.ok) {
      safe('fault check', () => syncFault({ afterSuccess: true }));
      safe('log', () => log(`delivered ${row.id} (attempt ${attempt})`));
    } else {
      safe('log', () => log(`${result.retryable ? 'will retry' : 'parked'} ${row.id}: ${result.error}`));
    }
  }

  // Starts as many due events as there are free slots. Synchronous up to the fetch call.
  function launchNow() {
    const free = PARALLEL_DELIVERIES - inFlight.size;
    if (free <= 0) return;
    for (const row of claimDue(db, clock.now(), free, inFlight)) {
      inFlight.add(row.id);
      const promise = deliver(row).finally(() => {
        inFlight.delete(row.id);
        running.delete(promise);
        launch();
      });
      running.add(promise);
    }
  }

  // Transient database errors are logged; the next tick tries again.
  function launch() { safe('dispatch', launchNow); }

  function kick() { launch(); }

  function tick() {
    launch();
    safe('fault check', () => syncFault());
  }

  async function idle() {
    while (running.size) await Promise.allSettled([...running]);
  }

  return { kick, tick, idle };
}
