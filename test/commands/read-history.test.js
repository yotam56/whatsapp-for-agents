import test from 'node:test';
import assert from 'node:assert/strict';
import { recordMessage } from '../../src/store/messages.js';
import { message } from '../helpers/fake-engine.js';
import { cliCtx } from '../helpers/cli-ctx.js';
import { run as read } from '../../src/commands/read.js';
import { run as history } from '../../src/commands/history.js';

const CHAT = '1555000@c.us';

function seed(t, n, { wakeLast = true } = {}) {
  const base = t.clock.now() - 60_000;
  let event = null;
  for (let i = 1; i <= n; i++) {
    const last = i === n;
    const msg = message({ id: `M${i}`, chat: CHAT, ts: base + i * 1000, text: `msg ${i}` });
    const r = recordMessage(t.db, msg, { now: base + i * 1000, wake: last && wakeLast });
    if (r.event) event = r.event;
  }
  return event;
}

test('read returns the event plus the N messages before it, oldest first', async () => {
  const t = cliCtx({ alive: false });
  const event = seed(t, 8);
  const { output } = await read({ ...t.base, args: [event.id, '--context', '3'] });
  assert.equal(output.event.id, event.id);
  assert.equal(output.event.message.text.body, 'msg 8');
  assert.deepEqual(output.context.map(m => m.id), ['M5', 'M6', 'M7']);
});

test('read defaults to 20 context messages, caps at 100, accepts 0', async () => {
  const t = cliCtx({ alive: false });
  const event = seed(t, 30);
  assert.equal((await read({ ...t.base, args: [event.id] })).output.context.length, 20);
  assert.equal((await read({ ...t.base, args: [event.id, '--context', '0'] })).output.context.length, 0);
  assert.equal((await read({ ...t.base, args: [event.id, '--context=500'] })).output.context.length, 29);
  await assert.rejects(read({ ...t.base, args: [event.id, '--context', 'x'] }), e => e.code === 'usage');
});

test('read of an unknown event is event_not_found', async () => {
  const t = cliCtx();
  await assert.rejects(read({ ...t.base, args: ['evt_x'] }), e => e.code === 'event_not_found');
  await assert.rejects(read({ ...t.base, args: [] }), e => e.code === 'usage');
});

test('read with too little context and a live watcher queues a history request and waits', async () => {
  const t = cliCtx();
  const event = seed(t, 2);
  const before = t.clock.now() - 3_600_000;
  t.engine.store(message({ id: 'OLD1', chat: CHAT, ts: before, text: 'old' }));
  t.engine.store(message({ id: 'M1', chat: CHAT, ts: t.clock.now() - 59_000, text: 'msg 1' }));
  const { output } = await read({ ...t.base, args: [event.id, '--context', '5'] });
  const reqs = t.db.prepare("SELECT kind, state FROM requests").all();
  assert.deepEqual(reqs.map(r => [r.kind, r.state]), [['history', 'done']]);
  assert.ok(output.context.some(m => m.id === 'M1'));
});

test('read with a dead watcher answers from SQLite and queues nothing', async () => {
  const t = cliCtx({ alive: false });
  const event = seed(t, 2);
  const { output } = await read({ ...t.base, args: [event.id, '--context', '5'] });
  assert.equal(output.context.length, 1);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);
});

test('read with enough stored context never queues a history request', async () => {
  const t = cliCtx();
  const event = seed(t, 6);
  await read({ ...t.base, args: [event.id, '--context', '3'] });
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);
});

test('history returns the last N messages and supports --before', async () => {
  const t = cliCtx({ alive: false });
  seed(t, 10);
  const a = (await history({ ...t.base, args: [CHAT, '--limit', '4'] })).output;
  assert.equal(a.chat, CHAT);
  assert.deepEqual(a.messages.map(m => m.id), ['M7', 'M8', 'M9', 'M10']);
  const b = (await history({ ...t.base, args: ['1555000', '--limit=3', '--before', 'M5'] })).output;
  assert.deepEqual(b.messages.map(m => m.id), ['M2', 'M3', 'M4']);
});

test('history validates its input', async () => {
  const t = cliCtx({ alive: false });
  seed(t, 3);
  await assert.rejects(history({ ...t.base, args: ['nope'] }), e => e.code === 'invalid_target');
  await assert.rejects(history({ ...t.base, args: [CHAT, '--limit', '0'] }), e => e.code === 'usage');
  await assert.rejects(history({ ...t.base, args: [CHAT, '--before', 'ZZ'] }), e => e.code === 'message_not_found');
  await assert.rejects(history({ ...t.base, args: [] }), e => e.code === 'usage');
});

test('history asks the watcher when fewer messages are stored than asked, then answers', async () => {
  const t = cliCtx();
  seed(t, 2, { wakeLast: false });
  t.engine.store(message({ id: 'OLD1', chat: CHAT, ts: t.clock.now() - 30_000, text: 'old' }));
  for (const id of ['M1', 'M2']) {
    t.engine.store(message({ id, chat: CHAT, ts: t.clock.now() - 60_000 + Number(id[1]) * 1000, text: id }));
  }
  const { output } = await history({ ...t.base, args: [CHAT, '--limit', '5'] });
  assert.ok(output.messages.some(m => m.id === 'OLD1'));
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM requests WHERE kind = 'history'").get().n, 1);
});
