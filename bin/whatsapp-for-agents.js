#!/usr/bin/env node
import { loadEnvFile, stdin, stdout } from 'node:process';
import { grokBotSender, notificationFrom } from '../src/grokbot.js';

const help = `Usage: whatsapp-for-agents [--env-file FILE] COMMAND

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
  if (args[0] === '--env-file') {
    if (!args[1]) throw new Error('Provide the environment file path after --env-file.');
    loadEnvFile(args[1]);
    args = args.slice(2);
  }
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]))) {
    stdout.write(help);
    return;
  }
  const [command, id, action] = args;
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
