import { readFileSync } from 'node:fs';
import { PARALLEL_DELIVERIES, WEBHOOK_FAILING_AFTER_MS } from '../constants.js';
import { buildEvent, claimDue, markDelivered, markDispatched, markFailed, oldestFailingSince } from '../store/events.js';
import { clearFault, raiseFault } from '../store/faults.js';
import { backoffMs, postWebhook } from './webhook.js';

const FAULT = 'webhook_failing';

function packageVersion() {
  try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; }
  catch { return 'unknown'; }
}

export function createDispatcher({ db, config, account, clock, fetch = globalThis.fetch, log = () => {}, random = Math.random }) {
  const version = config.version ?? packageVersion();
  const inFlight = new Set();
  const running = new Set();

  async function deliver(row) {
    const now = () => clock.now();
    const attempt = row.attempts + 1;
    try {
      const event = buildEvent(db, row);
      markDispatched(db, row.id, now());
      const envelope = { object: 'whatsapp_web', type: 'message', engine: 'whatsapp_web', account: account(), event };
      const result = await postWebhook({ url: config.webhookUrl, key: config.webhookKey, version }, envelope,
        { eventId: row.id, attempt, fetch });
      if (result.ok) {
        markDelivered(db, row.id, now());
        clearFault(db, FAULT, '', now());
        log(`delivered ${row.id} (attempt ${attempt})`);
      } else {
        markFailed(db, row.id, now(), {
          retryable: result.retryable, error: result.error, nextAttemptAt: now() + backoffMs(attempt, random),
        });
        log(`${result.retryable ? 'will retry' : 'parked'} ${row.id}: ${result.error}`);
      }
    } catch (error) {
      log(`delivery error for ${row.id}: ${error?.message || error}`);
      try {
        markFailed(db, row.id, now(), {
          retryable: true, error: String(error?.message || error), nextAttemptAt: now() + backoffMs(attempt, random),
        });
      } catch (inner) { log(`could not record failure for ${row.id}: ${inner?.message || inner}`); }
    }
  }

  // Starts as many due events as there are free slots. Synchronous up to the fetch call.
  function launch() {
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

  function kick() { launch(); }

  function tick() {
    launch();
    const now = clock.now();
    const since = oldestFailingSince(db);
    if (since !== null && since !== undefined && since <= now - WEBHOOK_FAILING_AFTER_MS) {
      raiseFault(db, FAULT, '', { since }, now);
    }
  }

  async function idle() {
    while (running.size) await Promise.allSettled([...running]);
  }

  return { kick, tick, idle };
}
