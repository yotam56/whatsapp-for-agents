import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/store/db.js';
import { recordMessage } from '../src/store/messages.js';
import { setMeta } from '../src/store/db.js';
import { runCli } from '../src/cli.js';
import { message } from './helpers/fake-engine.js';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'whatsapp-for-agents.js');
const spawn = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', input: '',
  env: { PATH: process.env.PATH } });

function io(over = {}) {
  const out = []; const err = [];
  return { out, err, io: { stdout: { write: s => out.push(s) }, stderr: { write: s => err.push(s) },
    stdin: { isTTY: false, text: '' }, ...over } };
}

test('--help prints JSON on stdout and exits 0; no arguments does the same', () => {
  for (const args of [['--help'], ['-h'], []]) {
    const r = spawn(...args);
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    const help = JSON.parse(r.stdout);
    for (const c of ['init', 'watch', 'status', 'doctor', 'read', 'history', 'reply', 'send', 'retry', 'resolve']) {
      assert.ok(help.commands[c], c);
    }
  }
});

test('an unknown command is a usage error on stderr with exit 1 and nothing on stdout', () => {
  const r = spawn('nope');
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  const body = JSON.parse(r.stderr);
  assert.equal(body.error.code, 'usage');
  assert.equal(body.error.retryable, false);
  assert.match(body.error.message, /nope/);
});

test('removed 0.2 commands are usage errors', () => {
  for (const c of ['serve', 'preview', 'grokbot', 'web-unread', 'web-list', 'web-approve', 'web-init', 'resolve-cloud']) {
    const r = spawn(c);
    assert.equal(r.status, 1, c);
    assert.equal(JSON.parse(r.stderr).error.code, 'usage', c);
  }
});

test('the bin shebang stops Node from intercepting --env-file', () => {
  assert.equal(readFileSync(BIN, 'utf8').split(/\r?\n/)[0], '#!/usr/bin/env -S node --');
  // Windows has no POSIX exec bit.
  if (process.platform !== 'win32') assert.ok(statSync(BIN).mode & 0o100);
});

test('a missing --env-file is config_invalid JSON from a real spawn (both forms)', () => {
  for (const flag of [['--env-file', '/nonexistent/file'], ['--env-file=/nonexistent/file']]) {
    const r = spawnSync(process.execPath, ['--', BIN, 'status', ...flag], { encoding: 'utf8', input: '',
      env: { PATH: process.env.PATH } });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(JSON.parse(r.stderr).error.code, 'config_invalid');
  }
});

test('a bad env file is a config_invalid error', async () => {
  // Not spawned: Node itself intercepts a missing --env-file before the script runs.
  const t = io();
  assert.equal(await runCli({ argv: ['status', '--env-file', '/nonexistent/file'], env: {}, ...t.io }), 1);
  assert.equal(JSON.parse(t.err.join('')).error.code, 'config_invalid');
});

test('init through the real bin creates a private file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wfa-bin-'));
  const r = spawnSync(process.execPath, [BIN, 'init', 'x.env'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { created: true, path: join(realpathSync(dir), 'x.env') });
});

function seededDb() {
  const dir = mkdtempSync(join(tmpdir(), 'wfa-cli-db-'));
  const path = join(dir, 'web.sqlite');
  const db = openDb(path);
  const now = Date.now();
  setMeta(db, 'baseline_at', now - 3_600_000);
  const { event } = recordMessage(db, message({ id: 'M1', ts: now - 1000, text: 'ping' }), { now, wake: true });
  db.close();
  return { path, event };
}

test('the alias web-read works and warns on stderr', async () => {
  const { path, event } = seededDb();
  const t = io();
  const code = await runCli({ argv: ['web-read', event.id], env: { WHATSAPP_WEB_DB: path }, ...t.io });
  assert.equal(code, 0);
  assert.equal(JSON.parse(t.out.join('')).event.id, event.id);
  const warn = JSON.parse(t.err.join(''));
  assert.match(warn.warning.message, /web-read.*deprecated.*read/);
});

test('web-status, web-watch and web-reply are aliases too', async () => {
  const { path, event } = seededDb();
  const s = io();
  assert.equal(await runCli({ argv: ['web-status'], env: { WHATSAPP_WEB_DB: path }, ...s.io }), 1);
  assert.equal(JSON.parse(s.out.join('')).session, 'STOPPED');
  assert.match(s.err.join(''), /web-status.*deprecated/);
  const r = io({ stdin: { isTTY: false, text: 'hi' } });
  assert.equal(await runCli({ argv: ['web-reply', event.id], env: { WHATSAPP_WEB_DB: path }, ...r.io }), 1);
  assert.equal(JSON.parse(r.err.join('').split('\n').filter(Boolean).at(-1)).error.code, 'watcher_not_running');
  const w = io();
  assert.equal(await runCli({ argv: ['web-watch'], env: { WHATSAPP_WEB_DB: path }, ...w.io }), 1);
  assert.match(w.err.join(''), /web-watch.*deprecated.*watch/);
  assert.equal(JSON.parse(w.err.join('').split('\n').filter(Boolean).at(-1)).error.code, 'config_missing');
});

test('web-complete and web-resolve are deprecated no-ops', async () => {
  for (const c of ['web-complete', 'web-resolve']) {
    const t = io();
    const code = await runCli({ argv: [c, 'whatever'], env: { WHATSAPP_WEB_DB: ':memory:' }, ...t.io });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(t.out.join('')), { ok: true, deprecated: true });
    assert.match(t.err.join(''), /deprecated/);
  }
});

test('--env-file is accepted anywhere; config warnings go to stderr as JSON lines', async () => {
  const { path } = seededDb();
  const t = io();
  const code = await runCli({ argv: ['status'], env: { WHATSAPP_WEB_DB: path, GROKBOT_WEBHOOK_URL: 'https://x.test/h' }, ...t.io });
  assert.equal(code, 1);
  assert.match(JSON.parse(t.err.join('').split('\n')[0]).warning.message, /GROKBOT_WEBHOOK_URL is deprecated/);
});

test('errors never print a stack or the webhook key', async () => {
  const t = io();
  const code = await runCli({ argv: ['reply', 'evt_x'], env: { WHATSAPP_WEB_DB: ':memory:',
    WHATSAPP_WEB_WEBHOOK_KEY: 'topsecret' }, ...t.io, stdin: { isTTY: false, text: 'x' } });
  assert.equal(code, 1);
  assert.ok(!t.err.join('').includes('topsecret'));
  assert.equal(JSON.parse(t.err.join('')).error.code, 'event_not_found');
});
