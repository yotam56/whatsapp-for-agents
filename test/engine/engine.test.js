import test from 'node:test';
import assert from 'node:assert/strict';
import { createWhatsAppWebEngine, toArgv } from '../../src/engine/whatsapp-web/engine.js';
import { CdpError } from '../../src/engine/whatsapp-web/cdp.js';
import { BridgeError } from '../../src/errors.js';
import { fakeClock } from '../helpers/clock.js';

const TARGET = {
  id: 'T1', type: 'page', url: 'https://web.whatsapp.com/',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1',
};

// A fake CDP session: records calls, answers through `handler`, and can emit events.
function fakeSession(handler = () => ({})) {
  const listeners = new Map();
  return {
    calls: [],
    closed: false,
    async call(method, params = {}, opts = {}) {
      this.calls.push({ method, params, opts });
      // Like Chrome: enabling Runtime reports the existing execution contexts.
      if (method === 'Runtime.enable') {
        this.emit('Runtime.executionContextCreated', { context: { id: 1, origin: 'https://web.whatsapp.com', auxData: { isDefault: true } } });
        this.emit('Runtime.executionContextCreated', { context: { id: 2, origin: 'chrome-extension://abc', auxData: { isDefault: false } } });
      }
      return handler(method, params, opts);
    },
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(cb);
      return () => listeners.get(event).delete(cb);
    },
    emit(event, params) { for (const cb of listeners.get(event) ?? []) cb(params); },
    close() { this.closed = true; this.emit('close', {}); },
  };
}

const value = v => ({ result: { value: v } });
const phaseOf = expression => /, "(open|verify|click|clear|confirm)", /.exec(expression)?.[1] ?? null;

function setup({ handler, targets = [TARGET], listTargets, ...opts } = {}) {
  const session = fakeSession(handler);
  const clock = fakeClock();
  const logs = [];
  const engine = createWhatsAppWebEngine({
    port: 9222,
    connect: async () => session,
    listTargets: listTargets ?? (async () => targets),
    clock,
    sleep: async ms => { clock.advance(ms); },
    log: entry => logs.push(entry),
    ...opts,
  });
  return { engine, session, clock, logs };
}

// Handler that installs the listener successfully, and routes send phases to `phases`.
function pageHandler(phases = {}, extra = {}) {
  return (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expr = params.expression;
      if (expr.includes('__wfaListener') && expr.startsWith('(function installListener')) return value({ ok: true });
      const phase = phaseOf(expr);
      if (phase && phases[phase]) return phases[phase](params);
      if (extra.evaluate) return extra.evaluate(params);
      return value(null);
    }
    if (extra[method]) return extra[method](params);
    return {};
  };
}

test('attach adds the binding, protects the tab and evaluates the installer', async () => {
  const { engine, session } = setup({ handler: pageHandler() });
  assert.deepEqual(await engine.attach(), { ok: true });
  const methods = session.calls.map(c => c.method);
  assert.ok(methods.includes('Runtime.enable'));
  assert.ok(methods.includes('Emulation.setFocusEmulationEnabled'));
  assert.ok(methods.includes('Page.setWebLifecycleState'));
  const binding = session.calls.find(c => c.method === 'Runtime.addBinding');
  assert.deepEqual(binding.params, { name: '__wfaEmit' });
  const installer = session.calls.find(c => c.method === 'Runtime.evaluate');
  assert.match(installer.params.expression, /^\(function installListener/);
  assert.match(installer.params.expression, /function normalizeMessage/);
  assert.equal(installer.params.returnByValue, true);
  assert.ok(methods.indexOf('Runtime.addBinding') < methods.indexOf('Runtime.evaluate'));
});

test('attach reports listener_unavailable when the installer fails', async () => {
  const { engine } = setup({ handler: (m) => (m === 'Runtime.evaluate' ? value({ ok: false, reason: 'x' }) : {}) });
  assert.deepEqual(await engine.attach(), { ok: false, fault: 'listener_unavailable' });
});

test('attach reports tab and Chrome faults', async () => {
  assert.deepEqual(await setup({ targets: [] }).engine.attach(), { ok: false, fault: 'whatsapp_tab_missing' });
  assert.deepEqual(await setup({ targets: [TARGET, { ...TARGET, id: 'T2' }] }).engine.attach(),
    { ok: false, fault: 'multiple_whatsapp_tabs' });
  const down = setup({ listTargets: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(await down.engine.attach(), { ok: false, fault: 'chrome_unreachable' });
  const noConnect = setup({ connect: async () => { throw new CdpError('cdp_closed', 'closed'); } });
  assert.deepEqual(await noConnect.engine.attach(), { ok: false, fault: 'chrome_unreachable' });
});

test('a Runtime.bindingCalled event reaches onMessage', async () => {
  const { engine, session } = setup({ handler: pageHandler() });
  await engine.attach();
  const got = [];
  engine.onMessage(m => got.push(m));
  const message = { id: 'M1', chat: { id: '1555000111@c.us', type: 'direct', name: null }, type: 'text' };
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: JSON.stringify({ kind: 'message', event: 'add', message }) });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: JSON.stringify({ kind: 'heartbeat' }) });
  session.emit('Runtime.bindingCalled', { name: 'other', executionContextId: 1, payload: JSON.stringify({ kind: 'message', message }) });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: 'not json' });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: JSON.stringify({ kind: 'message', message: { id: 5 } }) });
  assert.deepEqual(got, [message]);
});

