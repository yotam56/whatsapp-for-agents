import test from 'node:test';
import assert from 'node:assert/strict';
import { DECRYPT_TIMEOUT_MS, OVERLAP_MS, SYNCING_FALLBACK_MS } from '../../src/constants.js';
import { getMeta, setMeta } from '../../src/store/db.js';
import { activeFaults, resolveFault } from '../../src/store/faults.js';
import { ingestMessage } from '../../src/watcher/ingest.js';
import { expirePendingDecrypt, runBaseline, runCatchUp, runReconcile } from '../../src/watcher/reconcile.js';
import { message } from '../helpers/fake-engine.js';
import { BASE, watcherCtx } from '../helpers/watcher-ctx.js';

const MIN = 60 * 1000;

test('fresh install: the baseline records loaded history without any webhook', async () => {
  const t = watcherCtx({ baseline: null });
  t.engine.store(message({ id: 'H1', ts: BASE - 2 * MIN }));
  t.engine.store(message({ id: 'H2', ts: BASE - 1 * MIN, chat: '1666000@c.us' }));
  const result = await runBaseline(t.ctx, t.engine);
  assert.equal(result.ok, true);
  assert.equal(t.fetch.calls.length, 0);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
  assert.equal(Number(getMeta(t.db, 'baseline_at')), BASE);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE);
  // A catch-up right after finds nothing new.
  await runCatchUp(t.ctx, t.engine);
  assert.equal(t.fetch.calls.length, 0);
});

test('the baseline does nothing when baseline_at is already set', async () => {
  const t = watcherCtx();
  t.engine.store(message({ id: 'H1', ts: BASE - MIN }));
  const result = await runBaseline(t.ctx, t.engine);
  assert.equal(result.ok, true);
  assert.equal(result.ran, false);
  assert.equal(t.engine.calls.listChats.length, 0);
});

test('outage catch-up delivers each missed message once with catch_up: true, in timestamp order', async () => {
  const t = watcherCtx({ baseline: BASE - 24 * 60 * MIN });
  setMeta(t.db, 'covered_until', BASE - 3 * 60 * MIN); // a three hour outage
  t.engine.store(message({ id: 'B', ts: BASE - 60 * MIN, chat: '1666000@c.us' }));
  t.engine.store(message({ id: 'A', ts: BASE - 120 * MIN }));
  t.engine.store(message({ id: 'C', ts: BASE - 10 * MIN }));
  const result = await runCatchUp(t.ctx, t.engine);
  assert.equal(result.complete, true);
  const events = t.fetch.events();
  assert.deepEqual(events.map(e => e.message.id), ['A', 'B', 'C']);
  assert.ok(events.every(e => e.catch_up === true));
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - OVERLAP_MS);
  assert.ok(t.engine.calls.listChats[0] <= BASE - 3 * 60 * MIN - OVERLAP_MS);
  await runCatchUp(t.ctx, t.engine);
  assert.equal(t.fetch.events().length, 3, 'a second pass delivers nothing again');
});

test('catch-up resolves an interrupted send from its echo', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 10 * MIN);
  t.db.prepare(`INSERT INTO requests (id, kind, chat, text_hash, payload, state, created_at, updated_at)
    VALUES ('req_1', 'send', '1555000@c.us', ?, '{}', 'unknown', ?, ?)`)
    .run((await import('../../src/ids.js')).textHash('done'), BASE - 5 * MIN, BASE - 5 * MIN);
  t.engine.store(message({ id: 'E', ts: BASE - 5 * MIN + 2000, fromMe: true, text: 'done' }));
  await runCatchUp(t.ctx, t.engine);
  assert.equal(t.db.prepare("SELECT state FROM requests WHERE id = 'req_1'").get().state, 'sent');
});

