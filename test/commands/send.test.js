import test from 'node:test';
import assert from 'node:assert/strict';
import { createSend } from '../../src/store/requests.js';
import { recordMessage } from '../../src/store/messages.js';
import { message } from '../helpers/fake-engine.js';
import { cliCtx, stdinOf } from '../helpers/cli-ctx.js';
import { run as send } from '../../src/commands/send.js';
import { run as reply } from '../../src/commands/reply.js';

const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  return true;
});
const count = db => db.prepare('SELECT count(*) AS n FROM requests').get().n;

test('send queues a request, waits for the watcher and returns the message id', async () => {
  const t = cliCtx();
  const out = await send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('hi there\n') });
  assert.equal(out.exitCode ?? 0, 0);
  assert.equal(out.output.status, 'sent');
  assert.match(out.output.message_id, /^SENT/);
  assert.deepEqual(t.engine.sends.map(s => [s.chatId, s.text]), [['1555000@c.us', 'hi there']]);
});

test('a bare phone number becomes <digits>@c.us; a group id is allowed; junk is invalid_target', async () => {
  const t = cliCtx();
  await send({ ...t.base, args: ['1555000'], stdin: stdinOf('a') });
  await send({ ...t.base, args: ['12345-678@g.us'], stdin: stdinOf('b') });
  assert.deepEqual(t.engine.sends.map(s => s.chatId), ['1555000@c.us', '12345-678@g.us']);
  await rejects(send({ ...t.base, args: ['not a chat'], stdin: stdinOf('c') }), 'invalid_target');
  assert.equal(count(t.db), 2);
});

test('an empty or whitespace-only text is rejected with empty_text before anything is queued', async () => {
  const t = cliCtx();
  for (const text of ['', '   \n\t\n', '​']) {
    await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf(text) }), 'empty_text');
  }
  assert.equal(count(t.db), 0);
});

test('4096 code points pass, 4097 are text_too_long (code points, not UTF-16 units)', async () => {
  const t = cliCtx();
  await send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('😀'.repeat(4096)) });
  assert.equal(count(t.db), 1);
  await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('😀'.repeat(4097)) }), 'text_too_long');
  await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('a'.repeat(4097)) }), 'text_too_long');
  assert.equal(count(t.db), 1);
});

test('a TTY stdin is stdin_required', async () => {
  const t = cliCtx();
  await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('x', true) }), 'stdin_required');
  await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: null }), 'stdin_required');
  assert.equal(count(t.db), 0);
});

test('stdin can be a stream; bytes are decoded as UTF-8 across chunk boundaries', async () => {
  const t = cliCtx();
  const bytes = Buffer.from('héllo 😀');
  const stream = (async function* () { yield bytes.subarray(0, 3); yield bytes.subarray(3, 9); yield bytes.subarray(9); })();
  stream.isTTY = false;
  await send({ ...t.base, args: ['1555000@c.us'], stdin: stream });
  assert.equal(t.engine.sends[0].text, 'héllo 😀');
});

test('no heartbeat, or one 10 s old, is watcher_not_running and queues nothing', async () => {
  const t = cliCtx({ alive: false });
  await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('x') }), 'watcher_not_running');
  t.beat();
  t.clock.advance(10_000);
  await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('x') }), 'watcher_not_running');
  t.clock.advance(-1);
  await send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('x') });
  assert.equal(count(t.db), 1);
});

test('an idempotency key returns the first result, even when the watcher is gone', async () => {
  const t = cliCtx();
  const first = await send({ ...t.base, args: ['1555000@c.us', '--idempotency-key', 'k1'], stdin: stdinOf('once') });
  t.clock.advance(60_000);
  const again = await send({ ...t.base, args: ['1555000@c.us', '--idempotency-key=k1'], stdin: stdinOf('once') });
  assert.deepEqual(again.output, first.output);
  assert.equal(t.engine.sends.length, 1);
  await rejects(send({ ...t.base, args: ['1555000@c.us', '--idempotency-key', 'k1'], stdin: stdinOf('different') }),
    'idempotency_conflict');
  await rejects(send({ ...t.base, args: ['1666000@c.us', '--idempotency-key', 'k1'], stdin: stdinOf('once') }),
    'idempotency_conflict');
});

