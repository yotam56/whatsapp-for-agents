import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openInbox } from '../src/inbox.js';

const event = { id: 'event-a', receivedAt: '2026-12-02T10:30:00.000Z' };

test('duplicate events are stored once and the whole batch rolls back if storage fails', (t) => {
  const inbox = openInbox(':memory:');
  t.after(() => inbox.close());
  assert.throws(() => inbox.enqueue([event, { id: 'event-b', receivedAt: null }]));
  assert.deepEqual(inbox.status().counts, {});
  inbox.enqueue([event, event]);
  assert.deepEqual(inbox.status().counts, { pending: 1 });
});

test('pending deliveries survive reopen and an interrupted attempt requires review', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'whatsapp-inbox-test-'));
  const path = join(directory, 'events.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  let inbox = openInbox(path);
  try {
    inbox.enqueue([event, { ...event, id: 'event-b' }]);
    assert.equal(inbox.claim(1000).id, event.id);
  } finally {
    inbox.close();
  }
  inbox = openInbox(path);
  try {
    assert.equal(inbox.claim(2000), undefined);
    const next = inbox.claim(31_001);
    assert.equal(next.id, 'event-b');
    inbox.finish(next);
    assert.deepEqual(inbox.status().counts, { accepted: 1, held: 1 });
    assert.equal(inbox.status().held[0].id, event.id);
    assert.equal(inbox.resolve(event.id, 'retry'), true);
    const retry = inbox.claim(31_002);
    assert.equal(retry.id, event.id);
    inbox.finish(retry, 'Simulated delivery error');
    assert.equal(inbox.resolve(event.id, 'dismiss'), true);
    inbox.enqueue([event]);
    assert.deepEqual(inbox.status().counts, { accepted: 1, dismissed: 1 });
  } finally {
    inbox.close();
  }
});

test('Cloud delivery retries transient failures with the same ID and allows the next eligible record', () => {
  const inbox = openInbox(':memory:');
  try {
    const receivedAt = new Date(0).toISOString();
    inbox.enqueue([{ id: 'retry', receivedAt }, { id: 'next', receivedAt }]);
    const first = inbox.claim(1000, true);
    assert.equal(inbox.finish(first, 'temporary failure', { retryable: true, now: 1000 }), true);
    assert.equal(inbox.claim(1100, true).id, 'next');
    const retried = inbox.claim(31_100, true);
    assert.equal(retried.id, 'retry');
    assert.equal(retried.attempts, 2);
  } finally { inbox.close(); }
});
