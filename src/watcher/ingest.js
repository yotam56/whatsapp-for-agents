// One message from the engine (live, catch-up, reconcile or history) into the store.
import { chatType } from '../ids.js';
import { setMeta } from '../store/db.js';
import { clearFault } from '../store/faults.js';
import { canonicalChat, recordMessage, rememberAlias } from '../store/messages.js';
import { correlateEcho } from '../store/requests.js';

// Chat ids a send record for this chat may carry: the canonical (phone) id, the id as seen,
// and any LID linked to the phone id.
function sendChats(db, raw, chat) {
  const ids = new Set([chat, raw]);
  for (const row of db.prepare('SELECT lid FROM aliases WHERE pn = ?').all(chat)) ids.add(row.lid);
  return [...ids];
}

// ctx = { db, dispatcher, clock, log }. Returns recordMessage's { stored, event }.
export function ingestMessage(ctx, msg, { catchUp = false } = {}) {
  const { db, dispatcher, clock } = ctx;
  const now = clock.now();
  const from = msg.from ?? {};

  // A direct message from a contact that carries both its LID and phone links the two chats.
  if (!msg.from_me && chatType(msg.chat?.id) === 'direct'
      && typeof from.lid === 'string' && from.lid.endsWith('@lid') && /^\d+$/.test(from.phone ?? '')) {
    rememberAlias(db, from.lid, `${from.phone}@c.us`, 'message');
  }

  const chat = canonicalChat(db, msg.chat.id);
  if (msg.from_me && msg.type === 'text' && typeof msg.text?.body === 'string') {
    const ts = Date.parse(msg.timestamp);
    if (Number.isFinite(ts)) {
      for (const candidate of sendChats(db, msg.chat.id, chat)) {
        const requestId = correlateEcho(db, { chat: candidate, text: msg.text.body, messageId: msg.id, ts });
        if (requestId) {
          clearFault(db, 'send_unknown', requestId, now);
          ctx.log?.({ level: 'info', event: 'send_correlated', request_id: requestId, message_id: msg.id });
          break;
        }
      }
    }
  }

  const result = recordMessage(db, msg, { now, wake: true, catchUp });
  if (result.event) dispatcher.kick();
  if (result.stored) setMeta(db, 'last_message_at', now);
  return result;
}
