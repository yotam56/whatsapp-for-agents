import test from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, postWebhook } from '../../src/delivery/webhook.js';

const target = { url: 'https://example.test/hook', key: 'secret-key', version: '9.9.9' };
const envelope = { object: 'whatsapp_web', type: 'message', event: { id: 'evt_1' } };
const respond = status => async () => ({ status });

test('a 204 is success', async () => {
  const r = await postWebhook(target, envelope, { eventId: 'evt_1', attempt: 1, fetch: respond(204) });
  assert.deepEqual(r, { ok: true, status: 204, retryable: false, error: null });
});

test('a 302 is not followed and not retryable', async () => {
  let init;
  const r = await postWebhook(target, envelope, { eventId: 'e', attempt: 1, fetch: async (u, i) => { init = i; return { status: 302 }; } });
  assert.equal(r.ok, false);
  assert.equal(r.retryable, false);
  assert.equal(init.redirect, 'manual');
});

test('a slow 2xx within the timeout is success without reading the body', async () => {
  const fetch = async () => ({ status: 200, text: () => { throw new Error('body read'); }, json: () => { throw new Error('body read'); } });
  assert.equal((await postWebhook(target, envelope, { fetch })).ok, true);
});

test('408, 429 and 5xx are retryable; other 4xx are not', async () => {
  for (const s of [408, 429, 500, 503]) assert.equal((await postWebhook(target, envelope, { fetch: respond(s) })).retryable, true, String(s));
  for (const s of [400, 401, 404, 410]) assert.equal((await postWebhook(target, envelope, { fetch: respond(s) })).retryable, false, String(s));
});

test('a thrown error and a timeout are retryable', async () => {
  const thrown = await postWebhook(target, envelope, { fetch: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(thrown.retryable, true);
  assert.equal(thrown.ok, false);
  const timeout = await postWebhook(target, envelope, {
    fetch: async () => { throw new DOMException('timed out', 'TimeoutError'); },
  });
  assert.equal(timeout.retryable, true);
  assert.equal(timeout.error, 'timeout');
});

test('sends the required headers and the key never appears in the body', async () => {
  let url, init;
  await postWebhook(target, envelope, { eventId: 'evt_1', attempt: 3, fetch: async (u, i) => { url = u; init = i; return { status: 200 }; } });
  assert.equal(url, target.url);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer secret-key');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.headers['User-Agent'], 'whatsapp-for-agents/9.9.9');
  assert.equal(init.headers['X-Event-Id'], 'evt_1');
  assert.equal(init.headers['X-Delivery-Attempt'], '3');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.body.includes('secret-key'), false);
  assert.deepEqual(JSON.parse(init.body), envelope);
});

test('event headers are omitted without an event id', async () => {
  let init;
  await postWebhook(target, envelope, { fetch: async (u, i) => { init = i; return { status: 200 }; } });
  assert.equal('X-Event-Id' in init.headers, false);
  assert.equal('X-Delivery-Attempt' in init.headers, false);
});

test('backoffMs doubles, is jittered +-20 % and caps at 5 min', () => {
  assert.equal(backoffMs(1, () => 0.5), 2000);
  assert.equal(backoffMs(2, () => 0.5), 4000);
  assert.equal(backoffMs(1, () => 0), 1600);
  assert.equal(backoffMs(1, () => 0.999999), 2400);
  for (let i = 0; i < 200; i++) {
    const v = backoffMs(1);
    assert.ok(v >= 1600 && v <= 2400, String(v));
  }
  assert.ok(backoffMs(20) <= 360000);
  assert.equal(backoffMs(20, () => 0.5), 300000);
});

test('the response body is cancelled unread, and a failing cancel never changes the outcome', async () => {
  for (const status of [200, 401]) {
    let cancelled = 0;
    const body = { cancel: () => { cancelled++; return Promise.resolve(); } };
    const r = await postWebhook(target, envelope, { fetch: async () => ({ status, body }) });
    assert.equal(cancelled, 1, String(status));
    assert.equal(r.status, status);
  }
  const rejects = { cancel: () => Promise.reject(new Error('already used')) };
  assert.equal((await postWebhook(target, envelope, { fetch: async () => ({ status: 204, body: rejects }) })).ok, true);
  const throws = { cancel: () => { throw new Error('locked'); } };
  assert.equal((await postWebhook(target, envelope, { fetch: async () => ({ status: 204, body: throws }) })).ok, true);
  const never = { cancel: () => new Promise(() => {}) };
  assert.equal((await postWebhook(target, envelope, { fetch: async () => ({ status: 204, body: never }) })).ok, true);
});
