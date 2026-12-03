// Shared setup for CLI command tests: a store, a fake clock, a FakeEngine and a `sleep` that
// plays the watcher (it refreshes the heartbeat and runs the queued requests) so a command that
// polls a request sees it finish without real time passing.
import { setMeta } from '../../src/store/db.js';
import { processRequests } from '../../src/watcher/actions.js';
import { BASE, watcherCtx } from './watcher-ctx.js';

export { BASE };
export const CONFIG = { webhookUrl: 'https://example.test/hook', webhookKey: 'secret-key', port: 9222,
  chromeCmd: null, dbPath: ':memory:', warnings: [] };

export function cliCtx({ alive = true, watcher = true, ...rest } = {}) {
  const w = watcherCtx(rest);
  const { db, clock, engine, ctx } = w;
  const beat = () => setMeta(db, 'heartbeat_at', clock.now());
  if (alive) beat();
  const sleeps = [];
  const sleep = async ms => {
    sleeps.push(ms);
    clock.advance(ms);
    if (alive) beat();
    if (watcher) await processRequests(ctx, engine);
  };
  const base = { config: CONFIG, db, now: () => clock.now(), sleep, engineFactory: () => engine };
  return { ...w, base, beat, sleeps, sleep };
}

export const stdinOf = (text, isTTY = false) => ({ text, isTTY });
