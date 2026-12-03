import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { startBridge } from '../src/service.js';
import { createWhatsAppServer, fromWhatsApp } from '../src/whatsapp.js';

const config = {
  appSecret: 'fixture-app-secret',
  verifyToken: 'fixture-verify-token',
  phoneNumberId: '123456',
  allowedSenders: new Set(['15550000001', 'US.00001']),
};
const example = {
  id: 'wamid.fixture',
  from: '15550000001',
  timestamp: '1796207400',
  type: 'text',
  text: { body: 'A private test message' },
};
const change = (messages, phoneNumberId = config.phoneNumberId) => ({
  field: 'messages',
  value: { metadata: { phone_number_id: phoneNumberId }, messages },
});
const payload = (...changes) => ({ object: 'whatsapp_business_account', entry: [{ changes }] });

test('recognizes only configured senders and recipients, including business-scoped user IDs', () => {
  const notifications = fromWhatsApp(payload(
    change([example, { ...example, id: 'wamid.unknown', from: '15550000002' }]),
    change([{ ...example, id: 'wamid.bsuid', from: undefined, from_user_id: 'US.00001' }]),
    change([example], '654321'),
    change(undefined),
    change([{ ...example, type: 'system' }, { ...example, type: 'reaction' }, { ...example, timestamp: 'invalid' }]),
  ), config);
  assert.equal(notifications.length, 2);
  assert.notEqual(notifications[0].id, notifications[1].id);
  assert.match(notifications[0].id, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(notifications[0]).sort(), ['id', 'receivedAt']);
});

test('checks the callback token and signature and acknowledges only after storage', async (t) => {
  let writes = 0;
  let wakes = 0;
  const server = createWhatsAppServer(config, {
    enqueue(notifications) {
      assert.equal(notifications.length, 1);
      if (++writes === 1) throw new Error('Simulated unavailable storage');
    },
    wake: () => { wakes++; },
  });
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/webhook`;
  const challenge = '?hub.mode=subscribe&hub.challenge=1234&hub.verify_token=';
  const verified = await fetch(url + challenge + config.verifyToken);
  assert.equal(verified.status, 200);
  assert.equal(await verified.text(), '1234');
  assert.equal((await fetch(url + challenge + 'wrong')).status, 403);

  const body = JSON.stringify(payload(change([example])));
  const signature = createHmac('sha256', config.appSecret).update(body).digest('hex');
  const post = (data) => fetch(url, {
    method: 'POST',
    body: data,
    headers: { 'x-hub-signature-256': `sha256=${signature}` },
  });
  assert.equal((await post(body + ' ')).status, 403);
  assert.equal(writes, 0);
  assert.equal((await post(body)).status, 500);
  assert.equal(wakes, 0);
  assert.equal((await post(body)).status, 200);
  assert.equal(wakes, 1);
});

test('concurrent deliveries of the same provider message wake the agent once', async (t) => {
  const deliveries = [];
  const bridge = await startBridge(config, async (event) => {
    deliveries.push(event);
  }, { dbPath: ':memory:', host: '127.0.0.1', port: 0 });
  t.after(() => bridge.close());
  const body = JSON.stringify(payload(change([example])));
  const signature = createHmac('sha256', config.appSecret).update(body).digest('hex');
  const post = () => fetch(`http://127.0.0.1:${bridge.address.port}/webhook`, {
    method: 'POST',
    body,
    headers: { 'x-hub-signature-256': `sha256=${signature}` },
  });
  const responses = await Promise.all([post(), post()]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.deepEqual(deliveries, [{
    type: 'whatsapp.message.received',
    ...fromWhatsApp(payload(change([example])), config)[0],
  }]);
});

test('malformed targets and oversized signed requests are rejected before enqueueing', async t => {
  const server = createWhatsAppServer(config, { enqueue: assert.fail, wake: assert.fail });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const send = (path, headers) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.address().port, method: 'POST', path, headers }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await send('//external.example/webhook'), 400);
  assert.equal(await send('/webhook', { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
    'content-length': 3 * 1024 * 1024 + 1 }), 413);
});
