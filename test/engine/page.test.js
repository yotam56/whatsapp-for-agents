import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMessage, installListener, listChats, loadMessages, readState, sendViaComposer, probe, watchSocket,
} from '../../src/engine/whatsapp-web/page.js';

// A Backbone-like collection, as WhatsApp Web's store exposes them.
function collection(models = []) {
  const handlers = {};
  return {
    models,
    getModelsArray: () => models,
    get: id => models.find(m => (m.id?._serialized ?? m.id) === id),
    on(event, fn) { (handlers[event] ??= []).push(fn); },
    off(event, fn) { handlers[event] = (handlers[event] ?? []).filter(f => f !== fn); },
    emit(event, ...args) { for (const fn of handlers[event] ?? []) fn(...args); },
    count: event => (handlers[event] ?? []).length,
  };
}

const T = Date.parse('2026-12-03T10:00:00.000Z') / 1000;

function msg({ id = 'M1', remote = '1555000111@c.us', fromMe = false, participant, type = 'chat', body = 'hello', t = T, ...rest } = {}) {
  return { id: { id, remote, fromMe, participant, _serialized: `${fromMe}_${remote}_${id}` }, type, body, t, ...rest };
}

function chatModel(id, extra = {}) {
  return { id: { _serialized: id }, name: 'Contact A', t: T, msgs: collection([]), ...extra };
}

function setWindow(modules = {}, extra = {}) {
  globalThis.window = {
    require(name) {
      if (!(name in modules)) throw new Error(`Module ${name} not found`);
      return modules[name];
    },
    ...extra,
  };
  return globalThis.window;
}

test.afterEach(() => {
  try { globalThis.window?.__wfaListener?.off?.(); } catch { /* ignore */ }
  delete globalThis.window;
});

function storeWith({ chats = [], msgs = [], contacts = [], me = '1999000222@c.us' } = {}) {
  return {
    WAWebCollections: { Chat: collection(chats), Msg: collection(msgs), Contact: collection(contacts) },
    WAWebUserPrefsMeUser: { getMaybeMePnUser: () => ({ _serialized: me }) },
  };
}

test('normalizeMessage maps a direct text message', () => {
  setWindow(storeWith({ chats: [chatModel('1555000111@c.us')] }));
  const out = normalizeMessage(msg({ notifyName: 'Push A' }));
  assert.deepEqual(out, {
    id: 'M1',
    chat: { id: '1555000111@c.us', type: 'direct', name: 'Contact A' },
    from: { id: '1555000111@c.us', phone: '1555000111', name: 'Push A' },
    from_me: false,
    timestamp: '2026-12-03T10:00:00.000Z',
    type: 'text',
    text: { body: 'hello' },
    raw_type: 'chat',
  });
});

test('normalizeMessage maps ptt, ciphertext, gp2, media and unknown types', () => {
  setWindow(storeWith());
  const voice = normalizeMessage(msg({ type: 'ptt', body: 'BASE64THUMB', mimetype: 'audio/ogg', duration: '7', size: 900 }));
  assert.equal(voice.type, 'voice');
  assert.equal(voice.text, undefined);
  assert.deepEqual(voice.media, { mime_type: 'audio/ogg', size: 900, duration_s: 7 });
  const image = normalizeMessage(msg({ type: 'image', body: 'BASE64THUMB', caption: 'look', mimetype: 'image/jpeg' }));
  assert.equal(image.type, 'image');
  assert.deepEqual(image.media, { mime_type: 'image/jpeg', caption: 'look' });
  assert.equal(image.text, undefined);
  const cipher = normalizeMessage(msg({ type: 'ciphertext', body: undefined }));
  assert.equal(cipher.type, 'ciphertext');
  assert.equal(cipher.raw_type, 'ciphertext');
  assert.equal(cipher.unsupported, undefined);
  assert.equal(normalizeMessage(msg({ type: 'gp2' })).type, 'system');
  assert.equal(normalizeMessage(msg({ type: 'notification_template' })).type, 'system');
  assert.equal(normalizeMessage(msg({ type: 'e2e_notification' })).type, 'system');
  const odd = normalizeMessage(msg({ type: 'poll_creation' }));
  assert.equal(odd.type, 'unsupported');
  assert.deepEqual(odd.unsupported, { raw_type: 'poll_creation' });
});