test('an incomplete chat raises coverage_gap with the range, which stays until resolved', async () => {
  const t = watcherCtx();
  const covered = BASE - 2 * 60 * MIN;
  setMeta(t.db, 'covered_until', covered);
  t.engine.store(message({ id: 'A', ts: BASE - 30 * MIN }));
  t.engine.incomplete.add('1555000@c.us');
  const result = await runCatchUp(t.ctx, t.engine);
  assert.equal(result.complete, true, 'every remaining chat has an open gap, so the pass counts');
  const [gap] = activeFaults(t.db);
  assert.equal(gap.code, 'coverage_gap');
  assert.equal(gap.key, '1555000@c.us');
  assert.deepEqual(JSON.parse(gap.detail), {
    from: new Date(covered - OVERLAP_MS).toISOString(), to: new Date(BASE).toISOString(),
  });
  t.engine.incomplete.clear();
  await runCatchUp(t.ctx, t.engine);
  assert.equal(activeFaults(t.db).length, 1, 'an attention item never clears itself');
  assert.equal(resolveFault(t.db, gap.id, BASE + 1), true);
  assert.equal(activeFaults(t.db).length, 0);
});

test('a chat whose load throws keeps covered_until where it was', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 60 * MIN);
  t.engine.store(message({ id: 'A', ts: BASE - 30 * MIN }));
  t.engine.store(message({ id: 'B', ts: BASE - 20 * MIN, chat: '1666000@c.us' }));
  t.engine.loadFails.add('1555000@c.us');
  const result = await runCatchUp(t.ctx, t.engine);
  assert.equal(result.complete, false);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - 60 * MIN);
  assert.deepEqual(t.fetch.events().map(e => e.message.id), ['B'], 'the other chats are still caught up');
});

test('catch-up waits for syncing to end; without the signal it runs after 5 min but does not advance', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 60 * MIN);
  t.engine.store(message({ id: 'A', ts: BASE - 30 * MIN }));
  t.engine.view.syncing = true;
  const result = await runCatchUp(t.ctx, t.engine);
  assert.ok(t.clock.now() - BASE >= SYNCING_FALLBACK_MS);
  assert.equal(result.complete, false);
  assert.deepEqual(t.fetch.events().map(e => e.message.id), ['A']);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - 60 * MIN);
});

test('reconcile finds a missed message older than the chat newest, inside the overlap', async () => {
  const t = watcherCtx();
  ingestMessage(t.ctx, t.engine.emit(message({ id: 'NEW', ts: BASE - 1 * MIN })), {});
  t.engine.store(message({ id: 'MISSED', ts: BASE - 10 * MIN })); // the listener never saw it
  await runReconcile(t.ctx, t.engine);
  assert.deepEqual(t.fetch.events().map(e => e.message.id), ['NEW', 'MISSED']);
  assert.equal(t.fetch.events()[1].catch_up, false);
  assert.equal(t.engine.calls.loadMessages[0].sinceMs, BASE - OVERLAP_MS);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - OVERLAP_MS);
  assert.equal(Number(getMeta(t.db, 'last_reconcile_at')), BASE);
});

test('reconcile never moves covered_until backwards', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE);
  await runReconcile(t.ctx, t.engine);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE);
});

test('ciphertext that decrypts to text wakes once', () => {
  const t = watcherCtx();
  ingestMessage(t.ctx, message({ id: 'X', ts: BASE, type: 'ciphertext' }), {});
  assert.equal(t.fetch.calls.length, 0);
  ingestMessage(t.ctx, message({ id: 'X', ts: BASE, text: 'decrypted' }), {});
  ingestMessage(t.ctx, message({ id: 'X', ts: BASE, text: 'decrypted' }), {});
  assert.equal(t.fetch.events().length, 1);
  assert.equal(t.fetch.events()[0].message.type, 'text');
  t.clock.advance(DECRYPT_TIMEOUT_MS + 1);
  expirePendingDecrypt(t.ctx);
  assert.equal(t.fetch.events().length, 1);
});

