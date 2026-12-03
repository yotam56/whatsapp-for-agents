// send CHAT_ID [--quote MSG_ID] [--idempotency-key K]: text on stdin to an exact chat id.
import { parse, readMessageText, submitSend, targetChat } from './shared.js';

export async function run({ args, stdin, db, now, sleep }) {
  const { values, positionals } = parse(args, {
    quote: { type: 'string' }, 'idempotency-key': { type: 'string' },
  }, { min: 1, max: 1, name: 'send' });
  const chat = targetChat(positionals[0]);
  const text = await readMessageText(stdin);
  const output = await submitSend({ db, now, sleep }, {
    chat, text, quote: values.quote ?? null, key: values['idempotency-key'] ?? null,
  });
  return { output };
}