test('normalizeMessage resolves a LID sender to its phone via Contact.phoneNumber', () => {
  const lid = '88001122@lid';
  setWindow(storeWith({
    chats: [chatModel(lid)],
    contacts: [{ id: { _serialized: lid }, phoneNumber: { _serialized: '1555000111@c.us' } }],
  }));
  const out = normalizeMessage(msg({ remote: lid }));
  assert.equal(out.chat.id, '1555000111@c.us');
  assert.deepEqual(out.from, { id: '1555000111@c.us', phone: '1555000111', name: null, lid });
});

test('normalizeMessage keeps the LID when the contact link is missing or conflicting', () => {
  const lid = '88001122@lid';
  setWindow(storeWith({
    contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000111@c.us', __x_phoneNumber: '1555000999@c.us' }],
  }));
  const out = normalizeMessage(msg({ remote: lid }));
  assert.equal(out.chat.id, lid);
  assert.deepEqual(out.from, { id: lid, phone: null, name: null, lid });
});

test('normalizeMessage uses the participant as sender in groups', () => {
  const lid = '77001122@lid';
  setWindow(storeWith({
    chats: [chatModel('120363000000@g.us', { name: 'Group' })],
    contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000333@c.us' }],
  }));
  const out = normalizeMessage(msg({ remote: '120363000000@g.us', participant: { _serialized: lid }, notifyName: 'Member' }));
  assert.deepEqual(out.chat, { id: '120363000000@g.us', type: 'group', name: 'Group' });
  assert.deepEqual(out.from, { id: '1555000333@c.us', phone: '1555000333', name: 'Member', lid });
  const plain = normalizeMessage(msg({ remote: '120363000000@g.us', author: '1555000444@c.us' }));
  assert.equal(plain.from.id, '1555000444@c.us');
});

test('normalizeMessage sets from to the assistant account for own messages', () => {
  setWindow(storeWith());
  const out = normalizeMessage(msg({ fromMe: true }));
  assert.equal(out.from_me, true);
  assert.deepEqual(out.from, { id: '1999000222@c.us', phone: '1999000222', name: null });
});

test('normalizeMessage builds quoted and forwarded context', () => {
  setWindow(storeWith());
  const out = normalizeMessage(msg({
    quotedStanzaID: 'Q1', quotedParticipant: '1555000111@c.us', quotedMsg: { type: 'chat', body: 'earlier' },
  }));
  assert.deepEqual(out.context, { message_id: 'Q1', from: '1555000111@c.us', quoted_text: 'earlier', forwarded: false });
  const fwd = normalizeMessage(msg({ isForwarded: true }));
  assert.deepEqual(fwd.context, { forwarded: true });
  assert.equal(normalizeMessage(msg()).context, undefined);
});

test('normalizeMessage ignores broadcast and newsletter chats and malformed models', () => {
  setWindow(storeWith());
  assert.equal(normalizeMessage(msg({ remote: 'status@broadcast' })), null);
  assert.equal(normalizeMessage(msg({ remote: '120363111@newsletter' })), null);
  assert.equal(normalizeMessage({}), null);
  assert.equal(normalizeMessage(null), null);
});

test('normalizeMessage works without a store (no lookups) and never throws', () => {
  setWindow({});
  const out = normalizeMessage(msg());
  assert.equal(out.chat.name, null);
  assert.equal(out.from.id, '1555000111@c.us');
});

test('installListener forwards add and change:type through __wfaEmit', () => {
  const store = storeWith();
  const emitted = [];
  const win = setWindow(store, { __wfaEmit: payload => emitted.push(JSON.parse(payload)) });
  const result = installListener(normalizeMessage, 60_000);
  assert.deepEqual(result, { ok: true });
  assert.equal(win.__wfaListener.active, true);
  const Msg = store.WAWebCollections.Msg;
  Msg.emit('add', msg({ id: 'A1' }));
  Msg.emit('change:type', msg({ id: 'A2', type: 'chat' }));
  Msg.emit('add', msg({ id: 'B1', remote: 'status@broadcast' }));
  assert.deepEqual(emitted.map(e => [e.kind, e.event, e.message.id]), [
    ['message', 'add', 'A1'], ['message', 'change:type', 'A2'],
  ]);
});

test('installListener replaces a previous install instead of doubling handlers', () => {
  const store = storeWith();
  setWindow(store, { __wfaEmit: () => {} });
  installListener(normalizeMessage, 60_000);
  installListener(normalizeMessage, 60_000);
  assert.equal(store.WAWebCollections.Msg.count('add'), 1);
  assert.equal(store.WAWebCollections.Msg.count('change:type'), 1);
});

