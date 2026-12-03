import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { sendVerifiedMessage } from '../src/web-browser.js';
import { openWebInbox, proactiveSend } from '../src/web.js';
import { webConfig } from '../src/web-scope.js';

const chat = '15550000188@c.us';
const group = 'fixture@g.us';
const token = 'fixture-token';
const conf = webConfig({ WHATSAPP_WEB_SCOPE: 'all', WHATSAPP_WEB_OWNERS: '15550000188',
  WHATSAPP_WEB_REPLY_ALLOW: group, WHATSAPP_WEB_APPROVAL_HASH: createHash('sha256').update(token).digest('hex') });
const request = { chat, config: conf, allowed: () => true, readText: () => 'fixture text' };

test('new sends gate recipients and approval before attaching to the browser', async () => {
  const db = openWebInbox(':memory:');
  try {
    await assert.rejects(proactiveSend(db, { ...request, chat: '15550000189@c.us' }, { getTargets: assert.fail }), /denied/);
    await assert.rejects(proactiveSend(db, { ...request, chat: group }, { getTargets: assert.fail }), /approval/);
    await assert.rejects(proactiveSend(db, { ...request, chat: group, token: 'wrong' }, { getTargets: assert.fail }), /approval/);
  } finally { db.close(); }
});

test('approved group sends use one durable record and refuse changed text for the same request', async () => {
  const db = openWebInbox(':memory:');
  let sent = 0;
  const dependencies = {
    getTargets: async () => [{}],
    attach: async (_, work) => work({ snapshot: async () => ({ chat: group, identitySource: 'active_store' }) }),
    send: async (_page, target, text, mark) => {
      assert.equal(target, group);
      assert.equal(text, 'fixture text');
      mark();
      sent++;
      return 'sent';
    },
  };
  const input = { ...request, chat: group, token, requestId: 'fixture-request' };
  try {
    await proactiveSend(db, input, dependencies);
    await proactiveSend(db, input, dependencies);
    assert.equal(sent, 1);
    assert.equal(db.prepare('SELECT state FROM web_sends').get().state, 'sent');
    await assert.rejects(proactiveSend(db, { ...input, readText: () => 'changed' }, dependencies), /different send/);
  } finally { db.close(); }
});

test('an uncertain new message blocks another attempt in the same chat', async () => {
  const db = openWebInbox(':memory:');
  const dependencies = {
    getTargets: async () => [{}],
    attach: async (_, work) => work({ snapshot: async () => ({ chat, identitySource: 'header' }) }),
    send: async (_page, _target, _text, mark) => { mark(); throw new Error('connection lost'); },
  };
  try {
    await assert.rejects(proactiveSend(db, request, dependencies), /unknown/);
    await assert.rejects(proactiveSend(db, { ...request, requestId: 'new-attempt' }, { getTargets: assert.fail }),
      /unfinished/);
  } finally { db.close(); }
});

test('the in-page send guard accepts an empty verified view and clears its own blocked draft', async () => {
  for (const disabled of [false, true]) {
    let clicked = false;
    let observedChat = chat;
    const header = {
      isConnected: true, innerText: 'Synthetic title',
      getAttribute: key => key === 'data-chat-id' ? observedChat : null,
      querySelectorAll: () => [],
    };
    const button = { getClientRects: () => [{}], getAttribute: () => 'Send', closest: () => null,
      matches: selector => selector === ':disabled' && disabled, click() { clicked = true; } };
    const composer = {
      innerText: '', isConnected: true, closest: () => ({ querySelectorAll: () => [button] }),
      focus() { document.activeElement = this; },
    };
    const main = {
      contains: node => node === header,
      querySelector: selector => selector === 'header' ? header : null,
      querySelectorAll: selector => selector.startsWith('footer') ? [composer] : [],
    };
    const document = {
      querySelector: selector => selector === '#main' ? main : null, querySelectorAll: () => [],
      execCommand(command, _, value) {
        if (command === 'insertText') {
          composer.innerText = value;
          header.innerText = 'Synthetic title\nTyping';
        } else if (command === 'delete') composer.innerText = '';
      },
      createRange: () => ({ selectNodeContents() {} }),
    };
    const window = { __waBridgeVerifiedChat: { chat, header, main, token: 'fixture-token',
      anchor: header, anchorId: null }, getSelection: () => ({ removeAllRanges() {}, addRange() {} }) };
    const page = {
      snapshot: async () => ({ chat, token: 'fixture-token', identitySource: 'header', messages: clicked
        ? [{ id: 'fixture-out', outgoing: true, text: 'fixture draft' }] : [] }),
      evaluate: async script => runInNewContext(script, { document, window, URLSearchParams,
        location: { origin: 'https://web.whatsapp.com' } }),
    };
    const deadline = Date.now() + (disabled ? 200 : 2000);
    assert.equal(await sendVerifiedMessage(page, chat, 'fixture draft', disabled ? assert.fail : () => {},
      { deadline }), disabled ? 'blocked' : 'sent');
    assert.equal(clicked, !disabled);
    if (disabled) assert.equal(composer.innerText, '');
    observedChat = '15550000189@c.us';
    await assert.rejects(sendVerifiedMessage(page, chat, 'wrong chat', assert.fail), /expired before typing/);
  }
});

test('the store-based send guard refuses a changed active chat before touching the composer', async () => {
  const header = { isConnected: true, getAttribute: () => null, querySelectorAll: () => [] };
  const main = { contains: () => true, querySelector: selector => selector === 'header' ? header : null,
    querySelectorAll: () => [] };
  let reads = 0;
  const window = { __waBridgeVerifiedChat: { chat, token: 'token', header, main, anchor: header, anchorId: null, storeChat: chat },
    require: () => ({ Chat: { getModelsArray: () => [{ active: true, id: ++reads === 1 ? chat : '15550000189@c.us' }] } }) };
  const context = { window, URLSearchParams, location: { origin: 'https://web.whatsapp.com' },
    document: { querySelector: selector => selector === '#main' ? main : null, querySelectorAll: () => [],
      execCommand: assert.fail } };
  const page = { snapshot: async () => ({ chat, token: 'token', identitySource: 'active_store', messages: [] }),
    evaluate: async script => runInNewContext(script, context) };
  await assert.rejects(sendVerifiedMessage(page, chat, 'fixture', assert.fail), /expired before typing/);
  assert.equal(reads, 2);
});
