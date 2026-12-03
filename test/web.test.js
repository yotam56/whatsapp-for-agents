import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { readActiveStore, readPage, sendReply, watchSocket, withPage } from '../src/web-browser.js';
import { claimDelivery, openWebInbox, recordSnapshot, recordSocketHealth, webStatus } from '../src/web.js';
import { chatAccess, mayReply, webConfig } from '../src/web-scope.js';

const chat = 'fixture@c.us';
const msg = (id, outgoing = false, text = 'fixture') => ({ chat, id, outgoing, text });
const snapshot = (...messages) => ({ chat, messages });

test('watch attachments request focus and active lifecycle before reading the page', async () => {
  const calls = [];
  class BrowserSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    send(payload) {
      const { id, method, params } = JSON.parse(payload);
      calls.push([method, params]);
      const response = method.startsWith('Emulation.') ? { error: {} } : { result: { result: { value: true } } };
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ...response }) }));
    }
    close() {}
  }
  const attach = runInNewContext(`(${withPage.toString()})`, { WebSocket: BrowserSocket, AbortController, AbortSignal });
  const target = { webSocketDebuggerUrl: 'ws://127.0.0.1/fixture' };
  assert.equal(await attach(target, page => page.evaluate('true'), { activate: true }), true);
  assert.deepEqual(calls, [
    ['Emulation.setFocusEmulationEnabled', { enabled: true }],
    ['Page.setWebLifecycleState', { state: 'active' }],
    ['Runtime.evaluate', { expression: 'true', returnByValue: true }],
  ]);
  calls.length = 0;
  await attach(target, page => page.evaluate('true'));
  assert.deepEqual(calls.map(([method]) => method), ['Runtime.evaluate']);
});

test('socket health waits ten seconds and rate-limits the native reconnect', () => {
  let time = 0;
  let attempts = 0;
  const socket = { state: 'OPENING', reconnect() { assert.equal(this, socket); attempts++; } };
  const window = { require: name => name === 'WAWebSocketModel' ? { Socket: socket } : null };
  const document = { querySelector: () => ({}) };
  const navigator = { onLine: true };
  const poll = runInNewContext(`(${watchSocket.toString()})`, {
    location: { origin: 'https://web.whatsapp.com' }, window, document, navigator, performance: { now: () => time },
  });
  assert.equal(poll().stalled, false);
  time = 9999;
  assert.equal(poll().stalled, false);
  time++;
  assert.equal(poll().reconnect, 'requested');
  assert.equal(poll().attemptAt, null);
  assert.equal(attempts, 1);
  time += 59_999;
  assert.equal(poll().attemptAt, null);
  time++;
  assert.equal(poll().reconnect, 'requested');
  assert.equal(attempts, 2);
  socket.state = 'CONNECTED';
  assert.equal(poll().stalled, false);
  socket.state = 'TIMEOUT';
  assert.equal(poll().stalled, false);
  navigator.onLine = false;
  time += 70_000;
  assert.equal(poll().reconnect, 'offline');
  socket.state = 'CONFLICT';
  assert.equal(poll().reconnect, 'manual');
  socket.state = 'UNPAIRED';
  assert.equal(poll().reconnect, 'manual');
  assert.equal(attempts, 2);
});

test('socket monitoring uses only the named reconnect fallback and tolerates a missing module', () => {
  let time = 0;
  let attempts = 0;
  const socket = { state: 'DISCONNECTED' };
  const backend = { triggerReconnectSocket() { assert.equal(this, backend); attempts++; } };
  const window = { require: name => name === 'WAWebSocketModel' ? { Socket: socket } : { BackendEventBus: backend } };
  const poll = runInNewContext(`(${watchSocket.toString()})`, {
    location: { origin: 'https://web.whatsapp.com' }, window,
    document: { querySelector: () => ({}) }, navigator: { onLine: true }, performance: { now: () => time },
  });
  poll();
  time += 10_000;
  assert.equal(poll().reconnect, 'requested');
  assert.equal(attempts, 1);
  window.require = name => name === 'WAWebSocketModel' ? { Socket: socket } : null;
  time += 60_000;
  assert.equal(poll().reconnect, 'unavailable');
  window.require = () => { throw new Error('missing'); };
  assert.equal(poll().socketState, 'UNKNOWN');
  assert.equal(attempts, 1);
});