test('installListener reports unavailable when the store is missing', () => {
  setWindow({});
  assert.equal(installListener(normalizeMessage, 60_000).ok, false);
  setWindow({ WAWebCollections: {} });
  assert.equal(installListener(normalizeMessage, 60_000).ok, false);
});

test('listChats returns chats active since the cutoff, skipping ignored ones', () => {
  setWindow(storeWith({
    chats: [
      chatModel('1555000111@c.us', { t: T }),
      chatModel('1555000222@c.us', { t: T - 3600 }),
      chatModel('120363000000@g.us', { t: T + 10, name: 'Group', formattedTitle: 'Group' }),
      chatModel('status@broadcast', { t: T + 20 }),
      chatModel('1555000333@c.us', { t: undefined }),
    ],
  }));
  const out = listChats(T * 1000 - 60_000);
  assert.deepEqual(out, [
    { id: '1555000111@c.us', name: 'Contact A', type: 'direct', lastTs: T * 1000 },
    { id: '120363000000@g.us', name: 'Group', type: 'group', lastTs: (T + 10) * 1000 },
  ]);
});

test('listChats returns null when the store is missing', () => {
  setWindow({});
  assert.equal(listChats(0), null);
});

test('loadMessages loads earlier messages until the cutoff is covered', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T }));
  let calls = 0;
  const loader = async c => {
    calls++;
    c.msgs.models.unshift(msg({ id: `E${calls}`, t: T - calls * 600 }));
    return [1];
  };
  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: loader } });
  const out = await loadMessages('1555000111@c.us', (T - 1500) * 1000, normalizeMessage, 10);
  assert.equal(calls, 3);
  assert.equal(out.complete, true);
  assert.deepEqual(out.messages.map(m => m.id), ['E2', 'E1', 'N1']);
});

test('loadMessages stops after the call limit and reports incomplete coverage', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T }));
  let calls = 0;
  const loader = async c => { calls++; c.msgs.models.unshift(msg({ id: `E${calls}`, t: T - calls })); };
  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: loader } });
  const out = await loadMessages('1555000111@c.us', (T - 86_400) * 1000, normalizeMessage, 10);
  assert.equal(calls, 10);
  assert.equal(out.complete, false);
});

test('loadMessages is complete when the chat has no earlier messages', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T }));
  chat.msgs.msgLoadState = { noEarlierMsgs: true };
  setWindow(storeWith({ chats: [chat] }));
  const out = await loadMessages('1555000111@c.us', 0, normalizeMessage, 10);
  assert.equal(out.complete, true);
  assert.deepEqual(out.messages.map(m => m.id), ['N1']);
});

test('loadMessages is incomplete without a loader or chat', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T }));
  setWindow(storeWith({ chats: [chat] }));
  assert.equal((await loadMessages('1555000111@c.us', 0, normalizeMessage, 10)).complete, false);
  assert.deepEqual(await loadMessages('1555000999@c.us', 0, normalizeMessage, 10),
    { messages: [], complete: false, reason: 'chat_not_found' });
});

test('readState returns null fields when modules are missing', () => {
  setWindow({});
  assert.deepEqual(readState(), {
    store: false, state: null, syncing: null, socket: null, version: null, account: null, listenerInstalled: false,
  });
  delete globalThis.window.require;
  assert.equal(readState().store, false);
});

test('readState reads socket, stream, version and account when present', () => {
  setWindow({
    ...storeWith(),
    WAWebSocketModel: { Socket: { state: 'CONNECTED' } },
    WAWebStreamModel: { Stream: { mode: 'MAIN', displayInfo: 'NORMAL' } },
  }, { Debug: { VERSION: '2.3000.1' } });
  const out = readState(() => ({ state: 'CONNECTED', stalled: false }));
  assert.equal(out.store, true);
  assert.equal(out.state, 'CONNECTED');
  assert.equal(out.syncing, false);
  assert.equal(out.version, '2.3000.1');
  assert.deepEqual(out.account, { id: '1999000222@c.us', phone: '1999000222' });
  assert.deepEqual(out.socket, { state: 'CONNECTED', stalled: false, stream: { mode: 'MAIN', info: 'NORMAL' } });
  globalThis.window.require = name => name === 'WAWebStreamModel'
    ? { Stream: { mode: 'SYNCING', displayInfo: 'SYNCING' } } : null;
  assert.equal(readState().syncing, true);
});

test('watchSocket reports UNKNOWN without the socket module and the state when present', () => {
  setWindow({}, { location: { origin: 'https://web.whatsapp.com' } });
  assert.equal(watchSocket().state, 'UNKNOWN');
  setWindow({ WAWebSocketModel: { Socket: { state: 'CONNECTED' } } }, { location: { origin: 'https://web.whatsapp.com' } });
  assert.deepEqual(watchSocket(), { state: 'CONNECTED', stalled: false, reconnect: null, attemptAt: null });
});

