import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getMeta, setMeta } from '../../src/store/db.js';
import { raiseFault, activeFaults } from '../../src/store/faults.js';
import { recordMessage } from '../../src/store/messages.js';
import { markFailed } from '../../src/store/events.js';
import { message } from '../helpers/fake-engine.js';
import { cliCtx } from '../helpers/cli-ctx.js';
import { run as init } from '../../src/commands/init.js';
import { run as retry } from '../../src/commands/retry.js';
import { run as resolve } from '../../src/commands/resolve.js';
import { run as doctor } from '../../src/commands/doctor.js';
import { run as watch } from '../../src/commands/watch.js';

const dir = () => mkdtempSync(join(tmpdir(), 'wfa-cli-'));

test('init writes the 5-variable template with mode 0600 and never overwrites', async () => {
  const path = join(dir(), 'env.web');
  const a = await init({ args: [path] });
  assert.deepEqual(a.output, { created: true, path });
  // Windows has no POSIX permission bits, so the 0600 check runs on macOS and Linux only.
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  const text = readFileSync(path, 'utf8');
  for (const name of ['WHATSAPP_WEB_WEBHOOK_URL', 'WHATSAPP_WEB_WEBHOOK_KEY', 'WHATSAPP_WEB_PORT',
    'WHATSAPP_WEB_CHROME_CMD', 'WHATSAPP_WEB_DB']) assert.ok(text.includes(name), name);
  writeFileSync(path, 'KEEP=1\n');
  const b = await init({ args: [path] });
  assert.deepEqual(b.output, { created: false, path });
  assert.equal(readFileSync(path, 'utf8'), 'KEEP=1\n');
});

test('init defaults to .env.web in the working directory and rejects extra arguments', async () => {
  const cwd = dir();
  const r = await init({ args: [], cwd });
  assert.equal(r.output.path, join(cwd, '.env.web'));
  await assert.rejects(init({ args: ['a', 'b'] }), e => e.code === 'usage');
});

test('retry --parked re-queues every parked event; retry ID re-queues one', async () => {
  const t = cliCtx();
  const ids = [];
  for (const id of ['A', 'B']) {
    const ev = recordMessage(t.db, message({ id, ts: t.clock.now() - 1000 }), { now: t.clock.now(), wake: true }).event;
    markFailed(t.db, ev.id, t.clock.now(), { retryable: false, error: 'http_401' });
    ids.push(ev.id);
  }
  assert.deepEqual((await retry({ ...t.base, args: [ids[0]] })).output, { retried: 1 });
  assert.equal(t.db.prepare("SELECT state FROM events WHERE id = ?").get(ids[0]).state, 'pending');
  assert.deepEqual((await retry({ ...t.base, args: ['--parked'] })).output, { retried: 1 });
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM events WHERE state = 'parked'").get().n, 0);
  await assert.rejects(retry({ ...t.base, args: [ids[0]] }), e => e.code === 'event_not_parked');
  await assert.rejects(retry({ ...t.base, args: ['evt_x'] }), e => e.code === 'event_not_found');
  await assert.rejects(retry({ ...t.base, args: [] }), e => e.code === 'usage');
  await assert.rejects(retry({ ...t.base, args: ['--parked', 'x'] }), e => e.code === 'usage');
});

test('resolve clears an attention fault and rejects anything else', async () => {
  const t = cliCtx();
  const gap = raiseFault(t.db, 'coverage_gap', 'c', null, t.clock.now());
  const cond = raiseFault(t.db, 'chrome_unreachable', '', null, t.clock.now());
  assert.deepEqual((await resolve({ ...t.base, args: [gap.id] })).output, { resolved: true, id: gap.id });
  assert.deepEqual(activeFaults(t.db).map(f => f.code), ['chrome_unreachable']);
  await assert.rejects(resolve({ ...t.base, args: [gap.id] }), e => e.code === 'fault_not_found');
  await assert.rejects(resolve({ ...t.base, args: [cond.id] }), e => e.code === 'fault_not_found');
  await assert.rejects(resolve({ ...t.base, args: [] }), e => e.code === 'usage');
});

