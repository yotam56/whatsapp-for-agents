#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { loadEnvFile, stdin, stdout } from 'node:process';
import { grokBotSender, notificationFrom } from '../src/grokbot.js';

const help = `Usage: whatsapp-for-agents [--env-file FILE] COMMAND

  web-init [FILE]      Create a private browser config.
  web-list [--raw]     List chat IDs in open tabs. Group IDs are masked by default.
  web-doctor           Report browser compatibility without opening chats or sending.
  web-unread           List unread chats with masked, verified IDs.
  web-watch            Watch approved open chats and wake Grok Bot.
  web-read ID          Read the exact incoming message for an event.
  web-send CHAT_ID     Send new text to a verified approved chat from standard input.
                       Options are --request-id ID and --approval-file FILE.
  web-reply ID         Reply with UTF-8 text from standard input.
  web-approve ID       Record one owner-approved reply using an approval token on stdin.
  web-status           Inspect watcher health and browser events.
  web-retry ID         Requeue a held browser webhook.
  web-complete ID      Complete an active event without replying.
  web-resolve ID       Release a reviewed event without resending.
  preview              Print a notification read from standard input.
  grokbot              Send a notification from standard input to a Grok Bot routine.
  serve                Receive signed WhatsApp Cloud API events and wake Grok Bot.
  status               Show delivery counts and held events.
  resolve ID ACTION    Retry or dismiss a held delivery. ACTION is retry or dismiss.
`;

async function readNotification() {
  const chunks = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error('Notification exceeds 16 KiB.');
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Provide one JSON notification on standard input.');
  }
  return notificationFrom(input);
}

async function run(args) {
  let envDirectory;
  if (args[0] === '--env-file') {
    if (!args[1]) throw new Error('Provide the environment file path after --env-file.');
    loadEnvFile(args[1]);
    envDirectory = dirname(resolve(args[1]));
    args = args.slice(2);
  }
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]))) {
    stdout.write(help);
    return;
  }
  const [command, id, action] = args;
  if (command === 'web-init' && args.length <= 2) {
    const path = id ?? '.env.web';
    try {
      writeFileSync(path, `GROKBOT_WEBHOOK_URL=
GROKBOT_WEBHOOK_KEY=
WHATSAPP_WEB_SCOPE=listed
WHATSAPP_WEB_CHATS=
# WHATSAPP_WEB_OWNERS=
# WHATSAPP_WEB_REPLY_POLICY=owners
# WHATSAPP_WEB_REPLY_ALLOW=
# WHATSAPP_WEB_IGNORE=
# WHATSAPP_WEB_NO_REPLY=
# WHATSAPP_WEB_APPROVAL_HASH=
# Required for proactive group sends authorized with --approval-file.
# WHATSAPP_WEB_CHROME_CMD=["google-chrome","--remote-debugging-address=127.0.0.1","--remote-debugging-port=9222","https://web.whatsapp.com/"]
`, { flag: 'wx', mode: 0o600 });
      console.log(`Created private configuration at ${path}.`);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      console.log(`Using existing configuration at ${path}.`);
    }
    return;
  }
  const webCommands = ['web-list', 'web-doctor', 'web-unread', 'web-watch', 'web-read', 'web-reply', 'web-send', 'web-status', 'web-resolve', 'web-complete', 'web-approve', 'web-retry'];
  if (webCommands.includes(command)) {
    const raw = command === 'web-list' && id === '--raw';
    const approved = command === 'web-reply' && args[2] === '--approved-by-owner';
    const needsId = ['web-read', 'web-reply', 'web-resolve', 'web-complete', 'web-approve', 'web-retry'].includes(command);
    let requestId;
    let approvalFile;
    if (command === 'web-send' && id) {
      for (let index = 2; index < args.length; index += 2) {
        const [opt, value] = args.slice(index, index + 2);
        if (!value || value.startsWith('--')) throw new Error('Missing web-send option value.');
        if (opt === '--request-id' && requestId === undefined) requestId = value;
        else if (opt === '--approval-file' && approvalFile === undefined) approvalFile = value;
        else throw new Error('Invalid web-send option.');
      }
    } else if (args.length !== (approved ? 3 : needsId || raw ? 2 : 1) || command === 'web-send') throw new Error('Invalid browser command arguments.');
    const { runWeb } = await import('../src/web.js');
    const env = { ...process.env };
    if (envDirectory) env.WHATSAPP_WEB_DB = resolve(envDirectory, env.WHATSAPP_WEB_DB ?? '.whatsapp-for-agents/web.sqlite');
    process.exitCode = await runWeb(command, id, env, configuredSender, async () => {
      if (stdin.isTTY) throw new Error('Pipe a reply to standard input.');
      let reply = '';
      stdin.setEncoding('utf8');
      for await (const chunk of stdin) {
        reply += chunk;
        if (reply.length > 4000) throw new Error('Reply exceeds 4000 characters.');
      }
      reply = reply.replace(/\r\n/g, '\n').trim();
      if (!reply) throw new Error('Reply text is empty.');
      return reply;
    }, approved, { raw, requestId, readApproval: approvalFile ? () => readFileSync(approvalFile, 'utf8').trim() : undefined });
    return;
  }
  if (command === 'serve' && args.length === 1) {
    const { startBridge, whatsAppConfig } = await import('../src/service.js');
    const port = Number(process.env.WHATSAPP_BRIDGE_PORT ?? '8787');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set WHATSAPP_BRIDGE_PORT to a valid port.');
    const bridge = await startBridge(whatsAppConfig(process.env), configuredSender(), {
      dbPath: process.env.WHATSAPP_BRIDGE_DB,
      host: process.env.WHATSAPP_BRIDGE_HOST ?? '127.0.0.1',
      port,
    });
    console.log(`Listening on ${bridge.address.address}:${bridge.address.port}/webhook`);
    async function stop() {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      await bridge.close();
    }
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }
  if (command === 'status' && args.length === 1) {
    await withInbox((inbox) => console.log(JSON.stringify(inbox.status(), null, 2)));
    return;
  }
  if (command === 'resolve' && args.length === 3 && ['retry', 'dismiss'].includes(action)) {
    await withInbox((inbox) => {
      if (!inbox.resolve(id, action)) throw new Error('Could not find a held notification with that ID.');
    });
    return;
  }
  if (args.length !== 1 || !['preview', 'grokbot'].includes(command)) {
    throw new Error('Invalid command or arguments. See --help for usage.');
  }
  if (stdin.isTTY) throw new Error('Pipe a JSON notification to standard input.');
  const notification = await readNotification();
  if (command === 'preview') {
    stdout.write(`${JSON.stringify(notification)}\n`);
    return;
  }
  await configuredSender()(notification);
  stdout.write('Grok Bot accepted the notification.\n');
}

function configuredSender() {
  return grokBotSender({
    url: process.env.GROKBOT_WEBHOOK_URL,
    key: process.env.GROKBOT_WEBHOOK_KEY,
  });
}

async function withInbox(run) {
  const { openInbox } = await import('../src/inbox.js');
  const inbox = openInbox(process.env.WHATSAPP_BRIDGE_DB);
  try {
    return run(inbox);
  } finally {
    inbox.close();
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