test('probe reports modules and quote candidates without side effects', () => {
  class CmdImpl { openChatBottom() {} sendReplyTo() {} quoteMsg() {} archiveChat() {} }
  const cmd = new CmdImpl();
  setWindow({
    ...storeWith({ chats: [chatModel('1555000111@c.us')] }),
    WAWebCmd: { Cmd: cmd },
    WAWebSocketModel: { Socket: { state: 'CONNECTED' }, SOCKET_STATE: { CONNECTED: 'CONNECTED', UNPAIRED: 'UNPAIRED' } },
  });
  const out = probe();
  assert.equal(out.require, true);
  assert.equal(out.modules.WAWebCollections, true);
  assert.equal(out.modules.WAWebChatLoadMessages, false);
  assert.equal(out.functions['Msg.on'], true);
  assert.equal(out.functions['Cmd.openChatBottom'], true);
  assert.deepEqual(out.quoteCandidates.sort(), ['quoteMsg', 'sendReplyTo']);
  assert.deepEqual(out.socketStates, ['CONNECTED', 'UNPAIRED']);
  assert.equal(out.state, 'CONNECTED');
  assert.equal(out.counts.chats, 1);
});

// --- sendViaComposer, with a minimal fake DOM -------------------------------------------------

function fakeDom({ composerText = '', sendLabel = 'Send' } = {}) {
  const document = { activeElement: null, selected: null, execCommand(cmd) {
    if (cmd === 'selectAll') this.selected = this.activeElement;
    if (cmd === 'delete' && this.selected) { this.selected.innerText = ''; this.selected = null; }
    return true;
  } };
  const button = {
    clicks: 0,
    getAttribute: name => (name === 'aria-label' ? sendLabel : null),
    getClientRects: () => [1],
    closest: () => null,
    matches: () => false,
    querySelector: () => null,
    click() { this.clicks++; },
  };
  const footer = { querySelectorAll: () => [button] };
  const composer = {
    innerText: composerText,
    closest: sel => (sel === 'footer' ? footer : null),
    focus() { document.activeElement = composer; },
  };
  const main = { querySelectorAll: sel => (sel.includes('contenteditable') ? [composer] : []) };
  document.querySelector = sel => (sel === '#main' ? main : null);
  return { document, button, composer };
}

function sendSetup({ active = '1555000111@c.us', composerText = '', chats, contacts = [] } = {}) {
  const dom = fakeDom({ composerText });
  const allChats = chats ?? [chatModel('1555000111@c.us'), chatModel('1555000222@c.us')];
  const store = storeWith({ chats: allChats, contacts });
  const Chat = store.WAWebCollections.Chat;
  let activeId = active;
  Chat.getActive = () => Chat.get(activeId) ?? null;
  const opened = [];
  store.WAWebCmd = { Cmd: { openChatBottom: chat => { opened.push(chat); activeId = chat.id._serialized; } } };
  setWindow(store, { document: dom.document });
  return { ...dom, store, opened, setActive: id => { activeId = id; } };
}

test('sendViaComposer returns quote_unsupported for a quote before touching anything', async () => {
  const s = sendSetup();
  const out = await sendViaComposer('1555000111@c.us', 'hi', 'open', { quote: 'Q1' });
  assert.deepEqual(out, { ok: false, code: 'quote_unsupported' });
  assert.equal(s.opened.length, 0);
});

test('sendViaComposer open finds the chat and opens it; unknown chat is invalid_target', async () => {
  const s = sendSetup({ active: '1555000222@c.us' });
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi', 'open')).ok, true);
  assert.equal(s.opened.length, 1);
  assert.deepEqual(await sendViaComposer('1555000999@c.us', 'hi', 'open'), { ok: false, code: 'invalid_target' });
});

test('sendViaComposer open accepts a phone target whose chat is keyed by its LID', async () => {
  const lid = '88001122@lid';
  const s = sendSetup({
    active: null, chats: [chatModel(lid)],
    contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000111@c.us' }],
  });
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi', 'open')).ok, true);
  assert.equal(s.opened[0].id._serialized, lid);
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi', 'verify')).ok, true);
});

