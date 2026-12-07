import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMessage, installListener, listChats, loadMessages, readState, sendViaComposer, probe, probeLoad, watchSocket,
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
    location: { origin: 'https://web.whatsapp.com' },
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
  const loader = async c => { // an older build: (chat, msgs), fills chat.msgs
    if (!c.msgs) throw new TypeError('older build');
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
  const loader = async c => {
    if (!c.msgs) throw new TypeError('older build');
    calls++;
    c.msgs.models.unshift(msg({ id: `E${calls}`, t: T - calls }));
  };
  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: loader } });
  const out = await loadMessages('1555000111@c.us', (T - 86_400) * 1000, normalizeMessage, 10);
  assert.equal(calls, 10);
  assert.equal(out.complete, false);
});

test('loadMessages reports why loading stopped short, without ids or text', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T, body: 'secret' }));
  const thrower = async () => { throw new Error('not allowed for inactive chat'); };
  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: thrower } });
  const out = await loadMessages('1555000111@c.us', (T - 600) * 1000, normalizeMessage, 10);
  assert.equal(out.complete, false);
  assert.deepEqual(out.diag, [{
    count: 1, oldest: new Date(T * 1000).toISOString(), no_earlier: false, calls: 1, loader: true,
    shape: null, stalled: false, error: 'not allowed for inactive chat',
  }]);
  assert.doesNotMatch(JSON.stringify(out.diag), /1555000111|N1|secret/);

  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: async () => [] } });
  const ended = await loadMessages('1555000111@c.us', (T - 600) * 1000, normalizeMessage, 10);
  assert.equal(ended.complete, true, 'an empty { chat } answer means the history is exhausted');
  assert.deepEqual([ended.diag[0].no_earlier, ended.diag[0].stalled, ended.diag[0].error], [true, false, null]);
});

test('probeLoad tests the loader on recent non-active chats and reports no ids or text', async () => {
  const active = chatModel('1555000999@c.us', { t: T + 100 });
  const quiet = chatModel('1555000111@c.us', { t: T });
  quiet.msgs.models.push(msg({ id: 'N1', t: T, body: 'secret' }));
  quiet.msgs.msgLoadState = { noEarlierMsgs: false, isLoadingEarlierMsgs: false };
  const group = chatModel('120363000000000001@g.us', { t: T - 50 });
  const calls = [];
  const loader = async (...args) => {
    calls.push(args.length);
    if (args.length === 1) { args[0].msgs.models.unshift(msg({ id: 'E1', t: T - 900 })); return [1]; }
    return undefined; // the two-argument form loads nothing
  };
  const store = storeWith({ chats: [active, quiet, group] });
  store.WAWebCollections.Chat.getActive = () => active;
  setWindow({ ...store, WAWebChatLoadMessages: { loadEarlierMsgs: loader } });
  const out = await probeLoad(3);
  assert.equal(out.ran, true);
  assert.equal(out.loader, true);
  assert.deepEqual(out.chats.map(c => c.kind), ['c.us', 'g.us'], 'the active chat is skipped');
  const [first] = out.chats;
  assert.equal(first.before.count, 1);
  assert.equal(first.before.state.noEarlierMsgs, false);
  assert.deepEqual(first.attempts.map(a => [a.args, a.after.count]),
    [['options', 1], ['chat,msgs', 1], ['chat', 2], ['chat#2', 3]], 'the shape that works runs twice');
  assert.equal(typeof first.attempts[0].error, 'string', 'the { chat } shape threw on this build');
  assert.equal(first.attempts[2].after.oldest, new Date((T - 900) * 1000).toISOString());
  assert.doesNotMatch(JSON.stringify(out), /1555000|120363|N1|E1|secret/);
});

// Current WhatsApp Web: loadEarlierMsgs({ chat }) returns the next older batch and leaves chat.msgs alone.
const optionsLoader = (batches, seen = []) => async arg => {
  if (!arg || !('chat' in arg) || 'msgs' in arg) throw new TypeError("Cannot read properties of undefined (reading 'pendingInitialLoading')");
  seen.push(arg.chat);
  return batches.shift() ?? [];
};

