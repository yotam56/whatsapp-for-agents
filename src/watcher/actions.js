// Executes queued requests (send, history) one at a time (spec 6.4, 6.5).
import { BridgeError } from '../errors.js';
import { HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT, OVERLAP_MS } from '../constants.js';
import { getMeta, withTx } from '../store/db.js';
import { messageKey } from '../ids.js';
import { activeFaults, raiseFault } from '../store/faults.js';
import { canonicalChat } from '../store/messages.js';
import { claimNextRequest, finishRequest, getRequest, parseRequest } from '../store/requests.js';
import { ingestMessage } from './ingest.js';

const DAY_MS = 24 * 60 * 60 * 1000;
// History look-back windows, widened until enough messages are loaded (0 = as far as the store goes).
const HISTORY_WINDOWS = [DAY_MS, 30 * DAY_MS, 0];
// Failures where nothing was sent and trying again later may work.
const RETRYABLE_SEND_CODES = new Set(['engine_unavailable', 'composer_busy']);

const MESSAGES = {
  account_restricted: 'WhatsApp reports this account is restricted; sending is blocked.',
  quote_unsupported: 'Quoting is not supported on this WhatsApp Web build.',
  chat_mismatch: 'The open chat did not match the target; nothing was sent.',
  composer_busy: 'The composer already held text; nothing was sent.',
  invalid_target: 'The chat is not known to WhatsApp Web.',
  engine_unavailable: 'WhatsApp Web is not attached; nothing was sent.',
  wrong_origin: 'The WhatsApp tab is not on web.whatsapp.com; nothing was sent.',
};
const errorFor = (code, retryable) => ({ code, message: MESSAGES[code] ?? `Send failed: ${code}.`, retryable });

function restricted(db) {
  return activeFaults(db).some(fault => fault.code === 'account_restricted');
}

function markUnknown(ctx, request, reason) {
  const { db, clock } = ctx;
  const now = clock.now();
  // The request becomes unknown together with its send_unknown fault, or neither changes.
  const marked = withTx(db, () => {
    // An echo may already have proved the send while engine.send was still waiting.
    if (getRequest(db, request.id)?.state === 'sent') return false;
    finishRequest(db, request.id, 'unknown', {
      error: { code: 'send_unknown', message: 'The send may or may not have happened; it will not be retried.', retryable: false },
    }, now);
    raiseFault(db, 'send_unknown', request.id, { request_id: request.id, chat: request.chat }, now);
    return true;
  });
  if (!marked) return;
  ctx.log?.({ level: 'warn', event: 'fault', code: 'send_unknown', key: request.id, reason });
}

async function runSend(ctx, engine, request) {
  const { db, clock } = ctx;
  if (restricted(db)) {
    finishRequest(db, request.id, 'failed', { error: errorFor('account_restricted', false) }, clock.now());
    return;
  }
  let outcome;
  try {
    outcome = await engine.send({ chatId: request.chat, text: request.payload.text, quote: request.payload.quote ?? null });
  } catch (error) {
    // send_timeout, or anything unexpected after the browser action began: the outcome is unknown.
    markUnknown(ctx, request, error?.code ?? 'send_threw');
    return;
  }
  if (outcome?.status === 'sent' && typeof outcome.messageId === 'string') {
    finishRequest(db, request.id, 'sent', { result: { message_id: outcome.messageId } }, clock.now());
    ctx.log?.({ level: 'info', event: 'sent', request_id: request.id, message_id: outcome.messageId });
  } else if (outcome?.status === 'failed') {
    const code = typeof outcome.code === 'string' ? outcome.code : 'send_failed';
    finishRequest(db, request.id, 'failed', { error: errorFor(code, RETRYABLE_SEND_CODES.has(code)) }, clock.now());
    ctx.log?.({ level: 'info', event: 'send_failed', request_id: request.id, code });
  } else {
    markUnknown(ctx, request, 'malformed_outcome');
  }
}

// Loads a chat's messages into the store. Only messages inside the coverage window
// (covered_until - overlap onwards) may wake, under the usual newness rule: older history,
// including messages delivered long ago whose rows were pruned, is recorded without waking.
async function runHistory(ctx, engine, request) {
  const { db, clock } = ctx;
  const limit = Math.max(1, Math.min(HISTORY_MAX_LIMIT, Math.trunc(request.payload.limit) || HISTORY_DEFAULT_LIMIT));
  const chat = canonicalChat(db, request.chat);
  let beforeTs = clock.now() + 1;
  if (request.payload.before) {
    const row = db.prepare('SELECT ts FROM messages WHERE key = ?').get(messageKey(chat, String(request.payload.before)));
    if (Number.isFinite(row?.ts)) beforeTs = row.ts;
  }
  const covered = Number(getMeta(db, 'covered_until') ?? getMeta(db, 'baseline_at'));
  const wakeFrom = Number.isFinite(covered) && covered > 0 ? covered - OVERLAP_MS : Infinity;
  let loaded = 0;
  for (const window of HISTORY_WINDOWS) {
    const since = window ? beforeTs - window : 0;
    const { messages } = await engine.loadMessages(request.chat, since);
    for (const msg of messages) {
      ingestMessage(ctx, msg, { catchUp: true, wake: Date.parse(msg.timestamp) >= wakeFrom });
    }
    loaded = messages.filter(msg => Date.parse(msg.timestamp) < beforeTs).length;
    if (loaded >= limit) break;
  }
  finishRequest(db, request.id, 'done', { result: { loaded } }, clock.now());
}

// Claims and runs requests until the queue is empty (or the watcher stops). One at a time:
// engine.send is not serialised internally. Never throws for a request's own failure.
// While ctx.ready() is false (fresh install, baseline pending) history requests stay queued:
// recording messages before the baseline would mark held live messages as seen.
export async function processRequests(ctx, engine) {
  const { db, clock } = ctx;
  let handled = 0;
  while (!ctx.stopping?.()) {
    const ready = ctx.ready ? ctx.ready() : true;
    const row = claimNextRequest(db, clock.now(), ready ? {} : { kinds: ['send'] });
    if (!row) break;
    handled++;
    let request;
    try {
      request = parseRequest(row);
    } catch {
      finishRequest(db, row.id, 'failed',
        { error: { code: 'invalid_request', message: 'The request payload is unreadable.', retryable: false } }, clock.now());
      continue;
    }
    if (request.kind === 'send') {
      await runSend(ctx, engine, request);
    } else if (request.kind === 'history') {
      try {
        await runHistory(ctx, engine, request);
      } catch (error) {
        finishRequest(db, request.id, 'failed', { error: {
          code: error instanceof BridgeError ? error.code : 'engine_unavailable',
          message: 'Could not load messages from WhatsApp Web.',
          retryable: true,
        } }, clock.now());
      }
    } else {
      finishRequest(db, request.id, 'failed',
        { error: { code: 'invalid_request', message: `Unknown request kind ${request.kind}.`, retryable: false } }, clock.now());
    }
  }
  return handled;
}