test('ciphertext still undecrypted after 10 min wakes once as unsupported', () => {
  const t = watcherCtx();
  ingestMessage(t.ctx, message({ id: 'X', ts: BASE, type: 'ciphertext' }), {});
  t.clock.advance(DECRYPT_TIMEOUT_MS - 1000);
  expirePendingDecrypt(t.ctx);
  assert.equal(t.fetch.calls.length, 0, 'not before 10 min');
  t.clock.advance(1000);
  expirePendingDecrypt(t.ctx);
  expirePendingDecrypt(t.ctx);
  const events = t.fetch.events();
  assert.equal(events.length, 1);
  assert.equal(events[0].message.type, 'unsupported');
  assert.deepEqual(events[0].message.unsupported, { raw_type: 'ciphertext' });
  // It decrypts later: no second wake.
  ingestMessage(t.ctx, message({ id: 'X', ts: BASE, text: 'late' }), {});
  assert.equal(t.fetch.events().length, 1);
});

test('reconcile does not advance covered_until after a gap longer than the overlap since the last pass', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 35 * MIN);
  setMeta(t.db, 'last_reconcile_at', BASE - 20 * MIN); // the laptop slept
  const result = await runReconcile(t.ctx, t.engine);
  assert.equal(result.complete, false);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - 35 * MIN);
});

test('reconcile and catch-up do not advance while the socket is not connected or WhatsApp is syncing', async () => {
  for (const patch of [{ state: 'TIMEOUT' }, { socket: { state: 'OPENING', stalled: true } }]) {
    const t = watcherCtx();
    setMeta(t.db, 'covered_until', BASE - 20 * MIN);
    Object.assign(t.engine.view, patch);
    assert.equal((await runReconcile(t.ctx, t.engine)).complete, false, JSON.stringify(patch));
    assert.equal((await runCatchUp(t.ctx, t.engine)).complete, false, JSON.stringify(patch));
    assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - 20 * MIN);
  }
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 20 * MIN);
  t.engine.view.syncing = true;
  assert.equal((await runReconcile(t.ctx, t.engine)).complete, false);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - 20 * MIN);
});

test('a coverage_gap carries the load diagnostics that explain it', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 2 * 60 * MIN);
  t.engine.store(message({ id: 'A', ts: BASE - 30 * MIN }));
  t.engine.incomplete.add('1555000@c.us');
  const diag = [{ count: 1, oldest: new Date(BASE - 30 * MIN).toISOString(), no_earlier: false, calls: 1, loader: true, stalled: true, error: null }];
  t.engine.loadDiag.set('1555000@c.us', diag);
  await runCatchUp(t.ctx, t.engine);
  const [gap] = activeFaults(t.db);
  assert.deepEqual(JSON.parse(gap.detail).load, diag);
});

test('reconcile raises no gap for an unloadable chat while the listener ran since a covered time', async () => {
  const t = watcherCtx();
  const covered = BASE - OVERLAP_MS - 30_000; // the previous pass
  setMeta(t.db, 'covered_until', covered);
  setMeta(t.db, 'last_reconcile_at', BASE - 30_000);
  t.engine.listenerSince = covered - 60 * MIN;
  t.engine.store(message({ id: 'A', ts: BASE - 5 * MIN }));
  t.engine.incomplete.add('1555000@c.us');
  const result = await runReconcile(t.ctx, t.engine);
  assert.equal(result.complete, true);
  assert.deepEqual(activeFaults(t.db), []);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - OVERLAP_MS);
});

test('reconcile still raises the gap when the listener was reinstalled inside the window', async () => {
  const t = watcherCtx();
  const covered = BASE - OVERLAP_MS - 30_000;
  setMeta(t.db, 'covered_until', covered);
  setMeta(t.db, 'last_reconcile_at', BASE - 30_000);
  t.engine.listenerSince = BASE - 2 * MIN; // a page reload two minutes ago
  t.engine.store(message({ id: 'A', ts: BASE - 1 * MIN }));
  t.engine.incomplete.add('1555000@c.us');
  await runReconcile(t.ctx, t.engine);
  const [gap] = activeFaults(t.db);
  assert.equal(gap?.code, 'coverage_gap');
  assert.equal(gap.key, '1555000@c.us');
});

