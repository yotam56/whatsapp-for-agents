import { once } from 'node:events';
import { notificationFrom } from './grokbot.js';
import { openInbox } from './inbox.js';
import { createWhatsAppServer } from './whatsapp.js';

export function whatsAppConfig(env) {
  const { WHATSAPP_APP_SECRET: appSecret, WHATSAPP_VERIFY_TOKEN: verifyToken,
    WHATSAPP_PHONE_NUMBER_ID: phoneNumberId, WHATSAPP_ALLOWED_SENDERS: senders } = env;
  if (!appSecret?.trim()) throw new Error('Set WHATSAPP_APP_SECRET to the Meta app secret.');
  if (!verifyToken?.trim()) throw new Error('Set WHATSAPP_VERIFY_TOKEN to a private verification token.');
  if (!/^\d+$/.test(phoneNumberId ?? '')) throw new Error('Set WHATSAPP_PHONE_NUMBER_ID to the numeric Meta phone number ID.');
  const allowedSenders = new Set(senders?.split(',').map((sender) => sender.trim()));
  if (allowedSenders.size === 0 || [...allowedSenders].some((sender) =>
    !/^(?:[1-9]\d{0,14}|[A-Z]{2}\.[A-Za-z0-9]{1,128})$/.test(sender))) {
    throw new Error('Set WHATSAPP_ALLOWED_SENDERS to comma-separated WhatsApp numbers or business-scoped user IDs.');
  }
  return { appSecret: appSecret.trim(), verifyToken: verifyToken.trim(), phoneNumberId, allowedSenders };
}

export async function startBridge(config, send, { dbPath, host, port }) {
  const inbox = openInbox(dbPath);
  let inFlight;
  let stopping = false;

  async function deliverPending() {
    while (!stopping) {
      const event = inbox.claim(Date.now(), true);
      if (!event) return;
      let reason = null;
      let retryable = false;
      try {
        await send(notificationFrom(event));
      } catch (error) {
        reason = 'Webhook delivery failed';
        retryable = error?.retryable === true;
      }
      const queued = inbox.finish(event, reason, { retryable });
      if (reason !== null && !queued) console.error(`Held notification ${event.id}. Run status for details.`);
    }
  }

  function wake() {
    if (stopping || inFlight) return;
    inFlight = deliverPending()
      .catch(() => console.error('Could not update the inbox. Check the database and disk.'))
      .finally(() => { inFlight = undefined; });
  }

  const server = createWhatsAppServer(config, {
    enqueue: (notifications) => inbox.enqueue(notifications),
    wake,
    onError: () => console.error('Could not accept a webhook request.'),
  });
  try {
    const listening = once(server, 'listening');
    server.listen(port, host);
    await listening;
  } catch (error) {
    inbox.close();
    throw error;
  }
  const interval = setInterval(wake, 1000);
  wake();
  return {
    address: server.address(),
    async close() {
      stopping = true;
      clearInterval(interval);
      await new Promise((resolve) => server.close(resolve));
      await inFlight;
      inbox.close();
    },
  };
}
