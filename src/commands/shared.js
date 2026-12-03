// Helpers shared by the command modules. Every command exports
//   async run({ config, args, stdin, db, now, sleep, engineFactory }) -> { output, exitCode = 0 }
// and throws BridgeError for failures. `now` returns epoch ms; `sleep(ms)` is injectable so tests
// never wait in real time.
import { parseArgs } from 'node:util';
import { HEARTBEAT_ALIVE_MS, SEND_WAIT_MS, TEXT_MAX_CODE_POINTS } from '../constants.js';
import { BridgeError } from '../errors.js';
import { codePointLength, normalizeText, parseChatId, textHash } from '../ids.js';
import { createWhatsAppWebEngine } from '../engine/whatsapp-web/engine.js';
import { getMeta } from '../store/db.js';
import { createHistoryRequest, createSend, getRequest, parseRequest } from '../store/requests.js';

export const POLL_MS = 100;
const FINAL_STATES = new Set(['sent', 'failed', 'unknown', 'done']);

export const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Strict option parsing; any problem is a `usage` error.
export function parse(args, options = {}, { min = 0, max = 0, name = 'command' } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new BridgeError('usage', `${name}: ${error.message.split('\n')[0]}`);
  }
  const n = parsed.positionals.length;
  if (n < min || n > max) {
    throw new BridgeError('usage', `${name}: expected ${min === max ? min : `${min} to ${max}`} argument(s), got ${n}.`);
  }
  return parsed;
}

export function intOption(value, { name, min, max, fallback }) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min) {
    throw new BridgeError('usage', `${name} must be an integer of at least ${min}.`);
  }
  return Math.min(Number(value), max);
}

export function heartbeatAge(db, now) {
  const raw = getMeta(db, 'heartbeat_at');
  const at = raw === null ? NaN : Number(raw);
  return Number.isFinite(at) ? now - at : null;
}

export const watcherAlive = (db, now) => {
  const age = heartbeatAge(db, now);
  return age !== null && age < HEARTBEAT_ALIVE_MS;
};

// stdin: a string, `{ text, isTTY }`, or a readable stream (with `isTTY`). Never read from a TTY.
export async function readText(stdin) {
  if (stdin === null || stdin === undefined || stdin.isTTY) {
    throw new BridgeError('stdin_required', 'Provide the message text on standard input (for example, pipe it in).');
  }
  if (typeof stdin === 'string') return stdin;
  if (typeof stdin.text === 'string') return stdin.text;
  const chunks = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > TEXT_MAX_CODE_POINTS * 4 + 16) {
      throw new BridgeError('text_too_long', `Text is longer than ${TEXT_MAX_CODE_POINTS} characters.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Reads and validates the outgoing text: one trailing newline run is dropped.
export async function readMessageText(stdin) {
  const text = (await readText(stdin)).replace(/[\r\n]+$/, '');
  if (normalizeText(text) === '') throw new BridgeError('empty_text', 'The message text is empty.');
  if (codePointLength(text) > TEXT_MAX_CODE_POINTS) {
    throw new BridgeError('text_too_long', `Text is longer than ${TEXT_MAX_CODE_POINTS} characters.`);
  }
  return text;
}

export const targetChat = input => {
  if (input === undefined) throw new BridgeError('usage', 'A chat id is required.');
  return parseChatId(input);
};

export async function waitForRequest(db, id, { now, sleep = defaultSleep, timeoutMs = SEND_WAIT_MS }) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const request = parseRequest(getRequest(db, id));
    if (FINAL_STATES.has(request.state)) return request;
    if (now() >= deadline) return request;
    await sleep(POLL_MS);
  }
}

const NOT_RUNNING = () => new BridgeError('watcher_not_running',
  'The watcher is not running. Start it with `whatsapp-for-agents watch` and retry.', { retryable: true });

// Queues a send (or finds the one this idempotency key made) and reports its outcome.
export async function submitSend({ db, now, sleep }, { chat, text, quote = null, eventId = null, key = null }) {
  let request = null;
  if (key) {
    request = db.prepare('SELECT * FROM requests WHERE idempotency_key = ?').get(key) ?? null;
    if (request && (request.kind !== 'send' || request.chat !== chat || request.text_hash !== textHash(text))) {
      throw new BridgeError('idempotency_conflict', 'This idempotency key was already used for a different message.');
    }
  }
  if (!request) {
    if (!watcherAlive(db, now())) throw NOT_RUNNING();
    request = createSend(db, { chat, text, quote, eventId, idempotencyKey: key, now: now() });
  }
  const done = await waitForRequest(db, request.id, { now, sleep });
  if (done.state === 'sent') return { status: 'sent', message_id: done.result?.message_id ?? null };
  if (done.state === 'failed') {
    const error = done.error ?? {};
    throw new BridgeError(error.code || 'send_failed', error.message || 'The send failed.', {
      retryable: Boolean(error.retryable),
      detail: error.code === 'rate_limited' ? { retry_after_ms: done.result?.retry_after_ms ?? null } : undefined,
    });
  }
  if (done.state === 'unknown') {
    throw new BridgeError('send_unknown',
      `It is unknown whether the message was sent (request ${done.id}). Do not resend it; check the chat, then run resolve.`,
      { detail: { request_id: done.id } });
  }
  throw new BridgeError('send_pending',
    `The send is still queued or in progress (request ${done.id}). Do not resend it; check \`status\` later.`,
    { detail: { request_id: done.id } });
}

// Asks the watcher to load a chat's history and waits for it. Never throws: the caller answers
// from what is stored either way.
export async function fetchHistory({ db, now, sleep }, { chat, limit, before = null }) {
  if (!watcherAlive(db, now())) return false;
  const request = createHistoryRequest(db, { chat, limit, before, now: now() });
  const done = await waitForRequest(db, request.id, { now, sleep });
  return done.state === 'done';
}

export const defaultEngineFactory = (config, log) =>
  createWhatsAppWebEngine({ port: config.port, chromeCmd: config.chromeCmd, log });