test('loadMessages uses the { chat } loader and merges the messages it returns', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T }));
  const seen = [];
  const loader = optionsLoader([[msg({ id: 'E1', t: T - 600 })], [msg({ id: 'E2', t: T - 1200 }), msg({ id: 'E3', t: T - 1800 })]], seen);
  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: loader } });
  const out = await loadMessages('1555000111@c.us', (T - 1500) * 1000, normalizeMessage, 10);
  assert.equal(out.complete, true);
  assert.deepEqual(out.messages.map(m => m.id), ['E2', 'E1', 'N1'], 'messages before the cutoff are dropped');
  assert.deepEqual(seen, [chat, chat]);
  assert.equal(out.diag[0].shape, 'options');
  assert.equal(chat.msgs.models.length, 1, 'chat.msgs is never written');
});

test('loadMessages stops as stalled when the { chat } loader keeps returning the same batch', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T }));
  const batch = [msg({ id: 'E1', t: T - 600 })];
  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: optionsLoader([batch, batch, batch]) } });
  const out = await loadMessages('1555000111@c.us', (T - 3600) * 1000, normalizeMessage, 10);
  assert.equal(out.complete, false);
  assert.deepEqual(out.messages.map(m => m.id), ['E1', 'N1'], 'the first batch still counts');
  assert.deepEqual([out.diag[0].calls, out.diag[0].stalled, out.diag[0].error], [2, true, null]);
});

test('loadMessages is complete when the { chat } loader answers nothing: the history is exhausted', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1', t: T }));
  const batch = [msg({ id: 'E1', t: T - 600 })];
  setWindow({ ...storeWith({ chats: [chat] }), WAWebChatLoadMessages: { loadEarlierMsgs: optionsLoader([batch, null]) } });
  const out = await loadMessages('1555000111@c.us', (T - 86_400) * 1000, normalizeMessage, 10);
  assert.equal(out.complete, true);
  assert.deepEqual(out.messages.map(m => m.id), ['E1', 'N1']);
  assert.deepEqual([out.diag[0].calls, out.diag[0].no_earlier, out.diag[0].stalled], [2, true, false]);
});

test('probeLoad tries the { chat } shape first and calls it twice when it works', async () => {
  const quiet = chatModel('1555000111@c.us', { t: T });
  quiet.msgs.models.push(msg({ id: 'N1', t: T }));
  const loader = optionsLoader([[msg({ id: 'E1', t: T - 600 })], [msg({ id: 'E2', t: T - 1200 })]]);
  setWindow({ ...storeWith({ chats: [quiet] }), WAWebChatLoadMessages: { loadEarlierMsgs: loader } });
  const out = await probeLoad(1);
  const [entry] = out.chats;
  assert.deepEqual(entry.attempts.map(a => [a.args, a.error, a.returned]), [
    ['options', null, { count: 1, oldest: new Date((T - 600) * 1000).toISOString() }],
    ['options#2', null, { count: 1, oldest: new Date((T - 1200) * 1000).toISOString() }],
  ]);
  assert.doesNotMatch(JSON.stringify(out), /1555000|N1|E1|E2/);
});

test('probeLoad refuses to run off WhatsApp Web', async () => {
  setWindow(storeWith({ chats: [chatModel('1555000111@c.us')] }), { location: { origin: 'https://evil.example' } });
  assert.deepEqual(await probeLoad(3), { ran: false, loader: false, arity: null, chats: [], reason: 'wrong_origin' });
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
  const makeComposer = text => {
    const node = {
      innerText: text, isConnected: true,
      closest: sel => (sel === 'footer' ? footer : null),
      focus() { document.activeElement = node; },
    };
    return node;
  };
  const attrs = {};
  const header = { getAttribute: name => attrs[name] ?? null, innerText: 'Contact A', isConnected: true };
  const dom = { composer: makeComposer(composerText), nodes: [] };
  const main = {
    isConnected: true,
    querySelector: sel => (sel === 'header' ? header : null),
    querySelectorAll: sel => (sel.includes('contenteditable') ? [dom.composer]
      : sel.includes('data-id') ? dom.nodes : []),
  };
  dom.main = main;
  document.querySelector = sel => (sel === '#main' ? dom.main : null);
  return {
    document, button, header, attrs,
    get composer() { return dom.composer; },
    // Re-render: a new composer node (old one detached), as when #main switches chats.
    rerender(text = '') { dom.composer.isConnected = false; dom.composer = makeComposer(text); },
    setMessageIds(ids) { dom.nodes = ids.map(id => ({ getAttribute: name => (name === 'data-id' ? id : null) })); },
  };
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
  return Object.assign(dom, { store, opened, setActive: id => { activeId = id; } });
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
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi there', 'verify')).ok, true);
  s.composer.innerText = 'hi there';
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.ok, true);
  assert.equal(s.button.clicks, 1);
  assert.deepEqual(out.before, []);
  assert.equal(typeof out.at, 'number');
});

