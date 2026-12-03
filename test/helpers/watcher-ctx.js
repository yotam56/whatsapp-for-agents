// Shared setup for watcher unit tests: an in-memory store, a fake clock, a dispatcher posting to an
// injected fetch, and a FakeEngine.
import { openDb, setMeta } from '../../src/store/db.js';
import { createDispatcher } from '../../src/delivery/dispatcher.js';
import { fakeClock } from './clock.js';
import { ACCOUNT, FakeEngine } from './fake-engine.js';

export const BASE = Date.parse('2026-12-03T10:00:00.000Z');
export const CONFIG = { webhookUrl: 'https://example.test/hook', webhookKey: 'secret-key', version: '0.3.0' };

export function recordingFetch({ status = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { status: typeof status === 'function' ? status(calls.at(-1)) : status };
  };
  fetch.calls = calls;
  fetch.events = () => calls.filter(c => c.body.type === 'message').map(c => c.body.event);
  return fetch;
}

export function watcherCtx({ baseline = BASE - 60 * 60 * 1000, now = BASE, db = openDb(':memory:') } = {}) {
  if (baseline !== null) setMeta(db, 'baseline_at', baseline);
  const clock = fakeClock(now);
  const fetch = recordingFetch();
  const logs = [];
  const log = entry => logs.push(entry);
  const account = () => ACCOUNT;
  const dispatcher = createDispatcher({ db, config: CONFIG, account, clock, fetch, log, random: () => 0.5 });
  const engine = new FakeEngine({ clock });
  engine.attached = true;
  const ctx = { db, dispatcher, clock, log, config: CONFIG, account, fetch, sleep: async ms => { clock.advance(ms); } };
  return { ctx, db, clock, fetch, logs, engine, dispatcher };
}