test('socket status remembers resume attempts while showing the current state', () => {
  const db = openWebInbox(':memory:');
  try {
    const status = () => JSON.parse(db.prepare("SELECT value FROM web_runtime WHERE key = 'socketHealth'").get().value);
    const attemptAt = '2026-01-01T00:00:00.000Z';
    const healthy = { socketState: 'CONNECTED', stalled: false };
    recordSocketHealth(db, [healthy, { socketState: 'TIMEOUT', stalled: true, reconnect: 'requested', attemptAt }]);
    assert.deepEqual(status(), { socketState: 'TIMEOUT', socketStalled: true, socketReconnect: 'requested',
      lastResumeAt: attemptAt, resumeCount: 1 });
    recordSocketHealth(db, [healthy]);
    assert.deepEqual(status(), { socketState: 'CONNECTED', socketStalled: false, socketReconnect: null,
      lastResumeAt: attemptAt, resumeCount: 1 });
  } finally {
    db.close();
  }
});

test('a group info drawer cannot turn a participant telephone into chat identity', () => {
  const header = { innerText: 'Synthetic group', getAttribute: () => null, querySelectorAll: () => [] };
  const author = { getAttribute: key => key === 'title' ? '+15550100001' : null, querySelector: () => null };
  const bubble = {
    getAttribute: field => field === 'data-id' ? '3AGROUP' : null,
    isConnected: true,
    classList: { contains: name => name === 'message-in' },
    closest() { return this; },
    querySelector: selector => selector.includes('message-author') ? author : null,
  };
  const main = { contains: () => true, querySelector: () => header, querySelectorAll: () => [bubble] };
  const drawer = {
    matches: selector => selector.includes('group-info'),
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [{ getAttribute: key => key === 'href' ? 'tel:+15550100001' : null }],
  };
  const document = { querySelector: selector => selector === '#main' ? main : drawer };
  const window = { __waBridgeDrawer: { header, main, anchor: bubble, anchorId: '3AGROUP', headerText: header.innerText } };
  const context = {
    document, window, URLSearchParams, location: { origin: 'https://web.whatsapp.com' },
  };
  const inspect = () => runInNewContext(`(${readPage.toString()})(null, { fresh: true, readOnly: true })`, context);
  const result = inspect();
  assert.equal(result.idFormat, 'bare');
  assert.equal(result.chat, undefined);
  drawer.getAttribute = key => key === 'data-group-id' ? 'fixture@g.us' : null;
  assert.equal(inspect().chat, 'fixture@g.us');
  assert.equal(inspect().messages[0].senderId, null, 'a numeric display title is not sender evidence');
});

test('an exposed active chat can supply identity and message IDs without DOM IDs', () => {
  const synthetic = 'fixture@lid';
  const header = { innerText: 'Fixture display name', getAttribute: () => null, querySelectorAll: () => [] };
  const main = { querySelector: selector => selector === 'header' ? header : null, querySelectorAll: () => [] };
  const active = {
    id: { _serialized: synthetic },
    msgs: { models: [
      { id: { id: '3AFIXTURE', remote: { _serialized: synthetic }, fromMe: false }, type: 'chat', body: 'message fixture' },
      { id: { id: '3AOTHER', remote: { _serialized: 'different@lid' }, fromMe: false }, type: 'chat', body: 'unrelated' },
    ] },
  };
  const window = { Store: { Chat: { getActive: () => active } } };
  const document = { querySelector: selector => selector === '#main' ? main : null, querySelectorAll: () => [] };
  const inspect = () => runInNewContext(`(${readPage.toString()})(null, { fresh: true }, ${readActiveStore.toString()})`, {
    document, window, URLSearchParams, location: { origin: 'https://web.whatsapp.com', search: '?phone=synthetic' },
  });
  const result = inspect();
  assert.equal(result.idFormat, 'none');
  assert.equal(result.chat, synthetic);
  assert.equal(result.identitySource, 'active_store');
  assert.equal(result.messageSource, 'active_store');
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].id, '3AFIXTURE');

  window.Store.Chat.getActiveChat = () => ({ id: { _serialized: 'different@lid' } });
  assert.equal(inspect().chat, undefined, 'conflicting active pointers are rejected');
  delete window.Store;
  const unverified = inspect();
  assert.equal(unverified.navigationHint, true);
  assert.equal(unverified.chat, undefined, 'a URL cannot verify the selected chat');
});

