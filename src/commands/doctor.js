// doctor [--probe]: setup diagnostics. Ids are masked; the webhook key is never printed.
import { requireWebhook } from '../config.js';
import { getMeta } from '../store/db.js';
import { defaultEngineFactory } from './engine-factory.js';
import { parse, watcherAlive } from './shared.js';

const ID_KEYS = new Set(['id', 'phone', 'lid', 'pn', 'jid']);
const mask = value => `***${String(value).replace(/\D/g, '').slice(-4)}`;
const jidLike = value => typeof value === 'string' && /@(?:c\.us|lid|g\.us|s\.whatsapp\.net)$/.test(value);

export function maskIds(value, key = '') {
  if (Array.isArray(value)) return value.map(v => maskIds(v, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskIds(v, k)]));
  }
  if ((typeof value === 'string' || typeof value === 'number') && (ID_KEYS.has(key) || jidLike(value))) {
    return mask(value);
  }
  return value;
}

export async function run({ config, args, engineFactory = defaultEngineFactory, db = null, now = () => Date.now() }) {
  const { values } = parse(args, { probe: { type: 'boolean' } }, { name: 'doctor' });
  const problems = [];
  let webhookHttps = false;
  try { requireWebhook(config); webhookHttps = true; } catch (error) { problems.push(error.message); }
  const output = {
    ok: true,
    config: {
      webhook_url: Boolean(config.webhookUrl), webhook_key: Boolean(config.webhookKey), webhook_https: webhookHttps,
      port: config.port, chrome_cmd: Boolean(config.chromeCmd), db: config.dbPath,
      env_file: config.envFile ?? null, warnings: config.warnings ?? [],
    },
    chrome: 'unknown', tab: 'unknown', engine: null,
  };
  const engine = engineFactory(config, () => {});
  try {
    let health = await engine.health();
    output.chrome = health.chrome;
    output.tab = health.tab;
    if (health.chrome !== 'ok') problems.push('Chrome is not reachable on the debugging port.');
    else if (health.tab !== 'ok') problems.push(`WhatsApp Web tab: ${health.tab}.`);
    else if (db && watcherAlive(db, now())) {
      // A second session would install a second listener next to the watcher's: read its snapshot.
      let snap = null;
      try { snap = JSON.parse(getMeta(db, 'health')); } catch { /* none yet */ }
      output.watcher = { alive: true };
      if (snap) health = { ...snap, source: 'watcher_snapshot' };
    } else {
      // No watcher: attach (installs the read-only listener binding; never types or sends).
      const attached = await engine.attach();
      if (attached.ok) health = await engine.health();
      else problems.push(`Could not attach to WhatsApp Web: ${attached.fault}.`);
    }
    output.engine = maskIds(health);
    if (values.probe) output.probe = maskIds(await engine.probe());
  } catch (error) {
    problems.push(`Engine check failed: ${error?.message || error}`);
  } finally {
    try { engine.close(); } catch { /* ignore */ }
  }
  output.ok = problems.length === 0;
  if (problems.length) output.problems = problems;
  return { output, exitCode: output.ok ? 0 : 1 };
}
