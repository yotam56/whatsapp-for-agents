import { BACKOFF_BASE_MS, BACKOFF_JITTER, BACKOFF_MAX_MS, WEBHOOK_TIMEOUT_MS } from '../constants.js';

// POSTs one envelope. Never throws: the outcome says whether the caller should retry.
// 3xx is not followed (redirect: 'manual') and is not retryable. The response body is never read;
// it is cancelled.
export async function postWebhook({ url, key, version }, envelope, { eventId, attempt, fetch = globalThis.fetch } = {}) {
  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    'User-Agent': `whatsapp-for-agents/${version}`,
  };
  if (eventId) {
    headers['X-Event-Id'] = eventId;
    headers['X-Delivery-Attempt'] = String(attempt ?? 1);
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(envelope),
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    const status = response.status;
    // The body is never read: cancel it so the connection is released. Not awaited, never throws.
    try { Promise.resolve(response.body?.cancel?.()).catch(() => {}); } catch { /* locked or already used */ }
    if (status >= 200 && status < 300) return { ok: true, status, retryable: false, error: null };
    const retryable = status === 408 || status === 429 || status >= 500;
    return { ok: false, status, retryable, error: `HTTP ${status}` };
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'timeout' : (error?.message || String(error));
    return { ok: false, status: null, retryable: true, error: reason };
  }
}

// 2 s doubling to 5 min, with +-20 % jitter. `random` returns [0, 1).
export function backoffMs(attempt, random = Math.random) {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (1 + BACKOFF_JITTER * (2 * random() - 1)));
}
