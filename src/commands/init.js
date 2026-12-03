// init [FILE]: write a private env template. Never overwrites.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from './shared.js';

const TEMPLATE = `# Where the watcher posts wake events (HTTPS) and the bearer key it sends.
WHATSAPP_WEB_WEBHOOK_URL=
WHATSAPP_WEB_WEBHOOK_KEY=

# Optional. Chrome's remote debugging port (default 9222).
# WHATSAPP_WEB_PORT=9222
# Optional. A JSON array that launches Chrome when it is not running.
# WHATSAPP_WEB_CHROME_CMD=["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome","--remote-debugging-address=127.0.0.1","--remote-debugging-port=9222","--user-data-dir=/path/to/profile","https://web.whatsapp.com"]
# Optional. Database path; relative paths resolve against this file's folder.
# WHATSAPP_WEB_DB=.whatsapp-for-agents/web.sqlite
`;

export async function run({ args, cwd = process.cwd() }) {
  const { positionals } = parse(args, {}, { min: 0, max: 1, name: 'init' });
  const path = resolve(cwd, positionals[0] ?? '.env.web');
  try {
    writeFileSync(path, TEMPLATE, { flag: 'wx', mode: 0o600 });
    return { output: { created: true, path } };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { output: { created: false, path } };
  }
}