test('bindingCalled is accepted only from WhatsApp Web execution contexts', async () => {
  const { engine, session } = setup({ handler: pageHandler() });
  await engine.attach();
  const got = [];
  engine.onMessage(m => got.push(m.id));
  const payload = id => JSON.stringify({ kind: 'message', message: { id, chat: { id: '1555000111@c.us' } } });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 2, payload: payload('EXT') });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', payload: payload('NOCTX') });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: payload('OK1') });
  // The tab navigates elsewhere: the old context goes away and a foreign one appears.
  session.emit('Runtime.executionContextsCleared', {});
  session.emit('Runtime.executionContextCreated', { context: { id: 3, origin: 'https://example.test', auxData: { isDefault: true } } });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: payload('STALE') });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 3, payload: payload('FORGED') });
  // WhatsApp Web reloads in a new context.
  session.emit('Runtime.executionContextCreated', { context: { id: 4, origin: 'https://web.whatsapp.com', auxData: { isDefault: true } } });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 4, payload: payload('OK2') });
  session.emit('Runtime.executionContextDestroyed', { executionContextId: 4 });
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 4, payload: payload('GONE') });
  assert.deepEqual(got, ['OK1', 'OK2']);
});

test('attach and health drop the session when the tab is no longer a WhatsApp Web target', async () => {
  let targets = [TARGET];
  const { engine, session } = setup({ handler: pageHandler(), listTargets: async () => targets });
  await engine.attach();
  assert.equal((await engine.health()).attached, true);
  targets = []; // the tab navigated off web.whatsapp.com, so the filtered list no longer has it
  const h = await engine.health();
  assert.equal(h.tab, 'missing');
  assert.equal(h.attached, false);
  assert.equal(session.closed, true);
  targets = [TARGET];
  const again = setup({ handler: pageHandler(), listTargets: async () => targets });
  await again.engine.attach();
  targets = [{ ...TARGET, id: 'T9' }, { ...TARGET, id: 'T8' }];
  assert.deepEqual(await again.engine.attach(), { ok: false, fault: 'multiple_whatsapp_tabs' });
  assert.equal(again.session.closed, true);
});

test('a throwing subscriber does not stop other subscribers', async () => {
  const { engine, session, logs } = setup({ handler: pageHandler() });
  await engine.attach();
  const got = [];
  engine.onMessage(() => { throw new Error('boom'); });
  engine.onMessage(m => got.push(m.id));
  const message = { id: 'M1', chat: { id: '1555000111@c.us' } };
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: JSON.stringify({ kind: 'message', message }) });
  assert.deepEqual(got, ['M1']);
  assert.ok(logs.some(l => l.level === 'error'));
});

test('health reports chrome unreachable when listTargets throws', async () => {
  const { engine } = setup({ listTargets: async () => { throw new Error('ECONNREFUSED'); } });
  const h = await engine.health();
  assert.equal(h.chrome, 'unreachable');
  assert.equal(h.tab, 'missing');
  assert.equal(h.store, false);
  assert.equal(h.listener, 'unavailable');
  assert.equal(h.state, null);
  assert.equal(h.account, null);
});

