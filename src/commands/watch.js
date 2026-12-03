// watch: run the watcher until SIGINT (exit 130) or SIGTERM (exit 143).
import { requireWebhook } from '../config.js';
import { runWatcher, stderrLog } from '../watcher/watcher.js';
import { defaultEngineFactory } from './engine-factory.js';
import { parse } from './shared.js';

export async function run({ config, args, db, engineFactory = defaultEngineFactory, signalSource = process, log = stderrLog, watcherOptions = {} }) {
  parse(args, {}, { name: 'watch' });
  requireWebhook(config);
  const engine = engineFactory(config, log);
  const abort = new AbortController();
  const handlers = {};
  for (const name of ['SIGINT', 'SIGTERM']) {
    handlers[name] = () => {
      log({ level: 'info', event: 'signal', signal: name, message: `Received ${name}; draining and stopping.` });
      if (!abort.signal.aborted) abort.abort(name);
    };
    signalSource.once(name, handlers[name]);
  }
  try {
    const exitCode = await runWatcher({ config, engine, db, signal: abort.signal, log, ...watcherOptions });
    return { output: { stopped: true, exit_code: exitCode }, exitCode };
  } finally {
    for (const name of Object.keys(handlers)) signalSource.removeListener(name, handlers[name]);
  }
}
