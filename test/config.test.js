import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { loadConfig, requireWebhook } from '../src/config.js';

const files = contents => ({
  readFile: path => {
    if (!(path in contents)) throw new Error('ENOENT');
    return contents[path];
  },
  cwd: resolve('/work'),
});

test('--env-file works anywhere and as --env-file=FILE', () => {
  const opts = files({ [resolve('/work/a.env')]: 'WHATSAPP_WEB_PORT=1111\n' });
  const a = loadConfig(['watch', '--env-file', 'a.env'], {}, opts);
  assert.equal(a.port, 1111);
  assert.deepEqual(a.args, ['watch']);
  const b = loadConfig(['--env-file=a.env', 'status'], {}, opts);
  assert.equal(b.port, 1111);
  assert.deepEqual(b.args, ['status']);
});

test('file values override env', () => {
  const opts = files({ [resolve('/work/a.env')]: 'WHATSAPP_WEB_PORT=1111\n' });
  assert.equal(loadConfig(['--env-file', 'a.env'], { WHATSAPP_WEB_PORT: '2222' }, opts).port, 1111);
  assert.equal(loadConfig([], { WHATSAPP_WEB_PORT: '2222' }, opts).port, 2222);
  assert.equal(loadConfig([], {}, opts).port, 9222);
});

test('GROKBOT aliases work and warn', () => {
  const c = loadConfig([], { GROKBOT_WEBHOOK_URL: 'https://x/y', GROKBOT_WEBHOOK_KEY: 'k' }, files({}));
  assert.equal(c.webhookUrl, 'https://x/y');
  assert.equal(c.webhookKey, 'k');
  assert.equal(c.warnings.length, 2);
});

test('relative DB resolves against env file dir, else cwd', () => {
  const opts = files({ [resolve('/etc/app/a.env')]: 'WHATSAPP_WEB_DB=data/w.sqlite\n' });
  assert.equal(loadConfig(['--env-file', '/etc/app/a.env'], {}, opts).dbPath, resolve('/etc/app/data/w.sqlite'));
  assert.equal(loadConfig([], { WHATSAPP_WEB_DB: 'w.sqlite' }, opts).dbPath, resolve('/work/w.sqlite'));
  assert.equal(loadConfig([], {}, opts).dbPath, resolve('/work', '.whatsapp-for-agents/web.sqlite'));
});

test('CHROME_CMD parsing and warning', () => {
  const ok = loadConfig([], { WHATSAPP_WEB_CHROME_CMD: '["/bin/chrome","--x"]' }, files({}));
  assert.deepEqual(ok.chromeCmd, ['/bin/chrome', '--x']);
  assert.equal(ok.warnings.length, 1);
  const safe = loadConfig([], {
    WHATSAPP_WEB_CHROME_CMD: '["/bin/chrome","--remote-debugging-address=127.0.0.1"]' }, files({}));
  assert.equal(safe.warnings.length, 0);
  assert.throws(() => loadConfig([], { WHATSAPP_WEB_CHROME_CMD: '{"a":1}' }, files({})),
    { code: 'config_invalid' });
  assert.throws(() => loadConfig([], { WHATSAPP_WEB_CHROME_CMD: 'nope' }, files({})),
    { code: 'config_invalid' });
});

test('requireWebhook rejects http and credentials', () => {
  const base = { webhookKey: 'k' };
  requireWebhook({ ...base, webhookUrl: 'https://example.com/hook' });
  assert.throws(() => requireWebhook({ ...base, webhookUrl: 'http://example.com' }), { code: 'config_missing' });
  assert.throws(() => requireWebhook({ ...base, webhookUrl: 'https://u:p@host' }), { code: 'config_missing' });
  assert.throws(() => requireWebhook({ webhookUrl: 'https://example.com' }), { code: 'config_missing' });
});