test('health reports tab states and an unattached engine', async () => {
  assert.equal((await setup({ targets: [] }).engine.health()).tab, 'missing');
  assert.equal((await setup({ targets: [TARGET, { ...TARGET, id: 'T2' }] }).engine.health()).tab, 'multiple');
  const h = await setup().engine.health();
  assert.equal(h.chrome, 'ok');
  assert.equal(h.tab, 'ok');
  assert.equal(h.attached, false);
  assert.equal(h.listener, 'unavailable');
});

test('health reads page state and re-installs a lost listener', async () => {
  let installs = 0;
  let installed = true;
  const state = () => ({
    store: true, state: 'CONNECTED', syncing: false, socket: { state: 'CONNECTED' }, version: '2.3000.1',
    account: { id: '1999000222@c.us', phone: '1999000222' }, listenerInstalled: installed,
  });
  const { engine, logs, clock } = setup({
    handler: (method, params) => {
      if (method !== 'Runtime.evaluate') return {};
      if (params.expression.startsWith('(function installListener')) { installs++; installed = true; return value({ ok: true }); }
      if (params.expression.startsWith('(function readState')) return value(state());
      return value(null);
    },
  });
  await engine.attach();
  const attachedAt = clock.now();
  assert.equal(installs, 1);
  clock.advance(5000);
  const h = await engine.health();
  assert.deepEqual(h, {
    chrome: 'ok', tab: 'ok', attached: true, store: true, listener: 'store', state: 'CONNECTED', syncing: false,
    socket: { state: 'CONNECTED' }, version: '2.3000.1', account: { id: '1999000222@c.us', phone: '1999000222' },
    listenerSince: attachedAt,
  });
  assert.equal(installs, 1);
  installed = false; // page reloaded
  const after = await engine.health();
  assert.equal(after.listener, 'store');
  assert.equal(after.listenerSince, clock.now(), 'a re-install restarts the listener clock');
  assert.equal(installs, 2);
  assert.deepEqual(logs.filter(l => l.event === 'listener_reinstalled'), [{ level: 'info', event: 'listener_reinstalled', reason: 'missing' }]);
});

test('health re-installs when listener heartbeats stop', async () => {
  let installs = 0;
  const { engine, clock, session } = setup({
    handler: (method, params) => {
      if (method !== 'Runtime.evaluate') return {};
      if (params.expression.startsWith('(function installListener')) { installs++; return value({ ok: true }); }
      return value({ store: true, listenerInstalled: true });
    },
  });
  await engine.attach();
  clock.advance(10_000);
  session.emit('Runtime.bindingCalled', { name: '__wfaEmit', executionContextId: 1, payload: JSON.stringify({ kind: 'heartbeat' }) });
  await engine.health();
  assert.equal(installs, 1);
  clock.advance(20_000);
  await engine.health();
  assert.equal(installs, 2);
});

test('a closed session makes the engine unattached', async () => {
  const { engine, session } = setup({ handler: pageHandler() });
  await engine.attach();
  session.close();
  assert.equal((await engine.health()).attached, false);
});

test('listChats and loadMessages evaluate page functions; failures throw engine_unavailable', async () => {
  const chats = [{ id: '1555000111@c.us', name: 'C', type: 'direct', lastTs: 1 }];
  const seen = [];
  const { engine } = setup({
    handler: pageHandler({}, {
      evaluate: params => {
        seen.push(params);
        if (params.expression.startsWith('(function listChats')) return value(chats);
        if (params.expression.startsWith('(async function loadMessages')) return value({ messages: [{ id: 'M1' }], complete: true, calls: 0 });
        return value(null);
      },
    }),
  });
  await assert.rejects(engine.listChats(0), err => err instanceof BridgeError && err.code === 'engine_unavailable');
  await engine.attach();
  assert.deepEqual(await engine.listChats(123), chats);
  assert.match(seen.at(-1).expression, /\(123\)$/);
  assert.deepEqual(await engine.loadMessages('1555000111@c.us', 5), { messages: [{ id: 'M1' }], complete: true });
  const load = seen.at(-1);
  assert.equal(load.awaitPromise, true);
  assert.match(load.expression, /function normalizeMessage/);
  assert.match(load.expression, /, 10\)$/);
});

