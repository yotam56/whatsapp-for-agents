import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendReply } from '../src/web-browser.js';
import { openWebInbox, recordSnapshot } from '../src/web.js';

const chat = 'fixture@c.us';
const msg = (id, outgoing = false, text = 'fixture') => ({ chat, id, outgoing, text });
const snapshot = (...messages) => ({ chat, messages });

test('baseline, reconnect overlap, duplicates, and outgoing bubbles', (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  const count = () => db.prepare('SELECT count(*) AS count FROM web_events').get().count;
  recordSnapshot(db, snapshot(msg('old')));
  assert.equal(count(), 0);
  recordSnapshot(db, snapshot(msg('unrelated-history')));
  assert.equal(count(), 0);
  const live = snapshot(msg('old'), msg('new-a'), msg('sent', true), msg('new-b'));
  recordSnapshot(db, live);
  recordSnapshot(db, live);
  assert.equal(count(), 2);
});

test('reply refuses a changed chat before touching the browser', async () => {
  const page = { snapshot: async () => ({ chat: 'other@c.us' }) };
  await assert.rejects(sendReply(page, msg('incoming'), 'reply', assert.fail), /original incoming message/);
});

test('only commits a verified reply after marking the send as uncertain', async () => {
  const calls = [];
  let snapshots = 0;
  const page = {
    snapshot: async () => ++snapshots === 1 ? snapshot(msg('incoming')) : snapshot(msg('incoming'), msg('out', true, 'reply')),
    evaluate: async (script) => {
      if (script.includes('button.click()')) calls.push('click');
      return true;
    },
    call: async (method) => calls.push(method),
  };
  assert.equal(await sendReply(page, msg('incoming'), 'reply', () => calls.push('mark')), 'sent');
  assert.deepEqual(calls, ['Input.insertText', 'mark', 'click']);
});