test('named collections identify the active chat and list unread chats without opening them', () => {
  const id = 'fixture-active@lid';
  const chatModel = { id: { $1: id }, active: true, unreadCount: 0, lastReceivedKey: { $1: 'fixture-key' } };
  const message = { id: { id: 'fixture-message', remote: chatModel.id, fromMe: false }, type: 'chat', body: 'fixture' };
  const other = { id: { _serialized: 'fixture-unread@g.us' }, unreadCount: 2 };
  const window = {
    __d() { assert.fail('module registration must never be invoked'); },
    require(name) {
      assert.equal(this, window);
      assert.equal(name, 'WAWebCollections');
      return { Chat: { getModelsArray: () => [chatModel, other, { unreadCount: 1 }] },
        Msg: { get: key => key === 'fixture-key' ? message : undefined } };
    },
  };
  const inspect = (readMessages, readUnread) => runInNewContext(
    `(${readActiveStore.toString()})(${readMessages}, ${readUnread})`, { window },
  );
  const result = inspect(true, false);
  assert.equal(result.chat, id);
  assert.equal(result.activeSource, 'require.WAWebCollections');
  assert.equal(result.loaderPaths['require.WAWebCollections'], 'loaded');
  assert.equal(result.moduleRegistryPresent, true);
  assert.equal(result.messages[0].id, 'fixture-message');
  message.id.remote = other.id;
  assert.equal(inspect(true, false).messages.length, 0, 'global collection results must match the verified chat');
  const unread = inspect(false, true);
  assert.equal(unread.unreadSource, 'require.WAWebCollections');
  assert.equal(unread.unresolvedUnread, 1);
  assert.equal(JSON.stringify(unread.unread), JSON.stringify([{ id: 'fixture-unread@g.us', count: 2 }]));
  other.active = true;
  assert.equal(inspect(true, false).conflict, true);
  window.require = () => { throw new Error('private page error'); };
  const unavailable = inspect(true, false);
  assert.equal(unavailable.loaderPaths['require.WAWebCollections'], 'failed');
  assert.equal(unavailable.chat, null);
  assert.doesNotMatch(JSON.stringify(unavailable), /private page error/);
});

test('a LID contact resolves owner trust, stranger policy, or an untrusted unresolved chat', () => {
  const lid = 'fixture-owner@lid';
  const owner = '15550000111@c.us';
  const stranger = '15550000222@c.us';
  const active = { id: { $1: lid }, active: true, msgs: { models: [
    { id: { id: 'fixture-incoming', remote: lid, fromMe: false }, type: 'chat', body: 'fixture' },
  ] } };
  const contacts = new Map();
  const window = { require: () => ({
    Chat: { getModelsArray: () => [active] }, Contact: contacts,
  }) };
  const header = { getAttribute: () => null, querySelectorAll: () => [] };
  const main = { querySelector: selector => selector === 'header' ? header : null, querySelectorAll: () => [] };
  const document = { querySelector: selector => selector === '#main' ? main : null, querySelectorAll: () => [] };
  const inspect = () => runInNewContext(`(${readPage.toString()})(null, { fresh: true }, ${readActiveStore.toString()})`, {
    window, document, URLSearchParams, location: { origin: 'https://web.whatsapp.com' },
  });
  const env = { WHATSAPP_WEB_SCOPE: 'all', WHATSAPP_WEB_OWNERS: owner.split('@')[0] };
  const config = webConfig(env);

  contacts.set(lid, { id: active.id, phoneNumber: { $1: owner } });
  const foundOwner = inspect();
  assert.equal(foundOwner.chat, owner);
  assert.equal(foundOwner.contactAlias.source, 'WAWebCollections.Contact.phoneNumber');
  assert.equal(foundOwner.messages[0].senderId, owner);
  assert.equal(chatAccess(config, foundOwner.chat).trusted, true);
  assert.equal(mayReply(config, foundOwner.chat, false), true);
  for (const key of ['WHATSAPP_WEB_IGNORE', 'WHATSAPP_WEB_NO_REPLY']) {
    assert.equal(mayReply(webConfig({ ...env, [key]: lid }), owner, true, [lid]), false);
  }

  contacts.set(lid, { id: active.id, __x_phoneNumber: { _serialized: stranger } });
  const foundStranger = inspect();
  assert.equal(foundStranger.chat, stranger);
  assert.equal(foundStranger.contactAlias.source, 'WAWebCollections.Contact.__x_phoneNumber');
  assert.equal(mayReply(config, foundStranger.chat, false), false);

  contacts.delete(lid);
  assert.equal(inspect().chat, lid);
  assert.equal(mayReply(config, inspect().chat, false), false);
  contacts.set(lid, { phoneNumber: owner, __x_phoneNumber: stranger });
  assert.equal(inspect().chat, lid, 'conflicting phone fields confer no trust');
  contacts.set(lid, { id: 'different@lid', phoneNumber: owner });
  assert.equal(inspect().chat, lid, 'a different contact cannot confer trust');
});