test('loadMessages uses the long timeout and maps CDP failures', async () => {
  const { engine, session } = setup({
    handler: pageHandler({}, { evaluate: () => { throw new CdpError('cdp_timeout', 'slow'); } }),
  });
  await engine.attach();
  await assert.rejects(engine.loadMessages('1555000111@c.us', 0), err => err.code === 'engine_unavailable' && err.retryable);
  assert.equal(session.calls.at(-1).opts.timeoutMs, 30_000);
});

// --- send ------------------------------------------------------------------------------------

function sendPhases(overrides = {}) {
  const order = [];
  const phases = {
    open: () => value({ ok: true }),
    verify: () => value({ ok: true }),
    click: () => value({ ok: true, before: [], at: 1000 }),
    clear: () => value({ ok: true, cleared: true }),
    confirm: () => value({ ok: true, messageId: 'SENT1' }),
    ...overrides,
  };
  const tracked = Object.fromEntries(Object.entries(phases).map(([k, fn]) => [k, p => { order.push(k); return fn(p); }]));
  return { order, phases: tracked };
}

function sendSetup(overrides, extra = {}) {
  const { order, phases } = sendPhases(overrides);
  const t = setup({
    handler: pageHandler(phases, { 'Input.insertText': p => { order.push(`insert:${p.text}`); return {}; }, ...extra }),
  });
  return { ...t, order };
}

test('send returns quote_unsupported before any page action', async () => {
  const { engine, session } = sendSetup();
  await engine.attach();
  const before = session.calls.length;
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: 'hi', quote: 'Q1' }),
    { status: 'failed', code: 'quote_unsupported' });
  assert.equal(session.calls.length, before);
});

test('send runs open, verify, insert, click, confirm and returns the message id', async () => {
  const { engine, order, session } = sendSetup();
  await engine.attach();
  const out = await engine.send({ chatId: '1555000111@c.us', text: '  hi there\r\n', quote: null });
  assert.deepEqual(out, { status: 'sent', messageId: 'SENT1' });
  assert.deepEqual(order, ['open', 'verify', 'insert:hi there', 'click', 'confirm']);
  const click = session.calls.find(c => phaseOf(c.params?.expression ?? '') === 'click');
  assert.equal(click.opts.timeoutMs, 30_000);
  assert.equal(click.params.awaitPromise, true);
});

test('a CDP timeout while clicking makes send throw send_timeout (not retryable)', async () => {
  const { engine } = sendSetup({ click: () => { throw new CdpError('cdp_timeout', 'Runtime.evaluate timed out'); } });
  await engine.attach();
  await assert.rejects(engine.send({ chatId: '1555000111@c.us', text: 'hi' }),
    err => err instanceof BridgeError && err.code === 'send_timeout' && err.retryable === false);
});

test('send throws send_timeout when the confirm phase never finds the message', async () => {
  const { engine, order } = sendSetup({ confirm: () => value({ ok: false, pending: true }) });
  await engine.attach();
  await assert.rejects(engine.send({ chatId: '1555000111@c.us', text: 'hi' }), err => err.code === 'send_timeout');
  assert.ok(order.filter(p => p === 'confirm').length > 1);
});

test('send keeps confirming through transient CDP errors, then succeeds', async () => {
  let n = 0;
  const { engine } = sendSetup({
    confirm: () => { n++; if (n < 3) throw new CdpError('cdp_timeout', 'slow'); return value({ ok: true, messageId: 'S2' }); },
  });
  await engine.attach();
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: 'hi' }), { status: 'sent', messageId: 'S2' });
});

test('a chat mismatch at click fails closed without confirming', async () => {
  const { engine, order } = sendSetup({ click: () => value({ ok: false, code: 'chat_mismatch', cleared: true }) });
  await engine.attach();
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: 'hi' }), { status: 'failed', code: 'chat_mismatch' });
  assert.ok(!order.includes('confirm'));
});

