// history CHAT_ID [--limit N] [--before MSG_ID]: the last N messages of a chat (default 20, max 100).
import { HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT } from '../constants.js';
import { BridgeError } from '../errors.js';
import { messageKey } from '../ids.js';
import { canonicalChat, history } from '../store/messages.js';
import { fetchHistory, intOption, parse, targetChat } from './shared.js';

export async function run({ args, db, now, sleep }) {
  const { values, positionals } = parse(args, {
    limit: { type: 'string' }, before: { type: 'string' },
  }, { min: 1, max: 1, name: 'history' });
  const chat = canonicalChat(db, targetChat(positionals[0]));
  const limit = intOption(values.limit, { name: '--limit', min: 1, max: HISTORY_MAX_LIMIT, fallback: HISTORY_DEFAULT_LIMIT });
  let beforeTs = Infinity;
  if (values.before !== undefined) {
    const row = db.prepare('SELECT ts FROM messages WHERE key = ?').get(messageKey(chat, values.before));
    if (!row || !Number.isFinite(row.ts)) {
      throw new BridgeError('message_not_found', `Message ${values.before} is not stored for ${chat}.`);
    }
    beforeTs = row.ts;
  }
  let messages = history(db, chat, { limit, beforeTs });
  if (messages.length < limit &&
      await fetchHistory({ db, now, sleep }, { chat, limit, before: values.before ?? null })) {
    messages = history(db, chat, { limit, beforeTs });
  }
  return { output: { chat, messages } };
}
