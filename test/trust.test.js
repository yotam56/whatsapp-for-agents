// Trust checks (spec 3a): the bridge has exactly two kinds of connection (loopback CDP and the
// webhook POST), the engine boundary holds, and there are no npm dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const srcDir = join(root, 'src');

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith('.js') ? [path] : [];
  });
}

const files = walk(srcDir).map(path => ({
  rel: relative(root, path).split(sep).join('/'),
  text: readFileSync(path, 'utf8'),
}));

const NETWORK = /\bfetch\(|\bWebSocket\b|node:http\b|node:https\b|node:net\b|node:dgram\b|node:http2\b|node:tls\b/;
const isNetworkModule = rel => rel === 'src/delivery/webhook.js' || rel.startsWith('src/engine/whatsapp-web/');

test('only the webhook and the engine reference network APIs', () => {
  assert.ok(files.length > 20, 'the scan must find the source files');
  const offenders = files.filter(f => !isNetworkModule(f.rel) && NETWORK.test(f.text)).map(f => f.rel);
  assert.deepEqual(offenders, []);
});

test('only the commands that build the engine import the WhatsApp Web engine', () => {
  const allowed = new Set(['src/commands/watch.js', 'src/commands/doctor.js', 'src/commands/shared.js']);
  const offenders = files
    .filter(f => !f.rel.startsWith('src/engine/') && !allowed.has(f.rel))
    .filter(f => /from\s+['"][^'"]*engine\/whatsapp-web\//.test(f.text) || /import\(\s*['"][^'"]*engine\/whatsapp-web\//.test(f.text))
    .map(f => f.rel);
  // shared.js holds the default engine factory that watch and doctor use.
  assert.deepEqual(offenders, []);
});

test('the package has no npm dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(pkg[key], undefined, `${key} must not exist`);
  }
});
