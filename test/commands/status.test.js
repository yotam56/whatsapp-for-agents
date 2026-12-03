import test from 'node:test';
import assert from 'node:assert/strict';
import { setMeta } from '../../src/store/db.js';
import { raiseFault } from '../../src/store/faults.js';
import { recordMessage } from '../../src/store/messages.js';
import { markDispatched, markFailed } from '../../src/store/events.js';
import { createSend, finishRequest } from '../../src/store/requests.js';
import { message } from '../helpers/fake-engine.js';
import { cliCtx } from '../helpers/cli-ctx.js';
import { run as status } from '../../src/commands/status.js';

function healthy(t) {
  setMeta(t.db, 'account', JSON.stringify({ id: '1999000@c.us', phone: '1999000' }));
  setMeta(t.db, 'health', JSON.stringify({ session: 'WORKING', engine: 'whatsapp_web', chrome: 'ok', tab: 'ok',
    login: 'logged_in', socket: { state: 'CONNECTED', stalled: false }, listener: 'store', version: '2.3000.1',
    account: { id: '1999000@c.us', phone: '1999000' } }));
}

test('healthy: exit 0 with the spec fields', async () => {
  const t = cliCtx();
  healthy(t);
  setMeta(t.db, 'covered_until', t.clock.now() - 1000);
  setMeta(t.db, 'last_reconcile_at', t.clock.now() - 2000);
  setMeta(t.db, 'last_message_at', t.clock.now() - 3000);
  t.clock.advance(2500);
  const { output, exitCode } = await status({ ...t.base, args: [] });
  assert.equal(exitCode, 0);
  assert.equal(output.session, 'WORKING');
  assert.equal(output.engine, 'whatsapp_web');
  assert.deepEqual(output.account, { id: '1999000@c.us', phone: '1999000' });
  assert.equal(output.watcherAlive, true);
  assert.equal(output.heartbeatAgeMs, 2500);
  assert.deepEqual(output.faults, []);
  assert.equal(output.lastMessageAt, new Date(t.clock.now() - 5500).toISOString());
  assert.equal(output.chrome, 'ok');
  assert.equal(output.login, 'logged_in');
  assert.equal(output.listener, 'store');
  assert.equal(output.version, '2.3000.1');
  assert.deepEqual(output.outbox, { pending: 0, retrying: 0, parked: 0, oldestPendingAgeMs: null });
  assert.deepEqual(output.parked, { count: 0, ids: [] });
  assert.deepEqual(output.latency, { p50: null, p95: null, p99: null, count: 0 });
});

test('an active fault makes status exit 1 and lists it with since', async () => {
  const t = cliCtx();
  healthy(t);
  const { id } = raiseFault(t.db, 'coverage_gap', '1555000@c.us', { from: 'a', to: 'b' }, t.clock.now() - 5000);
  const { output, exitCode } = await status({ ...t.base, args: [] });
  assert.equal(exitCode, 1);
  assert.equal(output.faults.length, 1);
  assert.equal(output.faults[0].id, id);
  assert.equal(output.faults[0].code, 'coverage_gap');
  assert.equal(output.faults[0].since, new Date(t.clock.now() - 5000).toISOString());
  assert.deepEqual(output.faults[0].detail, { from: 'a', to: 'b' });
});

test('a stale or missing heartbeat is STOPPED and exits 1', async () => {
  const t = cliCtx();
  healthy(t);
  t.clock.advance(10_000);
  let r = await status({ ...t.base, args: [] });
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.session, 'STOPPED');
  assert.equal(r.output.watcherAlive, false);
  const fresh = cliCtx({ alive: false });
  r = await status({ ...fresh.base, args: [] });
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.heartbeatAgeMs, null);
  assert.equal(r.output.session, 'STOPPED');
});

test('parked events are reported with count, ids and a warning; exit stays 0 when otherwise healthy', async () => {
  const t = cliCtx();
  healthy(t);
  const ev = recordMessage(t.db, message({ id: 'P1', ts: t.clock.now() - 1000 }), { now: t.clock.now(), wake: true }).event;
  markFailed(t.db, ev.id, t.clock.now(), { retryable: false, error: 'http_401' });
  const { output, exitCode } = await status({ ...t.base, args: [] });
  assert.equal(exitCode, 0);
  assert.deepEqual(output.parked, { count: 1, ids: [ev.id] });
  assert.equal(output.outbox.parked, 1);
  assert.match(output.warnings[0], /parked/);
  assert.match(output.warnings[0], /retry --parked/);
});

test('events list: last 20 plus undelivered, with dispatch and reply latency', async () => {
  const t = cliCtx();
  healthy(t);
  const t0 = t.clock.now() - 10_000;
  const ev = recordMessage(t.db, message({ id: 'L1', ts: t0 }), { now: t0, wake: true }).event;
  markDispatched(t.db, ev.id, t0 + 120);
  t.db.prepare("UPDATE events SET state = 'delivered', delivered_at = ? WHERE id = ?").run(t0 + 150, ev.id);
  const req = createSend(t.db, { chat: '1555000@c.us', text: 'ok', eventId: ev.id, now: t0 + 1500 });
  finishRequest(t.db, req.id, 'sent', { result: { message_id: 'S1' } }, t0 + 1600);
  const { output } = await status({ ...t.base, args: [] });
  const row = output.events.find(e => e.id === ev.id);
  assert.equal(row.observed_to_dispatch_ms, 120);
  assert.equal(row.observed_to_reply_ms, 1600);
  assert.equal(row.state, 'delivered');
  assert.equal(output.latency.count, 1);
  assert.equal(output.latency.p50, 120);
});

test('undelivered events beyond the last 20 are still listed', async () => {
  const t = cliCtx();
  healthy(t);
  const old = recordMessage(t.db, message({ id: 'OLD', ts: t.clock.now() - 100_000 }), { now: t.clock.now() - 100_000, wake: true }).event;
  for (let i = 0; i < 25; i++) {
    const at = t.clock.now() - 50_000 + i;
    const e = recordMessage(t.db, message({ id: `N${i}`, ts: at }), { now: at, wake: true }).event;
    t.db.prepare("UPDATE events SET state = 'delivered' WHERE id = ?").run(e.id);
  }
  const { output } = await status({ ...t.base, args: [] });
  assert.equal(output.events.length, 21);
  assert.ok(output.events.some(e => e.id === old.id));
});

test('status never prints the webhook key', async () => {
  const t = cliCtx();
  healthy(t);
  const { output } = await status({ ...t.base, args: [] });
  assert.ok(!JSON.stringify(output).includes('secret-key'));
});
