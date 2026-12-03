export function notificationFrom(input) {
  if (typeof input?.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(input.id)) {
    throw new Error('Use an opaque notification ID of 1 to 200 letters, digits, dots, underscores, colons, or hyphens.');
  }
  if (typeof input.receivedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(input.receivedAt)) {
    throw new Error('Use a UTC receivedAt timestamp such as 2026-12-02T10:30:00Z.');
  }
  const time = new Date(input.receivedAt);
  const canonical = input.receivedAt.includes('.') ? input.receivedAt : input.receivedAt.replace('Z', '.000Z');
  if (Number.isNaN(time.getTime()) || time.toISOString() !== canonical) {
    throw new Error('receivedAt must be a valid calendar time.');
  }
  return { type: 'whatsapp.message.received', id: input.id, receivedAt: time.toISOString() };
}

export function grokBotSender({ url, key }, send = fetch) {
  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error('Set GROKBOT_WEBHOOK_URL to the HTTPS URL for your Grok Bot routine.');
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error('Set GROKBOT_WEBHOOK_URL to the HTTPS URL for your Grok Bot routine.');
  }
  if (!key || !/^[!-~]+$/.test(key)) throw new Error('Set GROKBOT_WEBHOOK_KEY to the routine webhook key.');

  return async (notification) => {
    let response;
    try {
      response = await send(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(notification),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw Object.assign(new Error('Could not confirm webhook delivery. Check the routine history before retrying.'), { retryable: true });
    }
    void response.body?.cancel().catch(() => {});
    const healthEvent = ['whatsapp.fault', 'whatsapp.recovered'].includes(notification.type);
    if (healthEvent ? response.status !== 200 : response.status < 200 || response.status >= 300) {
      throw Object.assign(new Error(`Grok Bot returned HTTP ${response.status}. Check the routine settings and run history.`),
        { retryable: response.status === 429 || response.status >= 500 });
    }
  };
}
