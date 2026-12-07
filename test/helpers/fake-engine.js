// A scriptable stand-in for the whatsapp_web engine. It mirrors the contract of
// src/engine/whatsapp-web/engine.js: attach, health (with `attached`), onMessage, listChats,
// loadMessages, send, probe, close, ensureChrome. No browser, no network.
import { BridgeError } from '../../src/errors.js';

export const ACCOUNT = { id: '1999000@c.us', phone: '1999000' };

// A normalized message (spec 7 shape) for tests.
export function message({ id, chat = '1555000@c.us', ts, text = 'hello', type = 'text', fromMe = false, from, name = 'Contact' }) {
  const out = {
    id,
    chat: { id: chat, type: chat.endsWith('@g.us') ? 'group' : 'direct', name },
    from: from ?? (fromMe
      ? { id: ACCOUNT.id, phone: ACCOUNT.phone, name: null, lid: null }
      : { id: chat, phone: chat.endsWith('@c.us') ? chat.split('@')[0] : null, name, lid: null }),
    from_me: fromMe,
    timestamp: new Date(ts).toISOString(),
    type,
    raw_type: type === 'text' ? 'chat' : type,
  };
  if (type === 'text') out.text = { body: text };
  return out;
}

const unavailable = () => new BridgeError('engine_unavailable', 'The engine is not attached to WhatsApp Web.', { retryable: true });

export class FakeEngine {
  constructor({ account = ACCOUNT, clock = null } = {}) {
    this.account = account;
    this.now = clock ? () => clock.now() : null; // timestamps for send echoes
    this.attached = false;
    this.attachFault = null; // set to a fault code to make attach() fail
    this.view = { chrome: 'ok', tab: 'ok', store: true, listener: 'store', state: 'CONNECTED', syncing: false,
      socket: { state: 'CONNECTED', stalled: false, reconnect: null, attemptAt: null, stream: null }, version: '2.3000.0' };
    this.chats = new Map(); // id -> { id, name, type, messages: [] }
    this.incomplete = new Set(); // chat ids whose loadMessages reports complete: false
    this.loadFails = new Set(); // chat ids whose loadMessages throws
    this.loadDiag = new Map(); // chat id -> diag array returned with an incomplete load
    this.listenerSince = null; // health().listenerSince while attached: when the listener was installed
    this.sendScript = []; // outcomes, consumed in order (see send)
    this.sends = [];
    this.calls = { attach: 0, health: 0, listChats: [], loadMessages: [], ensureChrome: 0, close: 0 };
    this.subscribers = new Set();
    this.nextId = 1;
  }

  // Store only: as if WhatsApp Web holds the message but the listener missed it.
  store(msg) {
    const chat = this.chats.get(msg.chat.id) ?? { id: msg.chat.id, name: msg.chat.name, type: msg.chat.type, messages: [] };
    chat.messages = chat.messages.filter(m => m.id !== msg.id);
    chat.messages.push(msg);
    chat.messages.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    this.chats.set(chat.id, chat);
    return msg;
  }

  // Store and listener: a live `add` (or `change:type` for an id already stored).
  emit(msg) {
    this.store(msg);
    if (this.attached) for (const cb of [...this.subscribers]) cb(msg);
    return msg;
  }

  disconnect() { this.attached = false; }

  async attach() {
    this.calls.attach++;
    if (this.view.chrome !== 'ok') return { ok: false, fault: 'chrome_unreachable' };
    if (this.view.tab === 'missing') return { ok: false, fault: 'whatsapp_tab_missing' };
    if (this.view.tab === 'multiple') return { ok: false, fault: 'multiple_whatsapp_tabs' };
    if (this.attachFault) return { ok: false, fault: this.attachFault };
    this.attached = true;
    return { ok: true };
  }

  async health() {
    this.calls.health++;
    const base = { chrome: 'ok', tab: 'ok', attached: false, store: false, listener: 'unavailable',
      state: null, syncing: null, socket: null, version: null, account: null, listenerSince: null };
    if (this.view.chrome !== 'ok') return { ...base, chrome: 'unreachable', tab: 'missing' };
    if (this.view.tab !== 'ok') return { ...base, tab: this.view.tab };
    if (!this.attached) return base;
    return { ...base, ...this.view, attached: true, account: this.account, listenerSince: this.listenerSince };
  }

  onMessage(cb) {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  }

  async listChats(sinceMs) {
    this.calls.listChats.push(sinceMs);
    if (!this.attached) throw unavailable();
    const out = [];
    for (const chat of this.chats.values()) {
      const lastTs = Math.max(...chat.messages.map(m => Date.parse(m.timestamp)));
      if (lastTs >= sinceMs) out.push({ id: chat.id, name: chat.name, type: chat.type, lastTs });
    }
    return out;
  }

  async loadMessages(chatId, sinceMs) {
    this.calls.loadMessages.push({ chatId, sinceMs });
    if (!this.attached || this.loadFails.has(chatId)) throw unavailable();
    const chat = this.chats.get(chatId);
    if (!chat) return { messages: [], complete: false };
    const messages = chat.messages.filter(m => Date.parse(m.timestamp) >= sinceMs);
    const out = { messages: messages.map(m => structuredClone(m)), complete: !this.incomplete.has(chatId) };
    if (this.loadDiag.has(chatId)) out.diag = this.loadDiag.get(chatId);
    return out;
  }

  // Outcomes in sendScript, in order:
  //   { status: 'sent', messageId?, echo?: true } (default when the script is empty; echoes like WhatsApp Web)
  //   { status: 'failed', code }
  //   'timeout' (throws send_timeout: outcome unknown)
  //   a function (args) => outcome | Promise<outcome>, for slow or custom sends
  async send({ chatId, text, quote = null } = {}) {
    this.sends.push({ chatId, text, quote });
    if (quote !== null && quote !== undefined) return { status: 'failed', code: 'quote_unsupported' };
    if (!this.attached) return { status: 'failed', code: 'engine_unavailable' };
    let outcome = this.sendScript.length ? this.sendScript.shift() : { status: 'sent' };
    if (typeof outcome === 'function') outcome = await outcome({ chatId, text, quote });
    if (outcome === 'timeout') {
      throw new BridgeError('send_timeout', 'WhatsApp Web did not confirm the send in time.', { retryable: false });
    }
    if (outcome.status === 'sent') {
      const messageId = outcome.messageId ?? `SENT${this.nextId++}`;
      if (outcome.echo !== false && this.now) {
        this.emit(message({ id: messageId, chat: chatId, ts: this.now(), text, fromMe: true }));
      }
      return { status: 'sent', messageId };
    }
    return outcome;
  }

  async probe() {
    return { engine: 'whatsapp_web', chrome: this.view.chrome, tab: this.view.tab, attached: this.attached, page: null, error: null };
  }

  close() {
    this.calls.close++;
    this.attached = false;
  }

  async ensureChrome() {
    this.calls.ensureChrome++;
    return { launched: false, reason: 'no_command' };
  }
}
