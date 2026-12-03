// reply EVENT_ID [--quote MSG_ID] [--idempotency-key K]: text on stdin to the event's chat.
import { BridgeError } from '../errors.js';
import { parse, readMessageText, submitSend } from './shared.js';

export async function run({ args, stdin, db, now, sleep }) {
  const { values, positionals } = parse(args, {
    quote: { type: 'string' }, 'idempotency-key': { type: 'string' },
  }, { min: 1, max: 1, name: 'reply' });
  const text = await readMessageText(stdin);
  const event = db.prepare('SELECT id, chat FROM events WHERE id = ?').get(positionals[0]);
  if (!event) throw new BridgeError('event_not_found', `No event ${positionals[0]}.`);
  const output = await submitSend({ db, now, sleep }, {
    chat: event.chat, text, quote: values.quote ?? null, eventId: event.id, key: values['idempotency-key'] ?? null,
  });
  return { output };
}