test('doctor reports config, chrome, tab and masked engine health; never the webhook key', async () => {
  const t = cliCtx({ alive: false });
  t.engine.attached = true;
  const { output, exitCode } = await doctor({ ...t.base, args: [] });
  assert.equal(exitCode, 0);
  assert.equal(output.ok, true);
  assert.equal(output.config.webhook_url, true);
  assert.equal(output.config.webhook_key, true);
  assert.equal(output.config.port, 9222);
  assert.equal(output.chrome, 'ok');
  assert.equal(output.tab, 'ok');
  assert.equal(output.engine.account.id, '***9000');
  assert.equal(output.engine.account.phone, '***9000');
  const text = JSON.stringify(output);
  assert.ok(!text.includes('secret-key'));
  assert.ok(!text.includes('1999000'));
  assert.equal(output.probe, undefined);
});

test('doctor --probe adds the probe report; problems exit 1', async () => {
  const t = cliCtx({ alive: false });
  t.engine.attached = true;
  const r = await doctor({ ...t.base, args: ['--probe'] });
  assert.equal(r.output.probe.engine, 'whatsapp_web');
  t.engine.view.chrome = 'unreachable';
  const bad = await doctor({ ...t.base, args: [] });
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.output.ok, false);
  assert.equal(bad.output.chrome, 'unreachable');
  const noKey = await doctor({ ...t.base, config: { ...t.base.config, webhookKey: undefined }, args: [] });
  assert.equal(noKey.output.config.webhook_key, false);
  assert.equal(noKey.exitCode, 1);
});

test('watch runs the watcher and exits 130 on SIGINT, logging one JSON line', async () => {
  const t = cliCtx();
  const signals = new EventEmitter();
  const lines = [];
  const done = watch({ ...t.base, args: [], signalSource: signals, log: l => lines.push(l),
    watcherOptions: { watchdog: false, fetch: async () => ({ status: 200 }) } });
  await new Promise(r => setTimeout(r, 50));
  assert.ok(getMeta(t.db, 'heartbeat_at'));
  signals.emit('SIGINT');
  const r = await done;
  assert.equal(r.exitCode, 130);
  assert.deepEqual(r.output, { stopped: true, exit_code: 130 });
  assert.equal(lines.filter(l => l.event === 'signal').length, 1);
  assert.equal(lines.find(l => l.event === 'signal').signal, 'SIGINT');
  assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test('watch exits 143 on SIGTERM and needs a webhook config', async () => {
  const t = cliCtx();
  const signals = new EventEmitter();
  const done = watch({ ...t.base, args: [], signalSource: signals, log: () => {},
    watcherOptions: { watchdog: false, fetch: async () => ({ status: 200 }) } });
  await new Promise(r => setTimeout(r, 50));
  signals.emit('SIGTERM');
  assert.equal((await done).exitCode, 143);
  await assert.rejects(watch({ ...t.base, config: { ...t.base.config, webhookKey: undefined }, args: [] }),
    e => e.code === 'config_missing');
  await assert.rejects(watch({ ...t.base, args: ['x'] }), e => e.code === 'usage');
});

test('doctor attaches (read-only) when no watcher runs, so login, version and listener show', async () => {
  const t = cliCtx({ alive: false });
  const { output, exitCode } = await doctor({ ...t.base, args: [] });
  assert.equal(t.engine.calls.attach, 1);
  assert.equal(t.engine.sends.length, 0);
  assert.equal(t.engine.calls.close, 1);
  assert.equal(exitCode, 0);
  assert.equal(output.engine.listener, 'store');
  assert.equal(output.engine.version, '2.3000.0');
  assert.equal(output.engine.account.id, '***9000');
  assert.equal(output.engine.source, undefined);
});

test('doctor does not attach while a watcher is alive; it reads the watcher snapshot', async () => {
  const t = cliCtx();
  setMeta(t.db, 'health', JSON.stringify({ session: 'WORKING', chrome: 'ok', tab: 'ok', login: 'logged_in',
    listener: 'store', version: '2.3000.9', account: { id: '1999000@c.us', phone: '1999000' } }));
  const { output, exitCode } = await doctor({ ...t.base, args: [] });
  assert.equal(t.engine.calls.attach, 0);
  assert.equal(exitCode, 0);
  assert.equal(output.watcher.alive, true);
  assert.equal(output.engine.version, '2.3000.9');
  assert.equal(output.engine.login, 'logged_in');
  assert.equal(output.engine.account.phone, '***9000');
  assert.ok(!JSON.stringify(output).includes('1999000'));
});

test('doctor reports a failed attach as a problem', async () => {
  const t = cliCtx({ alive: false });
  t.engine.attachFault = 'listener_unavailable';
  const { output, exitCode } = await doctor({ ...t.base, args: [] });
  assert.equal(exitCode, 1);
  assert.match(output.problems.join(' '), /listener_unavailable/);
});