test('failed sends map to their stored error code', async () => {
  const t = cliCtx();
  t.engine.sendScript.push({ status: 'failed', code: 'composer_busy' });
  await assert.rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('x') }), e => {
    assert.equal(e.code, 'composer_busy');
    assert.equal(e.retryable, true);
    return true;
  });
  t.engine.sendScript.push({ status: 'failed', code: 'invalid_target' });
  await rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('y') }), 'invalid_target');
});

test('rate_limited carries retry_after_ms', async () => {
  const t = cliCtx();
  await send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('one') });
  await assert.rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('two') }), e => {
    assert.equal(e.code, 'rate_limited');
    assert.equal(e.retryable, true);
    assert.ok(e.detail.retry_after_ms > 0);
    return true;
  });
});

test('an unknown outcome is send_unknown, not retryable, and mentions not resending', async () => {
  const t = cliCtx();
  t.engine.sendScript.push('timeout');
  await assert.rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('x') }), e => {
    assert.equal(e.code, 'send_unknown');
    assert.equal(e.retryable, false);
    assert.match(e.message, /not (re)?send|do not/i);
    return true;
  });
});

test('no outcome within 30 s is send_pending with the request id; polling is every 100 ms', async () => {
  const t = cliCtx({ watcher: false });
  await assert.rejects(send({ ...t.base, args: ['1555000@c.us'], stdin: stdinOf('x') }), e => {
    assert.equal(e.code, 'send_pending');
    assert.equal(e.retryable, false);
    const id = t.db.prepare('SELECT id FROM requests').get().id;
    assert.equal(e.detail.request_id, id);
    assert.ok(e.message.includes(id));
    return true;
  });
  assert.ok(t.sleeps.every(ms => ms === 100));
  assert.ok(t.sleeps.length >= 299 && t.sleeps.length <= 301);
});

test('reply sends to the event chat, records the event id and supports --quote', async () => {
  const t = cliCtx();
  const msg = message({ id: 'M1', chat: '1555000@c.us', ts: t.clock.now() - 1000 });
  const { event } = recordMessage(t.db, msg, { now: t.clock.now(), wake: true });
  const out = await reply({ ...t.base, args: [event.id], stdin: stdinOf('thanks') });
  assert.equal(out.output.status, 'sent');
  assert.equal(t.engine.sends[0].chatId, '1555000@c.us');
  assert.equal(t.db.prepare('SELECT event_id FROM requests').get().event_id, event.id);
  t.clock.advance(5000);
  await assert.rejects(reply({ ...t.base, args: [event.id, '--quote', 'M1'], stdin: stdinOf('re') }),
    e => e.code === 'quote_unsupported');
  assert.equal(t.engine.sends.at(-1).quote, 'M1');
});

test('reply to an unknown event is event_not_found; empty text is checked first', async () => {
  const t = cliCtx();
  await rejects(reply({ ...t.base, args: ['evt_nope'], stdin: stdinOf('x') }), 'event_not_found');
  await rejects(reply({ ...t.base, args: ['evt_nope'], stdin: stdinOf(' ') }), 'empty_text');
  await rejects(reply({ ...t.base, args: [], stdin: stdinOf('x') }), 'usage');
  await rejects(send({ ...t.base, args: ['a', 'b'], stdin: stdinOf('x') }), 'usage');
  await rejects(send({ ...t.base, args: ['1555000@c.us', '--bogus'], stdin: stdinOf('x') }), 'usage');
});

test('an existing queued request via createSend is not duplicated by the same key', async () => {
  const t = cliCtx({ watcher: false });
  createSend(t.db, { chat: '1555000@c.us', text: 'x', idempotencyKey: 'k', now: t.clock.now() });
  await assert.rejects(send({ ...t.base, args: ['1555000@c.us', '--idempotency-key', 'k'], stdin: stdinOf('x') }),
    e => e.code === 'send_pending');
  assert.equal(count(t.db), 1);
});
