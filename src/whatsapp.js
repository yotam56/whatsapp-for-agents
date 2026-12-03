import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const maxBodyBytes = 3 * 1024 * 1024;
const messageTypes = new Set(['text', 'image', 'video', 'audio', 'document']);

function array(value) {
  return Array.isArray(value) ? value : [];
}

export function fromWhatsApp(payload, { phoneNumberId, allowedSenders }) {
  const notifications = [];
  if (payload?.object !== 'whatsapp_business_account') return notifications;
  for (const entry of array(payload.entry)) {
    for (const change of array(entry?.changes)) {
      const value = change?.value;
      if (change?.field !== 'messages' || value?.metadata?.phone_number_id !== phoneNumberId) continue;
      for (const message of array(value.messages)) {
        if (typeof message?.id !== 'string' || message.id.length === 0 || !messageTypes.has(message.type)) continue;
        if (!allowedSenders.has(message.from) && !allowedSenders.has(message.from_user_id)) continue;
        if (typeof message.timestamp !== 'string' || !/^\d{1,10}$/.test(message.timestamp)) continue;
        notifications.push({
          id: createHash('sha256').update(phoneNumberId).update('\0').update(message.id).digest('hex'),
          receivedAt: new Date(Number(message.timestamp) * 1000).toISOString(),
        });
      }
    }
  }
  return notifications;
}

function matches(secret, received) {
  return secret.length === received.length && timingSafeEqual(secret, received);
}

function reply(response, status, body = '') {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(body);
}

export function createWhatsAppServer(config, { enqueue, wake, onError = () => {} }) {
  const verification = Buffer.from(config.verifyToken);
  async function handle(request, response) {
    let url;
    try {
      if (!request.url?.startsWith('/') || request.url.startsWith('//')) return reply(response, 400);
      url = new URL(request.url, 'http://localhost');
    } catch {
      return reply(response, 400);
    }
    if (url.pathname === '/healthz' && request.method === 'GET') return reply(response, 200, 'ok');
    if (url.pathname !== '/webhook') return reply(response, 404);

    if (request.method === 'GET') {
      const token = Buffer.from(url.searchParams.get('hub.verify_token') ?? '');
      const challenge = url.searchParams.get('hub.challenge');
      if (url.searchParams.get('hub.mode') === 'subscribe' && challenge && matches(verification, token)) {
        return reply(response, 200, challenge);
      }
      return reply(response, 403);
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'GET, POST');
      return reply(response, 405);
    }
    const signature = request.headers['x-hub-signature-256'];
    if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(signature)) {
      return reply(response, 403);
    }
    const contentLength = Number(request.headers['content-length'] ?? 0);
    if (contentLength > maxBodyBytes) {
      response.setHeader('connection', 'close');
      return reply(response, 413);
    }
    const hmac = createHmac('sha256', config.appSecret);
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > maxBodyBytes) {
        response.setHeader('connection', 'close');
        return reply(response, 413);
      }
      hmac.update(chunk);
      chunks.push(chunk);
    }
    const expected = hmac.digest();
    if (!matches(expected, Buffer.from(signature.slice(7), 'hex'))) return reply(response, 403);
    const raw = Buffer.concat(chunks, length);

    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply(response, 400);
    }
    const notifications = fromWhatsApp(payload, config);
    enqueue(notifications);
    reply(response, 200);
    if (notifications.length > 0) wake();
  }

  return createServer({
    requestTimeout: 15_000,
    headersTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
  }, (request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) reply(response, 500);
      onError();
    });
  });
}
