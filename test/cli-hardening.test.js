import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openWebInbox, recordSnapshot } from '../src/web.js';

const cli = fileURLToPath(new URL('../bin/whatsapp-for-agents.js', import.meta.url));

test('CLI reads stored content without Chrome and takes reply policy only from the env file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-cli-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conf = join(dir, 'fixture.env');
  writeFileSync(conf, 'WHATSAPP_WEB_SCOPE=all\nWHATSAPP_WEB_REPLY_POLICY=owners\n');
  const chat = '15550000177@c.us';
  const row = id => ({ chat, id, text: 'synthetic text', outgoing: false });
  const db = openWebInbox(join(dir, 'browser.sqlite'));
  recordSnapshot(db, { chat, messages: [row('old')], identitySource: 'header' });
  recordSnapshot(db, { chat, messages: [row('old'), row('new')], identitySource: 'header' });
  const { id } = db.prepare('SELECT id FROM web_events').get();
  db.close();

  const run = args => spawnSync(process.execPath, args, { cwd: tmpdir(), encoding: 'utf8',
    env: { ...process.env, WHATSAPP_WEB_REPLY_POLICY: 'all', WHATSAPP_WEB_OWNERS: '15550000177',
      WHATSAPP_WEB_DB: 'browser.sqlite' } });
  for (const args of [[cli, 'web-read', id, `--env-file=${conf}`], [cli, 'web-read', '--env-file', conf, id]]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    const view = JSON.parse(result.stdout);
    assert.equal(view.text, 'synthetic text');
    assert.equal(view.trusted, false);
    assert.equal(view.replyAllowed, false);
  }
});

test('web-init help does not create a file and Cloud status reports a missing path', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-cli-help-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, WHATSAPP_BRIDGE_DB: 'cloud-missing.sqlite' } });
  assert.equal(run('web-init', '--help').status, 0);
  assert.equal(existsSync(join(dir, '--help')), false);
  const status = run('status');
  assert.equal(status.status, 1);
  assert.match(status.stderr, /cloud-missing\.sqlite/);
  assert.equal(existsSync(join(dir, 'cloud-missing.sqlite')), false);
});

test('reply-input limit counts Unicode code points after trimming', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-reply-length-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'web.sqlite');
  const db = openWebInbox(dbPath);
  db.prepare(`INSERT INTO web_events(id, chat, message_id, received_at, delivery)
    VALUES ('fixture-id', 'fixture@c.us', 'incoming', ?, 'accepted')`).run(new Date().toISOString());
  db.close();
  const run = input => spawnSync(process.execPath, [cli, 'web-approve', 'fixture-id'], { input, cwd: dir, encoding: 'utf8',
    env: { ...process.env, WHATSAPP_WEB_SCOPE: 'all', WHATSAPP_WEB_DB: dbPath, WHATSAPP_WEB_APPROVAL_HASH: '' } });
  assert.match(run(' 😀'.trim().repeat(4000)).stderr, /Owner approval token was not accepted/);
  assert.match(run('😀'.repeat(4001)).stderr, /Reply exceeds 4000 characters/);
});