test('linking a previously queued LID rewrites its seen keys without another wake', () => {
  const db = openWebInbox(':memory:');
  try {
    const lid = 'fixture-legacy@lid';
    const pn = '15550000111@c.us';
    const snapshotFor = (chat, ...ids) => ({ chat, messages: ids.map(id => ({ ...msg(id), chat })) });
    recordSnapshot(db, snapshotFor(lid, 'history'));
    recordSnapshot(db, snapshotFor(lid, 'history', `false_${lid}_incoming`));
    const [event] = webStatus(db);
    const mapped = { ...snapshotFor(pn, 'history', 'incoming'),
      contactAlias: { lid, pn, source: 'WAWebCollections.Contact.phoneNumber' } };
    recordSnapshot(db, mapped);
    assert.equal(webStatus(db).length, 1);
    assert.equal(webStatus(db)[0].id, event.id);
    assert.equal(webStatus(db)[0].contactAliases[0].pn, '***0111@c.us');
    assert.equal(db.prepare('SELECT chat FROM web_events').get().chat, pn);
    assert.equal(recordSnapshot(db, snapshotFor(lid, 'incoming', 'new')), false, 'stored mapping does not replace live proof');
    recordSnapshot(db, { ...mapped, messages: [...mapped.messages, { ...msg('new'), chat: pn }] });
    assert.equal(webStatus(db).length, 2);
    assert.equal(db.prepare('SELECT count(DISTINCT chat) AS total FROM web_events').get().total, 1);
  } finally {
    db.close();
  }
});