test('a chat switch at click that cannot clear the target draft logs draft_left', async () => {
  const { engine, logs } = sendSetup({ click: () => value({ ok: false, code: 'chat_mismatch', cleared: false }) });
  await engine.attach();
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: 'hi' }), { status: 'failed', code: 'chat_mismatch' });
  assert.ok(logs.some(l => l.code === 'draft_left'));
});

test('a persistent chat mismatch at verify never types', async () => {
  const { engine, order } = sendSetup({ verify: () => value({ ok: false, pending: true, code: 'chat_mismatch' }) });
  await engine.attach();
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: 'hi' }), { status: 'failed', code: 'chat_mismatch' });
  assert.ok(!order.some(p => p.startsWith('insert')));
  assert.ok(order.filter(p => p === 'verify').length > 1);
});

test('a draft that never becomes ready is cleared and reported as chat_mismatch', async () => {
  const { engine, order } = sendSetup({ click: () => value({ ok: false, pending: true, code: 'chat_mismatch' }) });
  await engine.attach();
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: 'hi' }), { status: 'failed', code: 'chat_mismatch' });
  assert.equal(order.at(-1), 'clear');
  assert.ok(!order.includes('confirm'));
});

test('a failed insertText clears the composer and fails without clicking', async () => {
  const { engine, order } = sendSetup({}, { 'Input.insertText': () => { throw new CdpError('cdp_timeout', 'slow'); } });
  await engine.attach();
  const out = await engine.send({ chatId: '1555000111@c.us', text: 'hi' });
  assert.equal(out.status, 'failed');
  assert.ok(order.includes('clear'));
  assert.ok(!order.includes('click'));
});

test('send fails cleanly for empty text, an unknown chat and no session', async () => {
  const { engine } = sendSetup({ open: () => value({ ok: false, code: 'invalid_target' }) });
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: 'hi' }), { status: 'failed', code: 'engine_unavailable' });
  await engine.attach();
  assert.deepEqual(await engine.send({ chatId: '1555000111@c.us', text: '  ' }), { status: 'failed', code: 'empty_text' });
  assert.deepEqual(await engine.send({ chatId: '1555000999@c.us', text: 'hi' }), { status: 'failed', code: 'invalid_target' });
});

// --- probe -----------------------------------------------------------------------------------

test('probe evaluates the probe function and never types or sends', async () => {
  const { engine, session } = setup({
    handler: (method, params) => (method === 'Runtime.evaluate' && params.expression.startsWith('(function probe')
      ? value({ require: true, modules: {} }) : {}),
  });
  const out = await engine.probe();
  assert.equal(out.chrome, 'ok');
  assert.equal(out.tab, 'ok');
  assert.deepEqual(out.page, { require: true, modules: {} });
  const methods = session.calls.map(c => c.method);
  assert.ok(!methods.includes('Input.insertText'));
  assert.ok(!session.calls.some(c => /sendViaComposer|installListener/.test(c.params?.expression ?? '')));
  assert.equal(session.closed, true); // the temporary probe session is closed
});

test('loadMessages passes the page load diagnostics through', async () => {
  const diag = [{ count: 1, oldest: null, no_earlier: false, calls: 1, loader: true, stalled: true, error: null }];
  let reply = { messages: [], complete: false, calls: 1, diag };
  const { engine } = setup({
    handler: pageHandler({}, { evaluate: params => (params.expression.startsWith('(async function loadMessages') ? value(reply) : value(null)) }),
  });
  await engine.attach();
  assert.deepEqual(await engine.loadMessages('1555000111@c.us', 5), { messages: [], complete: false, diag });
  reply = { messages: [], complete: false, reason: 'chat_not_found' };
  assert.deepEqual(await engine.loadMessages('1555000111@c.us', 5),
    { messages: [], complete: false, diag: [{ reason: 'chat_not_found' }] });
});

