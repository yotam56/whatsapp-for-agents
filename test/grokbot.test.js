import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grokBotSender, notificationFrom } from '../src/grokbot.js';

const example = { id: 'example-001', receivedAt: '2026-12-02T10:30:00Z' };
const config = { url: 'https://example.com/webhook', key: 'test-key' };

test('builds a wake-up event without forwarding message or sender data', () => {
  assert.deepEqual(notificationFrom({ ...example, body: 'private text', sender: 'private sender' }), {
    type: 'whatsapp.message.received',
    id: 'example-001',
    receivedAt: '2026-12-02T10:30:00.000Z',
  });
  assert.equal(notificationFrom({ ...example, receivedAt: '2026-12-02T10:30:00.123Z' }).receivedAt,
    '2026-12-02T10:30:00.123Z');
});

test('rejects invalid event IDs and timestamps', () => {
  assert.throws(() => notificationFrom({ ...example, id: 'two words' }), /notification ID/);
  assert.throws(() => notificationFrom({ ...example, receivedAt: '2026-02-31T10:30:00Z' }), /valid calendar time/);
});

test('posts the event over HTTPS with the routine key and refuses redirects', async () => {
  const notification = notificationFrom(example);
  const send = grokBotSender(config, async (url, request) => {
    assert.equal(url.href, config.url);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.authorization, 'Bearer test-key');
    assert.equal(request.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(request.body), notification);
    assert.equal(request.redirect, 'error');
    return new Response(null, { status: 200 });
  });
  await send(notification);
});

test('keeps the secret out of errors and does not retry uncertain delivery', async () => {
  const notification = notificationFrom(example);
  let attempts = 0;
  const fail = grokBotSender(config, async () => {
    attempts++;
    throw new Error('test-key');
  });
  await assert.rejects(fail(notification), /Could not confirm webhook delivery/);
  assert.equal(attempts, 1);
  const unexpected = grokBotSender(config, async () => {
    return new Response('test-key', { status: 202 });
  });
  await unexpected(notification);
  await assert.rejects(unexpected({ ...notification, type: 'whatsapp.fault' }), /HTTP 202/);
  assert.throws(() => grokBotSender({ ...config, url: 'http://example.com' }), /HTTPS URL/);
});
