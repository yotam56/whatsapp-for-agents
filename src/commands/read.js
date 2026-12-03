// read EVENT_ID [--context N]: the event plus the N messages before it (default 20, max 100).
import { HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT } from '../constants.js';
import { BridgeError } from '../errors.js';
import { buildEvent } from '../store/events.js';
import { history } from '../store/messages.js';
import { fetchHistory, intOption, parse } from './shared.js';

export async function run({ args, db, now, sleep }) {
  const { values, positionals } = parse(args, { context: { type: 'string' } }, { min: 1, max: 1, name: 'read' });
  const n = intOption(values.context, { name: '--context', min: 0, max: HISTORY_MAX_LIMIT, fallback: HISTORY_DEFAULT_LIMIT });
  const row = db.prepare('SELECT * FROM events WHERE id = ?').get(positionals[0]);
  if (!row) throw new BridgeError('event_not_found', `No event ${positionals[0]}.`);
  const messageId = row.message_key.split('\x1f')[1];

  const load = () => {
    const stored = db.prepare('SELECT ts, json FROM messages WHERE key = ?').get(row.message_key);
    const context = n > 0 && Number.isFinite(stored?.ts) ? history(db, row.chat, { limit: n, beforeTs: stored.ts }) : [];
    return { event: buildEvent(db, row), context, hasContent: Boolean(stored?.json) };
  };
  let result = load();
  if (!result.hasContent) {
    // A migrated 0.2 event may have no stored content: ask the watcher to read the store.
    if (await fetchHistory({ db, now, sleep }, { chat: row.chat, limit: Math.max(n + 1, 20) })) result = load();
  } else if (result.context.length < n) {
    if (await fetchHistory({ db, now, sleep }, { chat: row.chat, limit: n + 1, before: messageId })) result = load();
  }
  return { output: { event: result.event, context: result.context } };
}