test('sendViaComposer click on a changed chat removes visible draft text but reports cleared:false', async () => {
  const s = sendSetup();
  await sendViaComposer('1555000111@c.us', 'hi there', 'verify');
  s.composer.innerText = 'hi there';
  s.setActive('1555000222@c.us');
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(out.cleared, false); // the target chat may still hold our draft
  assert.equal(s.button.clicks, 0);
  assert.equal(s.composer.innerText, '');
});

test('sendViaComposer click on a changed chat leaves text that is not ours', async () => {
  const s = sendSetup();
  await sendViaComposer('1555000111@c.us', 'hi there', 'verify');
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
  await sendViaComposer('1555000111@c.us', 'hi there', 'verify');
  s.composer.innerText = 'hi th';
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.ok, false);
  assert.equal(out.pending, true);
  assert.equal(s.button.clicks, 0);
  const cleared = await sendViaComposer('1555000111@c.us', 'hi there', 'clear');
  assert.deepEqual(cleared, { ok: true, cleared: true });
  assert.equal(s.composer.innerText, '');
});

test('sendViaComposer click without a verify anchor sends nothing', async () => {
  const s = sendSetup();
  s.composer.innerText = 'hi there';
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(s.button.clicks, 0);
});

test('sendViaComposer click fails closed when #main re-rendered since verify (render lag)', async () => {
  const s = sendSetup({ active: '1555000222@c.us' });
  // The store switched to the target, but #main still shows the previous chat's composer.
  await sendViaComposer('1555000111@c.us', 'hi there', 'open');
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi there', 'verify')).ok, true);
  s.rerender('hi there');
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.ok, false);
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(out.cleared, false);
  assert.equal(s.button.clicks, 0);
});

test('sendViaComposer click fails closed when the header text changed since verify', async () => {
  const s = sendSetup();
  await sendViaComposer('1555000111@c.us', 'hi there', 'verify');
  s.composer.innerText = 'hi there';
  s.header.innerText = 'Contact B';
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(s.button.clicks, 0);
});

test('sendViaComposer verify and click refuse DOM evidence that contradicts the target', async () => {
  const s = sendSetup();
  s.attrs['data-chat-id'] = '1555000222@c.us';
  const wrongHeader = await sendViaComposer('1555000111@c.us', 'hi', 'verify');
  assert.equal(wrongHeader.code, 'chat_mismatch');
  assert.equal(wrongHeader.pending, true);
  s.attrs['data-chat-id'] = '1555000111@c.us';
  s.setMessageIds(['false_1555000222@c.us_X1']);
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi', 'verify')).code, 'chat_mismatch');
  s.setMessageIds(['false_1555000111@c.us_X1', 'true_1555000111@c.us_X2']);
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi', 'verify')).ok, true);
  s.composer.innerText = 'hi';
  s.setMessageIds(['false_1555000222@c.us_X3']);
  const out = await sendViaComposer('1555000111@c.us', 'hi', 'click');
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(s.button.clicks, 0);
});