test('existing inbox keeps reply state and reports timing only for measured events', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-web-timing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'events.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE web_events (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL,
      message_id TEXT NOT NULL, received_at TEXT NOT NULL,
      delivery TEXT NOT NULL DEFAULT 'pending', attempted_at INTEGER,
      reply TEXT NOT NULL DEFAULT 'ready', reply_started_at INTEGER
    );
    INSERT INTO web_events (id, chat, message_id, received_at, delivery, reply)
    VALUES ('old-event', 'fixture@c.us', 'incoming', '2026-12-03T10:00:00.000Z', 'accepted', 'sent');
  `);
  legacy.close();
  const db = openWebInbox(file);
  try {
    const [existing] = webStatus(db);
    assert.equal(existing.reply, 'sent');
    assert.equal(existing.detected_to_reply_ms, null);
    const detected = Date.parse(existing.received_at);
    db.prepare('UPDATE web_events SET webhook_accepted_at = ?, reply_verified_at = ?')
      .run(detected + 175, detected + 2175);
    const [measured] = webStatus(db);
    assert.equal(measured.detected_to_webhook_ms, 175);
    assert.equal(measured.detected_to_reply_ms, 2175);
  } finally {
    db.close();
  }
});

test('baseline, reconnect overlap, duplicates, and outgoing bubbles', (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  const count = () => db.prepare('SELECT count(*) AS count FROM web_events').get().count;
  recordSnapshot(db, snapshot(msg('old')));
  assert.equal(count(), 0);
  recordSnapshot(db, snapshot(msg('unrelated-history')));
  assert.equal(count(), 0);
  const live = snapshot(msg('old'), msg('new-a'), msg('sent', true), msg('attachment', false, null), msg('new-b'));
  recordSnapshot(db, live);
  recordSnapshot(db, live);
  assert.equal(count(), 2);
});

test('previously stored renderer IDs deduplicate their bare store equivalents after upgrade', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-id-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE seen (message_id TEXT PRIMARY KEY, chat TEXT NOT NULL)');
  old.prepare('INSERT INTO seen VALUES (?, ?)').run(`false_${chat}_3AOLD`, chat);
  old.close();
  const db = openWebInbox(file);
  try {
    recordSnapshot(db, snapshot(msg('3AOLD'), msg('3ANEW')), new Date(), { candidate: true, unread: 2 });
    recordSnapshot(db, snapshot(msg(`false_${chat}_3AOLD`), msg(`false_${chat}_3ANEW`)));
    assert.deepEqual(db.prepare('SELECT message_id FROM web_events').all().map(event => event.message_id), ['3ANEW']);
  } finally {
    db.close();
  }
});

test('independent chats can dispatch together and each chat stays in order', (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  const otherChat = 'another@c.us';
  recordSnapshot(db, snapshot(msg('baseline')));
  recordSnapshot(db, { chat: otherChat, messages: [msg('other-baseline')] });
  recordSnapshot(db, snapshot(msg('baseline'), msg('first'), msg('second')));
  recordSnapshot(db, { chat: otherChat, messages: [msg('other-baseline'), msg('other-first')] });
  const first = claimDelivery(db);
  assert.equal(first.chat, chat);
  assert.equal(claimDelivery(db).chat, otherChat);
  assert.equal(claimDelivery(db), undefined);
  db.prepare("UPDATE web_events SET delivery = 'accepted' WHERE id = ?").run(first.id);
  assert.equal(claimDelivery(db), undefined, 'webhook acknowledgement alone does not release the chat');
  db.prepare("UPDATE web_events SET reply = 'skipped' WHERE id = ?").run(first.id);
  assert.equal(claimDelivery(db).chat, chat);
  assert.equal(claimDelivery(db), undefined);
});

test('reply refuses a changed chat before touching the browser', async () => {
  const page = { snapshot: async () => ({ chat: 'other@c.us' }) };
  await assert.rejects(sendReply(page, msg('incoming'), 'reply', assert.fail), /original incoming message/);
});

test('a composer hold stays visible while the next message can be delivered', () => {
  const db = openWebInbox(':memory:');
  try {
    recordSnapshot(db, snapshot(msg('old')));
    recordSnapshot(db, snapshot(msg('old'), msg('first'), msg('next')));
    const first = claimDelivery(db);
    db.prepare("UPDATE web_events SET delivery = 'accepted', reply = 'held' WHERE id = ?").run(first.id);
    assert.equal(claimDelivery(db), undefined, 'an identity hold still blocks the chat');
    db.prepare("UPDATE web_events SET reply_block_reason = 'composer' WHERE id = ?").run(first.id);
    assert.equal(webStatus(db).find(event => event.id === first.id).reply_block_reason, 'composer');
    const next = claimDelivery(db);
    assert.equal(next.chat, chat);
    assert.notEqual(next.id, first.id);
  } finally {
    db.close();
  }
});

test('only commits a verified reply after marking the send as uncertain', async () => {
  const calls = [];
  let snapshots = 0;
  const page = {
    snapshot: async () => ++snapshots === 1 ? snapshot(msg('incoming')) : snapshot(msg('incoming'), msg('out', true, 'reply')),
    evaluate: async (script) => {
      calls.push(script.includes('if (!ready()) return false;') ? 'click' : script.includes('return ready();') ? 'ready' : 'insert');
      return true;
    },
  };
  assert.equal(await sendReply(page, msg('incoming'), 'reply', () => calls.push('mark')), 'sent');
  assert.deepEqual(calls, ['insert', 'ready', 'mark', 'click']);
});

test('a composer that never exposes an enabled Send control is held before marking the send', async () => {
  const page = {
    snapshot: async () => snapshot(msg('incoming')),
    call: async () => {},
    evaluate: async script => {
      assert.ok(!script.includes('if (!ready()) return false;'));
      return !script.includes('return ready();');
    },
  };
  assert.equal(await sendReply(page, msg('incoming'), 'reply', assert.fail, Date.now() + 100), 'blocked');
});

test('an aria-only Send control accepts normalized text after replacing the microphone', async () => {
  for (const sendLabel of ['Send', 'שלח']) {
    let label = 'Voice message';
    let sent = false;
    let marked = false;
    const button = {
      getAttribute: key => key === 'aria-label' ? label : null,
      getClientRects: () => [{}],
      closest: () => null,
      matches: () => false,
      querySelector: () => null,
      click() { assert.ok(marked); sent = true; },
    };
    const composer = {
      innerText: '\n',
      isConnected: true,
      closest: () => ({ querySelectorAll: () => [button] }),
      focus() { document.activeElement = this; },
    };
    const bubble = { getAttribute: key => key === 'data-id' ? 'incoming' : null,
      closest: () => true, isConnected: true };
    const main = { querySelector: () => null,
      querySelectorAll: selector => selector.startsWith('footer') ? [composer] : [bubble] };
    const document = { querySelector: selector => selector === '#main' ? main : null,
      execCommand: () => { composer.innerText = 'Line 1\r\nLine 2\u200b\n'; label = sendLabel; } };
    const page = {
      snapshot: async () => snapshot(msg('incoming'), ...(sent ? [msg('out', true, 'Line 1\nLine 2')] : [])),
      evaluate: async script => runInNewContext(script, { document, window: {},
        location: { origin: 'https://web.whatsapp.com' } }),
    };
    assert.equal(await sendReply(page, msg('incoming'), 'Line 1\nLine 2', () => { marked = true; }), 'sent');
  }
});

test('an expired reply claim prevents the send click', async () => {
  const calls = [];
  const page = {
    snapshot: async () => snapshot(msg('incoming')),
    call: async () => {},
    evaluate: async (script) => {
      if (script.includes('if (!ready()) return false;')) calls.push('click');
      if (script.includes('return ready();')) calls.push('ready');
      return true;
    },
  };
  await assert.rejects(sendReply(page, msg('incoming'), 'reply', () => {
    throw new Error('claim expired');
  }), /claim expired/);
  assert.deepEqual(calls, ['ready']);
});

test('a chat change after the click makes the send uncertain without clicking again', async () => {
  let snapshots = 0;
  let clicks = 0;
  const page = {
    snapshot: async () => ++snapshots === 1 ? snapshot(msg('incoming')) : { chat: 'different@c.us' },
    call: async () => {},
    evaluate: async (script) => {
      if (script.includes('if (!ready()) return false;')) clicks++;
      return true;
    },
  };
  assert.equal(await sendReply(page, msg('incoming'), 'reply', () => {}), 'unknown');
  assert.equal(clicks, 1);
});

test('a bare-message reply re-verifies identity before posting', async () => {
  const calls = [];
  let snapshots = 0;
  const page = {
    snapshot: async () => ++snapshots === 1
      ? { ...snapshot(msg('3AFIXTURE')), token: 'fixture', idFormat: 'bare' }
      : { ...snapshot(msg('3AFIXTURE')), chat: 'unexpected@c.us', token: 'other', idFormat: 'bare' },
    evaluate: async (script) => {
      if (script.includes('if (!ready()) return false;')) calls.push('click');
      if (script.includes("document.execCommand('insertText'")) calls.push('insert');
      return true;
    },
  };
  await assert.rejects(sendReply(page, msg('3AFIXTURE'), 'reply', assert.fail), /Chat identity changed/);
  assert.deepEqual(calls, ['insert']);
});

test('owners policy permits a verified allowlisted group without assigning trust', () => {
  const group = 'fixture-group@g.us';
  const env = { WHATSAPP_WEB_SCOPE: 'all', WHATSAPP_WEB_REPLY_ALLOW: group };
  assert.equal(chatAccess(webConfig(env), group).trusted, false);
  assert.equal(mayReply(webConfig(env), group, false, [], 'active_store'), true);
  assert.equal(mayReply(webConfig(env), group, false, [], 'contact_info'), false);
  assert.equal(mayReply(webConfig(env), 'different@g.us', false, [], 'header'), false);
  assert.equal(mayReply(webConfig({ ...env, WHATSAPP_WEB_NO_REPLY: group }), group, false, [], 'header'), false);
});

test('store group context resolves participants and matches own phone and LID independently', () => {
  const group = 'fixture-group@g.us';
  const me = '15550000133@c.us';
  const ownLid = 'fixture-self@lid';
  const sender = 'fixture-participant@lid';
  const phone = '15550000144@c.us';
  const model = { id: group, active: true, formattedTitle: 'Synthetic group', msgs: { models: [
    { id: { id: 'first', fromMe: false, remote: group, participant: sender }, type: 'chat', body: 'one',
      mentionedJidList: [me], quotedParticipant: 'other@lid' },
    { id: { id: 'second', fromMe: false, remote: group, participant: 'other@lid' }, type: 'chat', body: 'two',
      mentionedJidList: [sender], quotedParticipant: ownLid },
  ] } };
  const collections = { Chat: { getModelsArray: () => [model] }, Contact: new Map([
    [sender, { id: sender, name: 'Synthetic participant', phoneNumber: phone }],
  ]) };
  const window = { require: name => name === 'WAWebCollections' ? collections : {
    getMaybeMePnUser: () => me, getMaybeMeLidUser: () => ownLid,
  } };
  const result = runInNewContext(`(${readActiveStore.toString()})()`, { window });
  assert.equal(result.groupName, 'Synthetic group');
  const [first, second] = result.messages;
  assert.deepEqual(JSON.parse(JSON.stringify(first)), { id: 'first', chat: group, outgoing: false, text: 'one',
    senderId: sender, senderName: 'Synthetic participant', timestamp: null, mediaType: null, caption: null,
    senderPhone: '15550000144', groupName: 'Synthetic group', mentionedMe: true, quotesMe: false });
  assert.equal(second.senderPhone, null);
  assert.equal(second.mentionedMe, false);
  assert.equal(second.quotesMe, true);
});

test('renderer excludes quoted text from the actual reply body', () => {
  const group = 'fixture-group@g.us';
  const header = { getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [] };
  const message = {
    classList: { contains: key => key === 'message-in' }, querySelector: () => null,
    getAttribute: key => key === 'data-id' ? `false_${group}_fixture-message` : null,
    closest() { return this; }, querySelectorAll: selector => selector.startsWith('.selectable-text') ? [
      { innerText: 'Quoted fixture', closest: () => true }, { innerText: 'Reply fixture', closest: () => null },
    ] : [],
  };
  const main = { querySelector: () => header, querySelectorAll: () => [message] };
  const result = runInNewContext(`(${readPage.toString()})()`, {
    location: { origin: 'https://web.whatsapp.com' }, window: {}, URLSearchParams,
    document: { querySelector: selector => selector === '#main' ? main : null, querySelectorAll: () => [] },
  });
  assert.equal(result.chat, group);
  assert.equal(result.messages[0].text, 'Reply fixture');
});

test('a contact drawer alone does not grant owner trust or an automatic owners-policy reply', () => {
  const owner = '15550000166@c.us';
  const config = webConfig({ WHATSAPP_WEB_SCOPE: 'all', WHATSAPP_WEB_OWNERS: '15550000166' });
  assert.equal(chatAccess(config, owner, 'contact_info').trusted, false);
  assert.equal(mayReply(config, owner, false, [], 'contact_info'), false);
  assert.equal(mayReply(config, owner, false, [], 'active_store'), true);
});
