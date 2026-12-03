import fs from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { BridgeError } from './errors.js';

const DEFAULT_DB = '.whatsapp-for-agents/web.sqlite';
const BIND_FLAG = '--remote-debugging-address=127.0.0.1';

function splitArgs(argv, cwd) {
  const args = [];
  let envFile = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--env-file') {
      const next = argv[++i];
      if (!next) throw new BridgeError('config_invalid', '--env-file needs a file name.');
      envFile = resolve(cwd, next);
    } else if (arg.startsWith('--env-file=')) {
      const value = arg.slice('--env-file='.length);
      if (!value) throw new BridgeError('config_invalid', '--env-file needs a file name.');
      envFile = resolve(cwd, value);
    } else args.push(arg);
  }
  return { args, envFile };
}

export function loadConfig(argv, env, { readFile = fs.readFileSync, cwd = process.cwd() } = {}) {
  const { args, envFile } = splitArgs(argv, cwd);
  const merged = { ...env };
  if (envFile) {
    let parsed;
    try { parsed = parseEnv(readFile(envFile, 'utf8')); }
    catch (error) {
      throw new BridgeError('config_invalid', `Cannot read env file ${envFile}: ${error.message}`);
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (key.startsWith('WHATSAPP_WEB_') || key.startsWith('GROKBOT_')) merged[key] = value;
    }
  }

  const warnings = [];
  const pick = (name, alias) => {
    if (merged[name]) return merged[name];
    if (alias && merged[alias]) {
      warnings.push(`${alias} is deprecated; use ${name}.`);
      return merged[alias];
    }
    return undefined;
  };
  const webhookUrl = pick('WHATSAPP_WEB_WEBHOOK_URL', 'GROKBOT_WEBHOOK_URL');
  const webhookKey = pick('WHATSAPP_WEB_WEBHOOK_KEY', 'GROKBOT_WEBHOOK_KEY');

  let port = 9222;
  if (merged.WHATSAPP_WEB_PORT) {
    port = Number(merged.WHATSAPP_WEB_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BridgeError('config_invalid', 'WHATSAPP_WEB_PORT must be a port number.');
    }
  }

  let chromeCmd = null;
  if (merged.WHATSAPP_WEB_CHROME_CMD) {
    try { chromeCmd = JSON.parse(merged.WHATSAPP_WEB_CHROME_CMD); } catch { chromeCmd = undefined; }
    if (!Array.isArray(chromeCmd) || !chromeCmd.length || chromeCmd.some(x => typeof x !== 'string')) {
      throw new BridgeError('config_invalid',
        'WHATSAPP_WEB_CHROME_CMD must be a JSON array of strings.');
    }
    if (!chromeCmd.includes(BIND_FLAG)) {
      warnings.push(`WHATSAPP_WEB_CHROME_CMD lacks ${BIND_FLAG}; Chrome might expose its debug port beyond localhost.`);
    }
  }

  const dbRaw = merged.WHATSAPP_WEB_DB || DEFAULT_DB;
  const base = envFile ? dirname(envFile) : cwd;
  const dbPath = dbRaw === ':memory:' || isAbsolute(dbRaw) ? dbRaw : resolve(base, dbRaw);

  return { args, envFile, webhookUrl, webhookKey, port, chromeCmd, dbPath, warnings };
}

export function requireWebhook(config) {
  const missing = () => new BridgeError('config_missing',
    'Set WHATSAPP_WEB_WEBHOOK_URL (https) and WHATSAPP_WEB_WEBHOOK_KEY.');
  if (!config.webhookUrl || !config.webhookKey) throw missing();
  let url;
  try { url = new URL(config.webhookUrl); } catch { throw missing(); }
  if (url.protocol !== 'https:' || url.username || url.password) throw missing();
}
