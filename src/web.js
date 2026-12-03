import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { targets, withPage, sendReply } from './web-browser.js';
import { notificationFrom } from './grokbot.js';

export function openWebInbox(path) {
  if (path !== ':memory:') {
    path = resolve(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 1000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS seen (
      message_id TEXT PRIMARY KEY, chat TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_events (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL,
      message_id TEXT NOT NULL, received_at TEXT NOT NULL,
      delivery TEXT NOT NULL DEFAULT 'pending', attempted_at INTEGER,
      reply TEXT NOT NULL DEFAULT 'ready', reply_started_at INTEGER
    );
  `);
  return db;
}

export function recordSnapshot(db, snapshot, now = new Date()) {
  const seen = db.prepare('SELECT 1 FROM seen WHERE message_id = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO seen VALUES (?, ?)');
  const enqueue = db.prepare('INSERT INTO web_events (id, chat, message_id, received_at) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    const initialized = db.prepare('SELECT 1 FROM seen WHERE chat = ? LIMIT 1').get(snapshot.chat);
    // The last known bubble bounds the live edge. Scrolling back or loading a
    // disjoint history window must never turn old messages into new events.
    const anchor = snapshot.messages.findLastIndex(message => seen.get(message.id));
    if (!initialized || anchor >= 0) {
      for (const [index, message] of snapshot.messages.entries()) {
        if (!insert.run(message.id, snapshot.chat).changes || !initialized ||
          index <= anchor || message.outgoing) continue;
        const id = createHash('sha256').update(message.id).digest('hex');
        enqueue.run(id, snapshot.chat, message.id, now.toISOString());
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function claimDelivery(db) {
  db.prepare("UPDATE web_events SET delivery = 'held' WHERE delivery = 'sending' AND attempted_at <= ?")
    .run(Date.now() - 30_000);
  return db.prepare(`
    UPDATE web_events SET delivery = 'sending', attempted_at = ?
    WHERE seq = (SELECT seq FROM web_events WHERE delivery = 'pending' ORDER BY seq LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM web_events WHERE delivery = 'sending')
    RETURNING id, received_at AS receivedAt, attempted_at AS attemptedAt
  `).get(Date.now());
}

export async function runWeb(command, id, env, sender, readText) {
  const port = Number(env.WHATSAPP_WEB_PORT ?? '9222');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set WHATSAPP_WEB_PORT to the Chrome debugging port.');
  const allowed = new Set((env.WHATSAPP_WEB_CHATS ?? '').split(',').map(chat => chat.trim()).filter(Boolean));
  if (!['web-list', 'web-status'].includes(command) && allowed.size === 0) {
    throw new Error('Use web-list, then set WHATSAPP_WEB_CHATS to the approved chat IDs.');
  }
  const path = env.WHATSAPP_WEB_DB ?? '.whatsapp-for-agents/web.sqlite';
  if (command === 'web-list') {
    const available = await targets(port);
    await Promise.all(available.map(target => withPage(target, async (page) => {
      const snapshot = await page.snapshot();
      if (snapshot) console.log(snapshot.chat);
    })));
    return;
  }

  const db = openWebInbox(path);
  try {
    db.prepare("UPDATE web_events SET reply = 'unknown' WHERE reply IN ('preparing', 'sending') AND reply_started_at <= ?")
      .run(Date.now() - 30_000);
    if (command === 'web-watch') {
      const send = sender();
      let delivering;
      let fault = false;
      let stopping = false;
      const stop = () => { stopping = true; };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      async function drain() {
        while (!stopping) {
          const event = claimDelivery(db);
          if (!event) return;
          let state = 'accepted';
          try { await send(notificationFrom(event)); } catch { state = 'held'; }
          db.prepare("UPDATE web_events SET delivery = ? WHERE id = ? AND attempted_at = ? AND delivery = 'sending'")
            .run(state, event.id, event.attemptedAt);
          if (state === 'held') console.error(`Webhook delivery held for ${event.id}.`);
        }
      }
      try {
        console.log('Watching approved WhatsApp Web chats.');
        while (!stopping) {
          const wake = () => {
            delivering ??= drain().catch(() => console.error('Could not update webhook delivery.'))
              .finally(() => { delivering = undefined; });
          };
          wake();
          try {
            const pages = await targets(port);
            const scans = await Promise.allSettled(pages.map(target => withPage(target, async (page) => {
              const snapshot = await page.snapshot();
              if (!snapshot || !allowed.has(snapshot.chat)) return false;
              recordSnapshot(db, snapshot);
              wake();
              return true;
            })));
            if (!scans.some(scan => scan.status === 'fulfilled' && scan.value)) throw new Error();
            if (fault) console.log('WhatsApp Web watch recovered.');
            fault = false;
          } catch {
            if (!fault) console.error('No readable approved chat. Check Chrome, WhatsApp login and the open chat.');
            fault = true;
          }
          await delay(750);
        }
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        await delivering;
      }
      return;
    }
    if (command === 'web-status') {
      console.log(JSON.stringify(db.prepare('SELECT id, received_at, delivery, reply FROM web_events ORDER BY seq DESC LIMIT 20').all(), null, 2));
      return;
    }
    const event = db.prepare('SELECT * FROM web_events WHERE id = ?').get(id);
    if (!event || !allowed.has(event.chat)) throw new Error('Unknown or unapproved event.');
    if (command === 'web-resolve') {
      const result = db.prepare("UPDATE web_events SET reply = 'reviewed' WHERE id = ? AND reply = 'unknown'").run(id);
      if (!result.changes) throw new Error('No uncertain reply for this event.');
      console.log('Reviewed reply cleared without resending.');
      return;
    }
    const text = command === 'web-reply' ? await readText() : undefined;
    for (const target of await targets(port)) {
      const handled = await withPage(target, async (page) => {
        const snapshot = await page.snapshot();
        const message = snapshot?.chat === event.chat &&
          snapshot.messages.find(item => item.id === event.message_id && !item.outgoing);
        if (!message) return false;
        if (command === 'web-read') {
          console.log(JSON.stringify({ id, text: message.text }));
          return true;
        }
        const lock = db.prepare(`UPDATE web_events SET reply = 'preparing', reply_started_at = ? WHERE id = ? AND reply = 'ready'
          AND NOT EXISTS (SELECT 1 FROM web_events WHERE chat = ? AND reply IN ('preparing', 'sending', 'unknown'))`);
        if (!lock.run(Date.now(), id, event.chat).changes) throw new Error('A reply already exists or this chat has a held reply.');
        const update = db.prepare('UPDATE web_events SET reply = ? WHERE id = ?');
        let started = false;
        let state;
        try {
          state = await sendReply(page, message, text, () => {
            update.run('sending', id);
            started = true;
          });
        } catch (error) {
          update.run(started ? 'unknown' : 'ready', id);
          if (started) throw new Error('Reply outcome unknown. Review WhatsApp Web before any further reply.');
          throw error;
        }
        update.run(state === 'blocked' ? 'ready' : state, id);
        if (state !== 'sent') throw new Error(state === 'blocked'
          ? 'Send blocked. Check the composer and chat in WhatsApp Web.'
          : 'Reply outcome unknown. Review WhatsApp Web before any further reply.');
        console.log('Reply verified in WhatsApp Web.');
        return true;
      });
      if (handled) return;
    }
    throw new Error('The original incoming message is no longer visible in an approved tab.');
  } finally {
    db.close();
  }
}