test('probe adds the load self-test, and a failing self-test keeps the capability report', async () => {
  let loadReply = value({ ran: true, loader: true, arity: 2, chats: [], reason: null });
  const { engine } = setup({
    handler: (method, params) => {
      if (method !== 'Runtime.evaluate') return {};
      if (params.expression.startsWith('(function probe')) return value({ require: true });
      if (params.expression.startsWith('(async function probeLoad')) {
        assert.equal(params.awaitPromise, true);
        assert.match(params.expression, /\(3\)$/);
        return loadReply;
      }
      return {};
    },
  });
  const out = await engine.probe();
  assert.deepEqual(out.page, { require: true });
  assert.deepEqual(out.load, { ran: true, loader: true, arity: 2, chats: [], reason: null });
  loadReply = { exceptionDetails: { text: 'boom' } };
  const failed = await engine.probe();
  assert.deepEqual(failed.page, { require: true });
  assert.equal(failed.load.ran, false);
});

test('probe reports an unreachable Chrome', async () => {
  const { engine } = setup({ listTargets: async () => { throw new Error('down'); } });
  const out = await engine.probe();
  assert.equal(out.chrome, 'unreachable');
  assert.equal(out.page, null);
});

// --- ensureChrome ----------------------------------------------------------------------------

function spawnRecorder() {
  const spawned = [];
  const spawn = (cmd, args, opts) => {
    const child = { unrefed: false, handlers: {}, unref() { this.unrefed = true; }, on(e, fn) { this.handlers[e] = fn; return this; } };
    spawned.push({ cmd, args, opts, child });
    return child;
  };
  return { spawned, spawn };
}

test('ensureChrome spawns the command detached with backoff 5 s doubling to 5 min', async () => {
  const { spawned, spawn } = spawnRecorder();
  const cmd = ['/Applications/Chrome', '--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1'];
  const { engine, clock, logs } = setup({ listTargets: async () => { throw new Error('down'); }, chromeCmd: cmd, spawn });
  assert.equal(logs.length, 0);
  const first = await engine.ensureChrome();
  assert.equal(first.launched, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, '/Applications/Chrome');
  assert.deepEqual(spawned[0].args, cmd.slice(1));
  assert.deepEqual(spawned[0].opts, { detached: true, stdio: 'ignore' });
  assert.equal(spawned[0].opts.shell, undefined);
  assert.equal(spawned[0].child.unrefed, true);
  assert.equal(typeof spawned[0].child.handlers.error, 'function');
  assert.equal(first.retryAt - clock.now(), 5000);
  assert.equal((await engine.ensureChrome()).launched, false); // inside the backoff window
  const delays = [first.retryAt - clock.now()];
  for (let i = 0; i < 8; i++) {
    clock.set(delays.length ? clock.now() + delays.at(-1) : clock.now());
    const r = await engine.ensureChrome();
    assert.equal(r.launched, true);
    delays.push(r.retryAt - clock.now());
  }
  assert.deepEqual(delays, [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  assert.equal(spawned.length, 9);
});

test('ensureChrome does nothing when CDP answers or no command is set, and resets backoff', async () => {
  const { spawned, spawn } = spawnRecorder();
  let up = false;
  const { engine } = setup({ listTargets: async () => { if (!up) throw new Error('down'); return [TARGET]; }, chromeCmd: ['chrome', '--remote-debugging-address=127.0.0.1'], spawn });
  await engine.ensureChrome();
  up = true;
  assert.equal((await engine.ensureChrome()).launched, false);
  up = false;
  assert.equal((await engine.ensureChrome()).launched, true); // backoff reset once CDP answered
  assert.equal(spawned.length, 2);
  const none = setup({ listTargets: async () => { throw new Error('down'); }, spawn });
  assert.equal((await none.engine.ensureChrome()).launched, false);
});

test('ensureChrome warns when the command lacks the loopback bind flag', () => {
  const { logs } = setup({ chromeCmd: ['chrome', '--remote-debugging-port=9222'] });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'warn');
  assert.match(logs[0].message, /remote-debugging-address=127\.0\.0\.1/);
});

test('toArgv accepts arrays and JSON or quoted strings, never a shell', () => {
  assert.deepEqual(toArgv(['a', 'b c']), ['a', 'b c']);
  assert.deepEqual(toArgv('["a","b c"]'), ['a', 'b c']);
  assert.deepEqual(toArgv('"/Applications/Google Chrome" --flag=1 \'x y\''), ['/Applications/Google Chrome', '--flag=1', 'x y']);
  assert.throws(() => toArgv(''), BridgeError);
  assert.throws(() => toArgv('[1]'), BridgeError);
});