test('sendViaComposer accepts LID evidence linked to a phone target', async () => {
  const lid = '88001122@lid';
  const s = sendSetup({ chats: [chatModel(lid)], active: lid,
    contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000111@c.us' }] });
  s.setMessageIds([`false_${lid}_X1`]);
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi', 'verify')).ok, true);
});

test('sendViaComposer clear after a re-render reports cleared:false', async () => {
  const s = sendSetup();
  await sendViaComposer('1555000111@c.us', 'hi there', 'verify');
  s.composer.innerText = 'hi there';
  s.rerender('');
  assert.deepEqual(await sendViaComposer('1555000111@c.us', 'hi there', 'clear'), { ok: true, cleared: false });
});

test('page functions refuse to run off the WhatsApp Web origin', async () => {
  const chat = chatModel('1555000111@c.us');
  chat.msgs.models.push(msg({ id: 'N1' }));
  const store = storeWith({ chats: [chat] });
  store.WAWebCmd = { Cmd: { openChatBottom() { throw new Error('must not be called'); } } };
  setWindow(store, { location: { origin: 'https://example.test' }, __wfaEmit: () => {} });
  assert.equal(normalizeMessage(msg()), null);
  assert.equal(installListener(normalizeMessage, 60_000).ok, false);
  assert.equal(globalThis.window.__wfaListener, undefined);
  assert.equal(listChats(0), null);
  assert.equal((await loadMessages('1555000111@c.us', 0, normalizeMessage, 10)).messages.length, 0);
  const state = readState(watchSocket);
  assert.equal(state.store, false);
  assert.equal(state.account, null);
  for (const phase of ['open', 'verify', 'click', 'clear', 'confirm']) {
    const out = await sendViaComposer('1555000111@c.us', 'hi', phase, {});
    assert.equal(out.ok, false, phase);
    assert.equal(out.code, 'wrong_origin', phase);
  }
  assert.equal(probe().origin, false);
  assert.deepEqual(probe().modules, {});
});

test('listChats returns the phone id for a LID chat linked to a phone', () => {
  const lid = '88001122@lid';
  setWindow(storeWith({
    chats: [chatModel(lid, { t: T }), chatModel('77009988@lid', { t: T })],
    contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000111@c.us' }],
  }));
  assert.deepEqual(listChats(0).map(c => c.id), ['1555000111@c.us', '77009988@lid']);
});

test('loadMessages accepts the phone id for a LID-keyed chat', async () => {
  const lid = '88001122@lid';
  const chat = chatModel(lid);
  chat.msgs.models.push(msg({ id: 'N1', remote: lid }));
  chat.msgs.msgLoadState = { noEarlierMsgs: true };
  setWindow(storeWith({ chats: [chat], contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000111@c.us' }] }));
  const out = await loadMessages('1555000111@c.us', 0, normalizeMessage, 10);
  assert.equal(out.complete, true);
  assert.deepEqual(out.messages.map(m => [m.id, m.chat.id]), [['N1', '1555000111@c.us']]);
});

test('loadMessages(phone) merges the phone chat and its linked LID chat', async () => {
  const lid = '88001122@lid';
  const phoneChat = chatModel('1555000111@c.us');
  phoneChat.msgs.models.push(msg({ id: 'P1', t: T }), msg({ id: 'DUP', t: T - 5 }));
  phoneChat.msgs.msgLoadState = { noEarlierMsgs: true };
  const lidChat = chatModel(lid);
  lidChat.msgs.models.push(msg({ id: 'L1', remote: lid, t: T - 10 }), msg({ id: 'DUP', remote: lid, t: T - 5 }));
  lidChat.msgs.msgLoadState = { noEarlierMsgs: true };
  setWindow(storeWith({ chats: [phoneChat, lidChat], contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000111@c.us' }] }));
  const out = await loadMessages('1555000111@c.us', 0, normalizeMessage, 10);
  assert.deepEqual(out.messages.map(m => m.id), ['L1', 'DUP', 'P1']);
  assert.ok(out.messages.every(m => m.chat.id === '1555000111@c.us'));
  assert.equal(out.complete, true);
  lidChat.msgs.msgLoadState = { noEarlierMsgs: false }; // the LID chat cannot reach back: not covered
  const partial = await loadMessages('1555000111@c.us', 0, normalizeMessage, 10);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.messages.map(m => m.id), ['L1', 'DUP', 'P1']);
});

test('listChats keeps a non-null name when merging a LID chat into its phone chat', () => {
  const lid = '88001122@lid';
  setWindow(storeWith({
    chats: [chatModel('1555000111@c.us', { name: undefined, t: T - 10 }), chatModel(lid, { name: 'Contact A', t: T })],
    contacts: [{ id: { _serialized: lid }, phoneNumber: '1555000111@c.us' }],
  }));
  assert.deepEqual(listChats(0), [{ id: '1555000111@c.us', name: 'Contact A', type: 'direct', lastTs: T * 1000 }]);
});

test('sendViaComposer click with contradicting DOM evidence never wipes text that is not our draft', async () => {
  const s = sendSetup();
  assert.equal((await sendViaComposer('1555000111@c.us', 'hi there', 'verify')).ok, true);
  s.composer.innerText = 'hi there and owner text';
  s.setMessageIds(['false_1555000222@c.us_X9']);
  const out = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(out.code, 'chat_mismatch');
  assert.equal(out.cleared, false);
  assert.equal(s.composer.innerText, 'hi there and owner text');
  assert.deepEqual(await sendViaComposer('1555000111@c.us', 'hi there', 'clear'), { ok: true, cleared: false });
  assert.equal(s.composer.innerText, 'hi there and owner text');
  s.composer.innerText = 'hi there'; // exactly our draft: removed, but still not provably cleared
  const again = await sendViaComposer('1555000111@c.us', 'hi there', 'click');
  assert.equal(again.cleared, false);
  assert.equal(s.composer.innerText, '');
  assert.equal(s.button.clicks, 0);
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