test('sendViaComposer verify fails closed on another active chat and on a busy composer', async () => {
  const s = sendSetup({ active: '1555000222@c.us' });
  const wrong = await sendViaComposer('1555000111@c.us', 'hi', 'verify');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'chat_mismatch');
  assert.equal(s.document.activeElement, null);
  s.setActive('1555000111@c.us');
  s.composer.innerText = 'owner draft';
  const busy = await sendViaComposer('1555000111@c.us', 'hi', 'verify');
  assert.equal(busy.code, 'composer_busy');
  assert.equal(s.composer.innerText, 'owner draft');
  s.composer.innerText = '';
  assert.deepEqual(await sendViaComposer('1555000111@c.us', 'hi', 'verify'), { ok: true });
  assert.equal(s.document.activeElement, s.composer);
});

test('sendViaComposer click re-verifies chat and draft before clicking Send', async () => {
  const s = sendSetup();
  s.composer.innerText = 'hi there';
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.ok, true);
  assert.equal(s.button.clicks, 1);
  assert.deepEqual(out.before, []);
  assert.equal(typeof out.at, 'number');
});

test('sendViaComposer click on a changed chat clears our draft and sends nothing', async () => {
  const s = sendSetup();
  s.composer.innerText = 'hi there';
  s.setActive('1555000222@c.us');
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(out.cleared, true);
  assert.equal(s.button.clicks, 0);
  assert.equal(s.composer.innerText, '');
});

test('sendViaComposer click on a changed chat leaves text that is not ours', async () => {
  const s = sendSetup();
  s.composer.innerText = 'owner text';
  s.setActive('1555000222@c.us');
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(out.cleared, false);
  assert.equal(s.composer.innerText, 'owner text');
  assert.equal(s.button.clicks, 0);
});

test('sendViaComposer click waits (pending) while the draft does not match yet', async () => {
  const s = sendSetup();
  s.composer.innerText = 'hi th';
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.ok, false);
  assert.equal(out.pending, true);
  assert.equal(s.button.clicks, 0);
  const cleared = await sendViaComposer('1555000111@c.us', 'hi there', 'clear');
  assert.deepEqual(cleared, { ok: true, cleared: true });
  assert.equal(s.composer.innerText, '');
});

test('sendViaComposer confirm returns the new own message id with the draft body', async () => {
  const s = sendSetup();
  const chat = s.store.WAWebCollections.Chat.get('1555000111@c.us');
  const since = T * 1000;
  chat.msgs.models.push(msg({ id: 'OLD', fromMe: true, body: 'hi there', t: T - 5 }));
  assert.deepEqual(await sendViaComposer('1555000111@c.us', 'hi there', 'confirm', { before: ['OLD'], since }),
    { ok: false, pending: true });
  chat.msgs.models.push(msg({ id: 'IN', fromMe: false, body: 'hi there', t: T }));
  chat.msgs.models.push(msg({ id: 'NEW', fromMe: true, body: 'hi there', t: T }));
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'confirm', { before: ['OLD'], since });
  assert.equal(out.ok, true);
  assert.equal(out.messageId, 'NEW');
});

test('page functions are self-contained when serialised (no module-scope references)', async () => {
  const { runInNewContext } = await import('node:vm');
  const { pageExpression } = await import('../../src/engine/whatsapp-web/engine.js');
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1' }));
  const store = storeWith({ chats: [chat] });
  store.WAWebCmd = { Cmd: { openChatBottom() {} } };
  const fakeWindow = {
    require: name => { if (!(name in store)) throw new Error('missing'); return store[name]; },
    __wfaEmit: () => {},
    location: { origin: 'https://web.whatsapp.com' },
  };
  const context = { window: fakeWindow, setInterval, clearInterval };
  const run = (fn, ...args) => runInNewContext(pageExpression(fn, ...args), context);
  assert.equal(run(normalizeMessage, msg()).id, 'M1');
  assert.equal(run(installListener, normalizeMessage, 60_000).ok, true);
  fakeWindow.__wfaListener.off();
  assert.equal(run(listChats, 0).length, 1);
  assert.equal((await run(loadMessages, '1555000111@c.us', 0, normalizeMessage, 10)).messages.length, 1);
  assert.equal(run(readState, watchSocket).store, true);
  assert.equal(run(watchSocket).state, 'UNKNOWN');
  assert.equal(run(probe).modules.WAWebCollections, true);
  assert.equal((await run(sendViaComposer, '1555000111@c.us', 'hi', 'open', {})).ok, true);
  const confirm = await run(sendViaComposer, '1555000111@c.us', 'hi', 'confirm', { before: [], since: 0 });
  assert.equal(confirm.pending, true); // objects come from another realm, so compare fields
});
