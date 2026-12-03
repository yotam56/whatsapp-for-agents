import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatAccess, chatCandidates, mayReply, recordFault, webConfig } from '../src/web-scope.js';
import { claimDelivery, openWebInbox, scanAll } from '../src/web.js';

const direct = '15550000001@c.us';
const group = '1234@g.us';
const row = (id, preview, unread = 0) => ({ id, preview, unread, time: '12:00', outgoing: false });
const bubble = (chat, id, text) => ({ id, chat, text, outgoing: false });

test('all-mode trusts only verified direct owners and gates replies', () => {
  const config = webConfig({ WHATSAPP_WEB_SCOPE: 'all', WHATSAPP_WEB_OWNERS: '15550000001' });
  assert.deepEqual(chatAccess(config, direct), { chatType: 'direct', trusted: true });
  assert.equal(chatAccess(config, '15550000001@lid').trusted, false);
  assert.equal(chatAccess(config, group).trusted, false);
  assert.equal(chatAccess(config, '15550000002@c.us').trusted, false);
  assert.equal(mayReply(config, group, false), false);
  assert.equal(mayReply(config, group, true), true);
  assert.equal(mayReply({ ...config, noReply: new Set([group]) }, group, true), false);
  assert.equal(mayReply({ ...config, replyPolicy: 'none' }, direct, true), false);
  assert.equal(webConfig({}).scope, 'listed');
  assert.equal(webConfig({}).replyPolicy, 'all');
});

test('single-tab scan watches the open chat without a badge and visits verified changed rows', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  let current = direct;
  let rows = [row(direct, 'old'), row(group, 'old')];
  const history = new Map([
    [direct, [bubble(direct, 'old-a', 'old')]],
    [group, [bubble(group, 'old-b', 'old')]],
  ]);
  const visited = [];
  const page = {
    chatList: async (chat) => {
      if (!chat) return { rows, unverified: 0 };
      visited.push(chat);
      current = chat;
      return true;
    },
    snapshot: async () => ({ chat: current, messages: history.get(current) }),
  };
  assert.equal(await scanAll(db, page, () => true), '');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM web_events').get().count, 0);
  history.get(direct).push(bubble(direct, 'a1', 'one'), bubble(direct, 'a2', 'two'));
  history.get(group).push({ ...bubble(group, 'b1', 'other chat'), senderName: 'Owner', senderId: '15550000002@c.us' });
  rows = [row(direct, 'old'), row(group, 'other chat', 1)];
  assert.equal(await scanAll(db, page, () => true), '');
  assert.deepEqual(visited, [group, direct]);
  assert.equal(await scanAll(db, page, () => true), '');
  const result = db.prepare('SELECT chat, messages FROM web_events JOIN web_context ON id = event_id ORDER BY seq').all();
  assert.deepEqual(result.map(batch => [batch.chat, JSON.parse(batch.messages).map(message => message.id)]),
    [[direct, ['a1', 'a2']], [group, ['b1']]]);
  assert.equal(claimDelivery(db), undefined, 'the batch waits for its quiet period');
  db.exec('UPDATE web_context SET batch_until = 0');
  assert.equal(claimDelivery(db).chat, direct);
  assert.equal(claimDelivery(db).chat, group);
  assert.equal(claimDelivery(db), undefined);
});

test('restored row baselines do not replay history and fault notifications are limited', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  const rows = [row(direct, 'existing', 2)];
  assert.deepEqual(chatCandidates(db, rows), []);
  assert.deepEqual(chatCandidates(db, rows), []);
  assert.deepEqual(chatCandidates(db, [{ ...rows[0], time: 'Yesterday' }]), []);
  assert.equal(await scanAll(db, { chatList: async () => ({ fault: 'logged_out' }) }, () => true), 'logged_out');
  assert.equal(recordFault(db, 'logged_out', 1000).type, 'whatsapp.fault');
  assert.equal(recordFault(db, 'logged_out', 2000), null);
  assert.equal(recordFault(db, 'chrome_or_scan_unavailable', 2000).fault, 'chrome_or_scan_unavailable');
});

test('a mismatched candidate never contributes message data or changes the baseline', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  let current = direct;
  let rows = [row(direct, 'existing'), row(group, 'existing')];
  const page = {
    chatList: async (chat) => {
      if (!chat) return { rows, unverified: 0 };
      current = chat === group ? 'wrong@c.us' : direct;
      return true;
    },
    snapshot: async () => ({ chat: current, messages: [bubble(current, current, 'fixture')] }),
  };
  await scanAll(db, page, () => true);
  rows = [row(direct, 'existing'), row(group, 'new', 1)];
  assert.equal(await scanAll(db, page, () => true), 'chat_identity_mismatch');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM web_events').get().count, 0);
  assert.equal(db.prepare('SELECT chat FROM web_candidates').get().chat, group);
  assert.deepEqual(chatCandidates(db, rows), []);
});

test('opening a chat does not consume a candidate while its new message is still rendering', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  let current = direct;
  let rows = [row(direct, 'old'), row(group, 'old')];
  let text = null;
  const page = {
    chatList: async (chat) => {
      if (!chat) return { rows, unverified: 0 };
      current = chat;
      if (chat === group) rows = [rows[0], { ...rows[1], unread: 0 }];
      return true;
    },
    snapshot: async () => ({
      chat: current,
      messages: current === group ? [bubble(group, 'new-group', text)] : [bubble(direct, 'old-direct', 'old')],
    }),
  };
  await scanAll(db, page, () => true);
  rows = [rows[0], row(group, 'new', 1)];
  assert.equal(await scanAll(db, page, () => true), 'chat_history_incomplete');
  assert.equal(rows[1].unread, 0);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM web_events').get().count, 0);
  db.exec('UPDATE web_candidates SET retry_at = 0');
  text = 'now rendered';
  assert.equal(await scanAll(db, page, () => true), '');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM web_events').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM web_candidates').get().count, 0);
});

test('a sidebar change caused by an outgoing bubble never wakes on older incoming text', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  let current = direct;
  let rows = [row(direct, 'old'), row(group, 'old')];
  const page = {
    chatList: async (chat) => {
      if (!chat) return { rows, unverified: 0 };
      current = chat;
      return true;
    },
    snapshot: async () => ({
      chat: current,
      messages: current === group
        ? [bubble(group, 'old-group', 'old'), { ...bubble(group, 'out-group', 'outgoing'), outgoing: true }]
        : [bubble(direct, 'old-direct', 'old')],
    }),
  };
  await scanAll(db, page, () => true);
  rows = [rows[0], row(group, 'outgoing')];
  assert.equal(await scanAll(db, page, () => true), '');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM web_events').get().count, 0);
});
