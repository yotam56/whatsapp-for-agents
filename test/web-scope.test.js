import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acknowledgeRow, chatAccess, chatCandidates, mayReply, recordFault, webConfig } from '../src/web-scope.js';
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
  assert.equal(await scanAll(db, page, () => true), 'candidate_chat_unverified');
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

test('anonymous rows resolve to independently verified chats, and identical bare IDs stay separate', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  const other = '15550000002@c.us';
  const ownerHint = 'hint:Fixture Owner';
  const otherHint = 'hint:Copied owner title';
  let current = direct;
  let rows = [{ ...row(ownerHint, 'before'), chat: null, active: true }, { ...row(otherHint, 'before'), chat: null }];
  const history = new Map([[direct, [bubble(direct, '3AOLD', 'baseline')]], [other, []]]);
  const page = {
    chatList: async (hint) => {
      if (!hint) return { rows, rowCount: 2, unverified: 2 };
      current = hint === ownerHint ? direct : other;
      return true;
    },
    snapshot: async () => ({ chat: current, messages: history.get(current), navigationConfirmed: current === other }),
  };
  await scanAll(db, page, () => true);
  history.get(direct).push(bubble(direct, '3ASHARED', 'first'));
  history.get(other).push({ ...bubble(other, '3ASHARED', 'second'), senderName: 'Fixture Owner' });
  rows = [rows[0], { ...rows[1], preview: 'second', unread: 1 }];
  assert.equal(await scanAll(db, page, () => true), '');
  assert.equal(current, direct);
  await scanAll(db, page, () => true);
  const events = db.prepare('SELECT id, chat, message_id FROM web_events ORDER BY seq').all();
  assert.equal(events.length, 2);
  assert.notEqual(events[0].id, events[1].id);
  assert.equal(events[0].message_id, events[1].message_id);
  assert.equal(chatAccess(webConfig({ WHATSAPP_WEB_OWNERS: '15550000001' }), events[1].chat).trusted, false);
});

test('an unverified starting view and a failed candidate do not stop other chats', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  const starting = 'hint:Starting view';
  const unknown = 'hint:Unverified target';
  const valid = 'hint:Reachable target';
  let current = starting;
  let rows = [{ ...row(starting, 'baseline'), active: true }, row(unknown, 'baseline'), row(valid, 'baseline')];
  const page = {
    chatList: async (hint) => {
      if (!hint) return { rows, rowCount: rows.length };
      current = hint;
      return true;
    },
    snapshot: async () => current === valid
      ? { chat: direct, navigationConfirmed: true, messages: [bubble(direct, '3AREACHABLE', 'new')] }
      : { idFormat: 'none', chat: null, messages: [] },
  };
  await scanAll(db, page, () => true);
  rows = [rows[0], row(unknown, 'first unread', 1), row(valid, 'second unread', 1)];
  await scanAll(db, page, () => true);
  assert.equal(current, starting);
  assert.equal(db.prepare('SELECT chat FROM web_events').get().chat, direct);
  assert.equal(db.prepare('SELECT chat FROM web_candidates').get().chat, unknown);
});

test('a late proof for the old chat does not resolve a row click that did not navigate', async (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  let rows = [{ ...row('hint:Starting', 'baseline'), active: true }, row('hint:Did not open', 'baseline')];
  let clicked = false;
  const page = {
    chatList: async hint => {
      if (!hint) return { rows, rowCount: rows.length };
      clicked = true;
      return true;
    },
    snapshot: async () => clicked
      ? { chat: direct, navigationConfirmed: false, messages: [bubble(direct, '3AOLD', 'old')] }
      : { chat: null, messages: [] },
  };
  await scanAll(db, page, () => true);
  rows = [rows[0], row('hint:Did not open', 'new', 1)];
  await scanAll(db, page, () => true);
  assert.equal(db.prepare('SELECT count(*) AS count FROM web_events').get().count, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM web_candidates').get().count, 1);
});

test('unverified rows pause after repeated failure and new activity makes them eligible again', (t) => {
  const db = openWebInbox(':memory:');
  t.after(() => db.close());
  const hint = 'hint:Fixture';
  chatCandidates(db, [row(hint, 'baseline')]);
  const changed = row(hint, 'changed', 1);
  assert.equal(chatCandidates(db, [changed]).length, 1);
  for (let i = 0; i < 6; i++) acknowledgeRow(db, changed, false);
  db.exec('UPDATE web_candidates SET retry_at = 0');
  assert.equal(chatCandidates(db, [changed]).length, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM web_candidates').get().count, 1);
  assert.equal(chatCandidates(db, [row(hint, 'new activity', 2)]).length, 1);
});
