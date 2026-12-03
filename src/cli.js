// The CLI core: parse global flags, dispatch to src/commands/*, print JSON. bin/ is a thin shell
// around runCli so tests can drive it in-process with injected stdin, clock and engine. Without an
// injected engineFactory, watch and doctor use their default (src/commands/engine-factory.js).
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { BridgeError, toErrorJson } from './errors.js';
import { openDb } from './store/db.js';
import { defaultSleep } from './commands/shared.js';

const COMMANDS = {
  init: { load: () => import('./commands/init.js'), db: false, about: 'Write a private (0600) env template.' },
  watch: { load: () => import('./commands/watch.js'), db: true, about: 'Run the watcher.' },
  status: { load: () => import('./commands/status.js'), db: true, about: 'Health and recent events; exit 1 if unhealthy.' },
  doctor: { load: () => import('./commands/doctor.js'), db: 'optional', about: 'Setup diagnostics; --probe checks the store internals.' },
  read: { load: () => import('./commands/read.js'), db: true, about: 'read EVENT_ID [--context N]: the event plus earlier messages.' },
  history: { load: () => import('./commands/history.js'), db: true, about: 'history CHAT_ID [--limit N] [--before MSG_ID].' },
  reply: { load: () => import('./commands/reply.js'), db: true, about: 'reply EVENT_ID [--quote MSG_ID] [--idempotency-key K]; text on stdin.' },
  send: { load: () => import('./commands/send.js'), db: true, about: 'send CHAT_ID [--quote MSG_ID] [--idempotency-key K]; text on stdin.' },
  retry: { load: () => import('./commands/retry.js'), db: true, about: 'retry EVENT_ID | --parked: re-queue parked deliveries.' },
  resolve: { load: () => import('./commands/resolve.js'), db: true, about: 'resolve ID: clear a coverage_gap or send_unknown fault.' },
};
const ALIASES = { 'web-watch': 'watch', 'web-status': 'status', 'web-read': 'read', 'web-reply': 'reply' };
const NO_OPS = new Set(['web-complete', 'web-resolve']);

const help = () => ({
  usage: 'whatsapp-for-agents [--env-file FILE] COMMAND [ARGS]',
  commands: Object.fromEntries(Object.entries(COMMANDS).map(([name, c]) => [name, c.about])),
  notes: 'All output is JSON. Errors are JSON on stderr with exit code 1. Text for reply and send comes on stdin.',
});

export async function runCli({
  argv, env = {}, cwd = process.cwd(), stdin = null, stdout = process.stdout, stderr = process.stderr,
  engineFactory, now = () => Date.now(), sleep = defaultSleep, signalSource, log, watcherOptions,
} = {}) {
  const out = value => stdout.write(`${JSON.stringify(value)}\n`);
  const err = value => stderr.write(`${JSON.stringify(value)}\n`);
  const warn = (code, message) => err({ warning: { code, message } });
  let db = null;
  try {
    const config = loadConfig(argv, env, { cwd });
    for (const message of config.warnings) warn('config_deprecated', message);
    const [name, ...args] = config.args;

    if (name === undefined || name === '--help' || name === '-h' || name === 'help') {
      out(help());
      return 0;
    }
    if (NO_OPS.has(name)) {
      warn('deprecated_command', `${name} is deprecated and does nothing in 0.3; there is no active-event lease to release.`);
      out({ ok: true, deprecated: true });
      return 0;
    }
    const target = ALIASES[name] ?? name;
    const command = Object.hasOwn(COMMANDS, target) ? COMMANDS[target] : null;
    if (!command) {
      throw new BridgeError('usage', `Unknown command "${name}". Run with --help for the list of commands.`);
    }
    if (target !== name) warn('deprecated_command', `${name} is deprecated; use ${target}.`);

    // doctor looks at an existing database but never creates one.
    if (command.db === true || (command.db === 'optional' && (config.dbPath === ':memory:' || existsSync(config.dbPath)))) {
      db = openDb(config.dbPath, { now: now() });
    }
    const result = await (await command.load()).run({
      config, args, stdin, db, now, sleep, engineFactory, cwd, signalSource, log, watcherOptions,
    });
    out(result.output);
    return result.exitCode ?? 0;
  } catch (error) {
    err(toErrorJson(error));
    return error instanceof BridgeError ? error.exitCode : 1;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
