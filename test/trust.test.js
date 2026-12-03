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

const NET_MODULES = 'http|https|net|dgram|http2|tls|dns|dns/promises';
const NETWORK = new RegExp([
  `from\\s+['"](?:node:)?(?:${NET_MODULES})['"]`,
  `import\\(\\s*['"](?:node:)?(?:${NET_MODULES})['"]`,
  `require\\(\\s*['"](?:node:)?(?:${NET_MODULES})['"]`,
  `\\bfetch\\s*\\(`, `globalThis\\s*\\.\\s*fetch`, `\\bWebSocket\\b`, `\\bXMLHttpRequest\\b`, `\\bEventSource\\b`,
].join('|'));
// The bare identifier `fetch` is allowed only where an injected fetch is passed through to postWebhook.
const FETCH_PLUMBING = new Set(['src/delivery/dispatcher.js', 'src/watcher/health.js', 'src/watcher/watcher.js']);
const BARE_FETCH = /\bfetch\b/;
const CHILD_PROCESS = /(?:from|import\(|require\()\s*['"](?:node:)?child_process['"]/;
const isNetworkModule = rel => rel === 'src/delivery/webhook.js' || rel.startsWith('src/engine/whatsapp-web/');

test('the network matcher catches bare and aliased uses', () => {
  for (const sample of [
    "import http from 'http';", "import { request } from \"node:https\";", "const n = require('net');",
    "await import('dgram')", "import tls from 'tls'", "import dns from 'dns'", "import h2 from 'http2'",
    'globalThis.fetch(url)', 'const f = fetch (url)', 'new XMLHttpRequest()', 'new EventSource(u)', 'new WebSocket(u)',
  ]) assert.match(sample, NETWORK, sample);
  for (const sample of ["import { join } from 'node:path';", 'const prefetched = 1;']) {
    assert.doesNotMatch(sample, NETWORK, sample);
  }
  assert.match('const x = fetch;', BARE_FETCH);
});

test('child_process is used only inside the engine', () => {
  assert.match("import { spawn } from 'node:child_process';", CHILD_PROCESS);
  const offenders = files.filter(f => !f.rel.startsWith('src/engine/') && CHILD_PROCESS.test(f.text)).map(f => f.rel);
  assert.deepEqual(offenders, []);
});

test('only the webhook and the engine reference network APIs', () => {
  assert.ok(files.length > 20, 'the scan must find the source files');
  const offenders = files.filter(f => !isNetworkModule(f.rel) && NETWORK.test(f.text)).map(f => f.rel);
  assert.deepEqual(offenders, []);
  const bare = files.filter(f => !isNetworkModule(f.rel) && !FETCH_PLUMBING.has(f.rel) && BARE_FETCH.test(f.text)).map(f => f.rel);
  assert.deepEqual(bare, []);
});

test('only the commands that build the engine import the WhatsApp Web engine', () => {
  // engine-factory.js holds the default engine factory; only watch and doctor import it.
  const allowed = new Set(['src/commands/watch.js', 'src/commands/doctor.js', 'src/commands/engine-factory.js']);
  const imports = pattern => files
    .filter(f => new RegExp(`from\\s+['"][^'"]*${pattern}`).test(f.text) || new RegExp(`import\\(\\s*['"][^'"]*${pattern}`).test(f.text))
    .map(f => f.rel);
  const offenders = imports('engine/whatsapp-web/').filter(rel => !rel.startsWith('src/engine/') && !allowed.has(rel));
  assert.deepEqual(offenders, []);
  assert.deepEqual(imports('engine-factory\\.js').sort(), ['src/commands/doctor.js', 'src/commands/watch.js']);
});

test('the package has no npm dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(pkg[key], undefined, `${key} must not exist`);
  }
});
