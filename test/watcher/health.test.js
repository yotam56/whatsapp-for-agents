import test from 'node:test';
import assert from 'node:assert/strict';
import { CONDITION_FAULT_AFTER_MS } from '../../src/constants.js';
import { activeFaults, clearFault, raiseFault } from '../../src/store/faults.js';
import { connectionSettled, deriveFaults, deriveSession, publishFaults, syncHealthFaults } from '../../src/watcher/health.js';
import { BASE, watcherCtx } from '../helpers/watcher-ctx.js';

const OK = {
  chrome: 'ok', tab: 'ok', attached: true, store: true, listener: 'store', state: 'CONNECTED', syncing: false,
  socket: { state: 'CONNECTED', stalled: false }, version: '2.3000.0', account: null,
};
const codes = (health, opts) => [...deriveFaults(health, opts)].sort();

test('state mapping table', () => {
  const table = [
    [{}, []],
    [{ state: 'UNPAIRED' }, ['logged_out']],
    [{ state: 'UNPAIRED_IDLE' }, ['logged_out']],
    [{ state: 'CONFLICT' }, ['account_conflict']],
    [{ state: 'TOS_BLOCK' }, ['account_restricted']],
    [{ state: 'SMB_TOS_BLOCK' }, ['account_restricted']],
    [{ state: 'DEPRECATED_VERSION' }, ['version_deprecated']],
    [{ chrome: 'unreachable', tab: 'missing', attached: false }, ['chrome_unreachable']],
    [{ tab: 'missing', attached: false }, ['whatsapp_tab_missing']],
    [{ tab: 'multiple', attached: false }, ['multiple_whatsapp_tabs']],
    [{ listener: 'unavailable' }, ['listener_unavailable']],
    [{ store: false, listener: 'unavailable' }, ['listener_unavailable']],
  ];
  for (const [patch, expected] of table) {
    assert.deepEqual(codes({ ...OK, ...patch }), expected, JSON.stringify(patch));
  }
});

test('a stalled socket is socket_disconnected only after 60 s', () => {
  const stalled = { ...OK, state: 'TIMEOUT', socket: { state: 'TIMEOUT', stalled: true } };
  assert.deepEqual(codes(stalled, { socketStalledMs: 30_000 }), []);
  assert.deepEqual(codes(stalled, { socketStalledMs: 60_000 }), []);
  assert.deepEqual(codes(stalled, { socketStalledMs: 60_001 }), ['socket_disconnected']);
});

test('connectionSettled: an unreadable syncing signal counts only when the socket reports CONNECTED', () => {
  assert.equal(connectionSettled(OK), true);
  assert.equal(connectionSettled({ ...OK, syncing: true }), false);
  assert.equal(connectionSettled({ ...OK, syncing: null }), true);
  assert.equal(connectionSettled({ ...OK, syncing: null, state: null }), true, 'the socket model still says CONNECTED');
  assert.equal(connectionSettled({ ...OK, syncing: null, state: null, socket: { state: 'UNKNOWN', stalled: false } }), false);
  assert.equal(connectionSettled({ ...OK, syncing: false, state: 'TIMEOUT' }), false, 'an offline Stream is not settled');
  assert.equal(connectionSettled({ ...OK, socket: { state: 'OPENING', stalled: true } }), false);
});

test('session state', () => {
  assert.equal(deriveSession(OK, new Set(), true), 'WORKING');
  assert.equal(deriveSession(OK, new Set(), false), 'STARTING');
  assert.equal(deriveSession({ ...OK, syncing: true }, new Set(), true), 'STARTING');
  assert.equal(deriveSession({ ...OK, state: 'OPENING' }, new Set(), true), 'STARTING');
  assert.equal(deriveSession(null, new Set(), false), 'STARTING');
  assert.equal(deriveSession({ ...OK, state: 'UNPAIRED' }, new Set(['logged_out']), true), 'SCAN_QR_CODE');
  for (const code of ['chrome_unreachable', 'account_conflict', 'account_restricted', 'listener_unavailable', 'database_error']) {
    assert.equal(deriveSession(OK, new Set([code]), true), 'FAILED', code);
  }
  assert.equal(deriveSession(OK, new Set(['webhook_failing']), true), 'WORKING');
});

test('syncHealthFaults raises new conditions, clears ended ones, and leaves other codes alone', () => {
  const t = watcherCtx();
  raiseFault(t.db, 'webhook_failing', '', null, BASE);
  raiseFault(t.db, 'send_unknown', 'req_1', null, BASE);
  syncHealthFaults(t.ctx, new Set(['chrome_unreachable']));
  assert.deepEqual(activeFaults(t.db).map(f => f.code).sort(), ['chrome_unreachable', 'send_unknown', 'webhook_failing']);
  syncHealthFaults(t.ctx, new Set(['chrome_unreachable']));
  assert.equal(activeFaults(t.db).filter(f => f.code === 'chrome_unreachable').length, 1);
  syncHealthFaults(t.ctx, new Set());
  assert.deepEqual(activeFaults(t.db).map(f => f.code).sort(), ['send_unknown', 'webhook_failing']);
  const logged = t.logs.filter(l => typeof l === 'object').map(l => `${l.event}:${l.code}`);
  assert.deepEqual(logged, ['fault:chrome_unreachable', 'recovered:chrome_unreachable']);
});

test('publishFaults posts a condition after 60 s and its recovery, and marks them only on 2xx', async () => {
  const t = watcherCtx();
  raiseFault(t.db, 'chrome_unreachable', '', null, BASE);
  await publishFaults(t.ctx);
  assert.equal(t.fetch.calls.length, 0, 'not before 60 s');
  t.clock.advance(CONDITION_FAULT_AFTER_MS);
  await publishFaults(t.ctx);
  assert.equal(t.fetch.calls.length, 1);
  const body = t.fetch.calls[0].body;
  assert.equal(body.object, 'whatsapp_web');
  assert.equal(body.type, 'fault');
  assert.equal(body.engine, 'whatsapp_web');
  assert.deepEqual(Object.keys(body.fault).sort(), ['detail', 'id', 'key', 'reason', 'since']);
  assert.equal(body.fault.reason, 'chrome_unreachable');
  assert.equal(body.fault.since, new Date(BASE).toISOString());
  await publishFaults(t.ctx);
  assert.equal(t.fetch.calls.length, 1, 'marked posted');
  clearFault(t.db, 'chrome_unreachable', '', t.clock.now());
  await publishFaults(t.ctx);
  assert.equal(t.fetch.calls.length, 2);
  assert.equal(t.fetch.calls[1].body.type, 'recovered');
  assert.equal(t.fetch.calls[1].body.fault.recovered_at, new Date(t.clock.now()).toISOString());
  await publishFaults(t.ctx);
  assert.equal(t.fetch.calls.length, 2);
});

test('publishFaults leaves a fault unposted when the webhook fails, and never throws', async () => {
  const t = watcherCtx();
  raiseFault(t.db, 'send_unknown', 'req_1', { request_id: 'req_1' }, BASE);
  t.ctx.fetch = async () => ({ status: 500 });
  await publishFaults(t.ctx);
  assert.equal(activeFaults(t.db)[0].last_posted_at, null);
  t.ctx.fetch = async () => { throw new Error('offline'); };
  await publishFaults(t.ctx);
  t.ctx.fetch = t.fetch;
  await publishFaults(t.ctx);
  assert.equal(t.fetch.calls.length, 1);
  assert.deepEqual(t.fetch.calls[0].body.fault.detail, { request_id: 'req_1' });
  assert.ok(activeFaults(t.db)[0].last_posted_at !== null);
});
