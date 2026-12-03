import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChatId, normalizeJid, messageKey, eventIdFor, codePointLength, textHash,
  chatType, isIgnoredChat } from '../src/ids.js';
import { BridgeError, toErrorJson } from '../src/errors.js';

test('parseChatId rejects spaces and dashes', () => {
  assert.throws(() => parseChatId('+972 50-123-4567'), { code: 'invalid_target' });
});
test('parseChatId turns digits into @c.us', () => {
  assert.equal(parseChatId('972501234567'), '972501234567@c.us');
  assert.equal(parseChatId('+972501234567'), '972501234567@c.us');
});
test('parseChatId passes valid ids and rejects broadcast', () => {
  assert.equal(parseChatId('1203@g.us'), '1203@g.us');
  assert.equal(parseChatId('55512345@lid'), '55512345@lid');
  assert.throws(() => parseChatId('status@broadcast'), { code: 'invalid_target' });
  assert.throws(() => parseChatId(''), { code: 'invalid_target' });
});
test('normalizeJid maps s.whatsapp.net and accepts objects', () => {
  assert.equal(normalizeJid('1@s.whatsapp.net'), '1@c.us');
  assert.equal(normalizeJid({ _serialized: '2@c.us' }), '2@c.us');
  assert.equal(normalizeJid(null), null);
});
test('chat classification', () => {
  assert.equal(chatType('1@c.us'), 'direct');
  assert.equal(chatType('1@g.us'), 'group');
  assert.equal(isIgnoredChat('status@broadcast'), true);
  assert.equal(isIgnoredChat('1@newsletter'), true);
  assert.equal(isIgnoredChat('1@c.us'), false);
});
test('messageKey strips 0.2-style prefixes', () => {
  assert.equal(messageKey('1@c.us', 'true_1@c.us_ABC'), '1@c.us\x1fABC');
  assert.equal(messageKey('1@c.us', '1@c.us\x1fABC'), '1@c.us\x1fABC');
  assert.equal(messageKey('1@c.us', 'ABC'), '1@c.us\x1fABC');
});
test('eventIdFor is stable', () => {
  const k = '1@c.us\x1fABC';
  assert.equal(eventIdFor(k), eventIdFor(k));
  assert.match(eventIdFor(k), /^evt_[0-9a-f]{24}$/);
});
test('text helpers', () => {
  assert.equal(codePointLength('👍'), 1);
  assert.equal(textHash(' a\r\nb '), textHash('a\nb'));
});
test('toErrorJson', () => {
  assert.deepEqual(toErrorJson(new BridgeError('x', 'm', { retryable: true })),
    { error: { code: 'x', message: 'm', retryable: true } });
  assert.equal(toErrorJson(new Error('boom')).error.code, 'internal_error');
});