test('catch-up after an attach raises the gap: the new listener does not cover the outage', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 2 * 60 * MIN);
  t.engine.listenerSince = BASE - 1000;
  t.engine.store(message({ id: 'A', ts: BASE - 30 * MIN }));
  t.engine.incomplete.add('1555000@c.us');
  await runCatchUp(t.ctx, t.engine);
  assert.equal(activeFaults(t.db)[0]?.code, 'coverage_gap');
});

test('catch-up does not scan or raise coverage_gap while the socket is down', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 20 * MIN);
  t.engine.store(message({ id: 'A', ts: BASE - 10 * MIN }));
  t.engine.incomplete.add('1555000@c.us');
  t.engine.view.state = 'TIMEOUT';
  t.engine.view.socket = { state: 'TIMEOUT', stalled: true, reconnect: 'requested', attemptAt: null, stream: null };
  const result = await runCatchUp(t.ctx, t.engine);
  assert.equal(result.complete, false);
  assert.equal(t.engine.calls.loadMessages.length, 0, 'no history loads while offline');
  assert.equal(t.clock.now(), BASE, 'no 5 min fallback for a down socket');
  assert.deepEqual(activeFaults(t.db), []);
});

test('a gap seen in a pass is not raised when the connection dropped before the pass ended', async () => {
  for (const run of [runCatchUp, runReconcile]) {
    const t = watcherCtx();
    setMeta(t.db, 'covered_until', BASE - 20 * MIN);
    t.engine.store(message({ id: 'A', ts: BASE - 10 * MIN }));
    t.engine.incomplete.add('1555000@c.us');
    const load = t.engine.loadMessages.bind(t.engine);
    t.engine.loadMessages = async (...args) => {
      const result = await load(...args);
      t.engine.view.state = 'TIMEOUT'; // the network drops mid-pass
      return result;
    };
    const result = await run(t.ctx, t.engine);
    assert.equal(result.complete, false, run.name);
    assert.deepEqual(activeFaults(t.db), [], `${run.name}: a gap seen while unsettled is not raised`);
    assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - 20 * MIN);
  }
});

test('an unreadable syncing signal with a CONNECTED socket counts as synced', async () => {
  const t = watcherCtx();
  setMeta(t.db, 'covered_until', BASE - 20 * MIN);
  t.engine.view.syncing = null;
  const result = await runCatchUp(t.ctx, t.engine);
  assert.equal(result.complete, true);
  assert.equal(t.clock.now(), BASE, 'no 5 min wait');
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE - OVERLAP_MS);
});

test('the fresh-install baseline is not recorded while the socket is down', async () => {
  const t = watcherCtx({ baseline: null });
  t.engine.store(message({ id: 'H1', ts: BASE - MIN }));
  t.engine.view.state = 'TIMEOUT';
  const result = await runBaseline(t.ctx, t.engine);
  assert.equal(result.ok, false);
  assert.equal(getMeta(t.db, 'baseline_at'), null, 'retried once the socket is back');
  assert.equal(t.engine.calls.listChats.length, 0);
});

test('an owed upgrade baseline records the store since baseline_at - overlap without moving baseline_at', async () => {
  const t = watcherCtx({ baseline: BASE - 30 * MIN });
  setMeta(t.db, 'baseline_owed', '1');
  t.engine.store(message({ id: 'U1', ts: BASE - 32 * MIN }));
  t.engine.store(message({ id: 'U2', ts: BASE - 10 * MIN, chat: '1666000@c.us' }));
  const result = await runBaseline(t.ctx, t.engine);
  assert.deepEqual(result, { ok: true, ran: true });
  assert.equal(t.engine.calls.listChats[0], BASE - 30 * MIN - OVERLAP_MS);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM messages').get().n, 2);
  assert.equal(t.fetch.calls.length, 0);
  assert.equal(Number(getMeta(t.db, 'baseline_at')), BASE - 30 * MIN);
  assert.equal(getMeta(t.db, 'baseline_owed'), null);
  assert.equal(Number(getMeta(t.db, 'covered_until')), BASE);
  assert.equal((await runBaseline(t.ctx, t.engine)).ran, false, 'runs once');
});
