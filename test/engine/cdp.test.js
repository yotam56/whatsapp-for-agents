import test from 'node:test';
import assert from 'node:assert/strict';
import { CdpSession, CdpError, listTargets } from '../../src/engine/whatsapp-web/cdp.js';

const page = (over = {}) => ({
  id: 'T1', type: 'page', url: 'https://web.whatsapp.com/',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/T1', ...over,
});

test('listTargets keeps only loopback WhatsApp Web pages', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => [
      page(),
      page({ id: 'T2', url: 'https://example.test/' }),
      page({ id: 'T3', webSocketDebuggerUrl: 'ws://10.0.0.5:9222/devtools/page/T3' }),
      page({ id: 'T4', type: 'service_worker' }),
      page({ id: 'T5', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/T5' }),
      page({ id: 'T6', webSocketDebuggerUrl: 'not a url' }),
    ] };
  };
  const out = await listTargets(9222, { fetch });
  assert.deepEqual(out.map(t => t.id), ['T1']);
  assert.equal(calls[0].url, 'http://127.0.0.1:9222/json/list');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal);
});

test('listTargets throws a CdpError when the endpoint is unavailable', async () => {
  await assert.rejects(listTargets(9222, { fetch: async () => ({ ok: false }) }), CdpError);
  await assert.rejects(listTargets(9222, { fetch: async () => { throw new Error('ECONNREFUSED'); } }), CdpError);
});

// Minimal stand-in for the global WebSocket (an EventTarget with send/close).
class FakeSocket extends EventTarget {
  static last = null;
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    FakeSocket.last = this;
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.dispatchEvent(new Event('close')); }
  reply(obj) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(obj) })); }
}

test('CdpSession refuses non-loopback debugger URLs', async () => {
  await assert.rejects(CdpSession.connect('ws://10.0.0.5:9222/devtools/page/T1', { WebSocket: FakeSocket }), CdpError);
  await assert.rejects(CdpSession.connect('wss://127.0.0.1:9222/devtools/page/T1', { WebSocket: FakeSocket }), CdpError);
});

test('CdpSession matches responses by id, emits events and rejects CDP errors', async () => {
  const session = await CdpSession.connect('ws://127.0.0.1:9222/devtools/page/T1', { WebSocket: FakeSocket });
  const socket = FakeSocket.last;
  const events = [];
  session.on('Runtime.bindingCalled', p => events.push(p));
  const a = session.call('Runtime.evaluate', { expression: '1' });
  const b = session.call('Runtime.addBinding', { name: 'x' });
  assert.deepEqual(socket.sent.map(m => [m.id, m.method]), [[1, 'Runtime.evaluate'], [2, 'Runtime.addBinding']]);
  socket.reply({ id: 2, error: { message: 'nope' } });
  socket.reply({ method: 'Runtime.bindingCalled', params: { name: 'x', payload: '{}' } });
  socket.reply({ id: 1, result: { result: { value: 1 } } });
  assert.deepEqual(await a, { result: { value: 1 } });
  await assert.rejects(b, err => err instanceof CdpError && err.code === 'cdp_error');
  assert.deepEqual(events, [{ name: 'x', payload: '{}' }]);
  session.close();
});

test('CdpSession times out calls and rejects pending calls on close', async () => {
  const session = await CdpSession.connect('ws://127.0.0.1:9222/devtools/page/T1', { WebSocket: FakeSocket });
  await assert.rejects(session.call('Runtime.evaluate', {}, { timeoutMs: 5 }), err => err.code === 'cdp_timeout');
  let closed = false;
  session.on('close', () => { closed = true; });
  const pending = session.call('Runtime.evaluate', {}, { timeoutMs: 1000 });
  FakeSocket.last.close();
  await assert.rejects(pending, err => err.code === 'cdp_closed');
  assert.equal(closed, true);
  assert.equal(session.closed, true);
  await assert.rejects(session.call('Runtime.enable'), err => err.code === 'cdp_closed');
});

test('CdpSession.connect fails when the socket closes before opening', async () => {
  class Refused extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('error'))); }
    close() {}
  }
  await assert.rejects(CdpSession.connect('ws://127.0.0.1:9222/devtools/page/T1', { WebSocket: Refused }),
    err => err.code === 'cdp_closed');
});
