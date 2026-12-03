import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { ChatVerificationError, targets, withPage, sendReply, sendVerifiedMessage } from './web-browser.js';
import { notificationFrom } from './grokbot.js';
import { acknowledgeRow, chatAccess, chatCandidates, installScope, mayProactiveSend, mayReply, openVerifiedChat,
  recordFault, rememberVerifiedRow, setRuntime, validApproval, verifiedGroupSource, verifiedHint, webConfig, withBrowserLock } from './web-scope.js';

function messageKey(chat, id) {
  if (id.startsWith(`${chat}\x1f`)) return id;
  const prefix = /^(?:true|false)_[^_]+_(.+)$/.exec(id);
  const bare = prefix ? prefix[1].replace(/_[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid)$/i, '') : id;
  return `${chat}\x1f${bare}`;
}

const mask = id => id.replace(/^[^@]+/, name => `***${name.slice(Math.max(1, name.length - 4))}`);
const maskedAlias = ({ lid, pn, source }) => ({ lid: mask(lid), pn: mask(pn), source });

function linkedLids(db, chat) {
  return chat?.endsWith('@c.us')
    ? db.prepare('SELECT lid FROM web_contact_aliases WHERE pn = ?').all(chat).map(item => item.lid) : [];
}

function rememberContactAlias(db, snapshot) {
  const alias = snapshot.contactAlias;
  if (!alias) {
    // A previously mapped LID still needs fresh proof before its messages can use that PN.
    return !snapshot.chat?.endsWith('@lid') ||
      !db.prepare('SELECT 1 FROM web_contact_aliases WHERE lid = ?').get(snapshot.chat);
  }
  const { lid, pn, source } = alias;
  if (snapshot.chat !== pn) return false;
  const lookup = db.prepare('SELECT pn FROM web_contact_aliases WHERE lid = ?');
  const known = lookup.get(lid);
  if (known) return known.pn === pn;
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = lookup.get(lid);
    if (!existing) {
      db.prepare('INSERT INTO web_contact_aliases VALUES (?, ?, ?)').run(lid, pn, source);
      const insert = db.prepare('INSERT OR IGNORE INTO seen VALUES (?, ?)');
      for (const row of db.prepare('SELECT message_id FROM seen WHERE chat = ?').all(lid)) {
        const id = row.message_id.startsWith(`${lid}\x1f`) ? row.message_id.slice(lid.length + 1) : row.message_id;
        insert.run(messageKey(pn, id), pn);
      }
      db.prepare('DELETE FROM seen WHERE chat = ?').run(lid);
      db.prepare('UPDATE web_events SET chat = ? WHERE chat = ?').run(pn, lid);
      db.prepare('UPDATE web_verified_rows SET chat = ? WHERE chat = ?').run(pn, lid);
    }
    db.exec('COMMIT');
    return !existing || existing.pn === pn;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openWebInbox(path) {
  if (path !== ':memory:') {
    path = resolve(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS seen (
        message_id TEXT PRIMARY KEY, chat TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS web_events (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL,
        message_id TEXT NOT NULL, received_at TEXT NOT NULL,
        delivery TEXT NOT NULL DEFAULT 'pending', attempted_at INTEGER,
        reply TEXT NOT NULL DEFAULT 'ready', reply_started_at INTEGER,
        webhook_accepted_at INTEGER, reply_verified_at INTEGER, reply_block_reason TEXT
      );
    `);
    const columns = new Set(db.prepare('PRAGMA table_info(web_events)').all().map(column => column.name));
    if (!columns.has('webhook_accepted_at')) db.exec('ALTER TABLE web_events ADD COLUMN webhook_accepted_at INTEGER');
    if (!columns.has('reply_verified_at')) db.exec('ALTER TABLE web_events ADD COLUMN reply_verified_at INTEGER');
    if (!columns.has('reply_block_reason')) db.exec('ALTER TABLE web_events ADD COLUMN reply_block_reason TEXT');
    installScope(db);
    if (!db.prepare("SELECT 1 FROM web_runtime WHERE key = 'canonical_message_ids'").get()) {
      const insert = db.prepare('INSERT OR IGNORE INTO seen VALUES (?, ?)');
      for (const item of db.prepare('SELECT message_id, chat FROM seen').all()) {
        insert.run(messageKey(item.chat, item.message_id), item.chat);
      }
      setRuntime(db, 'canonical_message_ids', 'true');
    }
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function webStatus(db) {
  const aliases = db.prepare('SELECT lid, pn, source FROM web_contact_aliases WHERE pn = ?');
  return db.prepare(`
    SELECT id, chat, received_at, delivery, reply, webhook_accepted_at, reply_verified_at, reply_block_reason
    FROM web_events ORDER BY seq DESC LIMIT 20
  `).all().map(({ chat, webhook_accepted_at, reply_verified_at, reply_block_reason, ...event }) => {
    const detected = Date.parse(event.received_at);
    const mappings = aliases.all(chat).map(maskedAlias);
    return {
      ...event,
      ...(reply_block_reason ? { reply_block_reason } : {}),
      ...(mappings.length ? { contactAliases: mappings } : {}),
      detected_to_webhook_ms: webhook_accepted_at === null ? null : webhook_accepted_at - detected,
      detected_to_reply_ms: reply_verified_at === null ? null : reply_verified_at - detected,
    };
  });
}

function socketStatus(db) {
  const saved = db.prepare("SELECT value FROM web_runtime WHERE key = 'socketHealth'").get();
  return saved ? JSON.parse(saved.value) : { socketState: 'UNKNOWN', socketStalled: false,
    socketReconnect: null, lastResumeAt: null, resumeCount: 0 };
}

export function recordSocketHealth(db, observations) {
  const states = observations.filter(Boolean);
  const worst = states.find(item => item.stalled) ??
    states.find(item => !['CONNECTED', 'UNKNOWN'].includes(item.socketState)) ??
    states.find(item => item.socketState === 'CONNECTED');
  const previous = socketStatus(db);
  const attempts = states.flatMap(item => item.attemptAt ? [item.attemptAt] : []).sort();
  const status = {
    socketState: worst?.socketState ?? 'UNKNOWN',
    socketStalled: !!worst?.stalled,
    socketReconnect: worst?.reconnect ?? null,
    lastResumeAt: attempts.at(-1) ?? previous.lastResumeAt,
    resumeCount: previous.resumeCount + attempts.length,
  };
  if (JSON.stringify(status) !== JSON.stringify(previous)) setRuntime(db, 'socketHealth', JSON.stringify(status));
}

export function recordSnapshot(db, snapshot, now = new Date(), options = {}) {
  if (snapshot.contactAlias && !rememberContactAlias(db, snapshot)) return false;
  if (options.candidate && snapshot.messages.length === 0) return false;
  const seen = db.prepare('SELECT 1 FROM seen WHERE message_id = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO seen VALUES (?, ?)');
  const enqueue = db.prepare('INSERT INTO web_events (id, chat, message_id, received_at) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  let complete = true;
  try {
    if (!snapshot.contactAlias && !rememberContactAlias(db, snapshot)) {
      db.exec('ROLLBACK');
      return false;
    }
    const storageId = (message) => messageKey(snapshot.chat, message.id);
    const initialized = db.prepare('SELECT 1 FROM seen WHERE chat = ? LIMIT 1').get(snapshot.chat);
    // The last known bubble bounds the live edge. Scrolling back or loading a
    // disjoint history window must never turn old messages into new events.
    const anchor = snapshot.messages.findLastIndex(message => seen.get(storageId(message)));
    const unread = options.unread ?? 0;
    const fallback = options.candidate && anchor < 0
      ? snapshot.messages.filter(message => !message.outgoing).slice(-Math.max(unread, 1)) : [];
    const confirmedOutgoing = unread === 0 && snapshot.messages.at(-1)?.outgoing;
    const canCatchUp = options.candidate && (!initialized || unread > 0) && !confirmedOutgoing;
    let captured = false;
    if (options.candidate && initialized && anchor < 0 && !canCatchUp && !confirmedOutgoing) complete = false;
    if (!initialized || anchor >= 0 || canCatchUp) {
      for (const [index, message] of snapshot.messages.entries()) {
        const newMessage = anchor >= 0 ? index > anchor : canCatchUp && fallback.includes(message);
        if (options.batch && newMessage && !message.outgoing && !message.text?.trim() && !message.mediaType) {
          complete = false;
          break;
        }
        const key = storageId(message);
        if (!insert.run(key, snapshot.chat).changes || !newMessage || message.outgoing ||
          (!message.text?.trim() && !(options.batch && message.mediaType))) continue;
        captured = true;
        if (options.batch) {
          enqueueBatch(db, snapshot.chat, message, now, key, snapshot.identitySource);
          continue;
        }
        const id = createHash('sha256').update(key).digest('hex');
        enqueue.run(id, snapshot.chat, message.id, now.toISOString());
        db.prepare('INSERT INTO web_context (event_id, messages, batch_until, identity_source) VALUES (?, ?, 0, ?)')
          .run(id, JSON.stringify([message]), snapshot.identitySource ?? null);
      }
    }
    db.exec('COMMIT');
    return complete && (!options.batch || !options.candidate || captured || unread === 0);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function enqueueBatch(db, chat, message, now, key, source) {
  const batch = db.prepare(`
    SELECT web_context.event_id, web_context.messages, web_events.received_at
    FROM web_context JOIN web_events ON web_events.id = web_context.event_id
    WHERE web_events.chat = ? AND web_events.delivery = 'pending' AND web_context.batch_until >= ?
    ORDER BY web_events.seq DESC LIMIT 1
  `).get(chat, now.getTime());
  if (batch) {
    const until = Math.min(Date.parse(batch.received_at) + 4000, now.getTime() + 2000);
    db.prepare(`UPDATE web_context SET messages = ?, batch_until = ?,
      identity_source = CASE WHEN identity_source = ? THEN identity_source ELSE NULL END WHERE event_id = ?`)
      .run(JSON.stringify([...JSON.parse(batch.messages), message]), until, source ?? null, batch.event_id);
    return;
  }
  const id = createHash('sha256').update(key).digest('hex');
  db.prepare('INSERT INTO web_events (id, chat, message_id, received_at) VALUES (?, ?, ?, ?)')
    .run(id, chat, message.id, now.toISOString());
  db.prepare('INSERT INTO web_context (event_id, messages, batch_until, identity_source) VALUES (?, ?, ?, ?)')
    .run(id, JSON.stringify([message]), now.getTime() + 2000, source ?? null);
}

export function claimDelivery(db) {
  db.prepare("UPDATE web_events SET delivery = 'held' WHERE delivery = 'sending' AND attempted_at <= ?")
    .run(Date.now() - 30_000);
  return db.prepare(`
    UPDATE web_events SET delivery = 'sending', attempted_at = ?
    WHERE seq = (
      SELECT pending.seq FROM web_events AS pending
      WHERE pending.delivery = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM web_context WHERE event_id = pending.id AND batch_until > ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM web_events AS active WHERE active.chat = pending.chat
            AND (active.delivery = 'sending' OR (active.delivery IN ('accepted', 'held')
              AND (active.reply IN ('ready', 'preparing', 'sending', 'unknown')
                OR (active.reply = 'held' AND active.reply_block_reason IS NULL))))
        )
      ORDER BY pending.seq LIMIT 1
    ) AND (SELECT count(*) FROM web_events WHERE delivery = 'sending') < 4
    RETURNING id, chat, received_at AS receivedAt, attempted_at AS attemptedAt
  `).get(Date.now(), Date.now());
}

export async function runWeb(command, id, env, sender, readText, ownerApproved = false, { raw = false, requestId, readApproval } = {}) {
  const port = Number(env.WHATSAPP_WEB_PORT ?? '9222');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set WHATSAPP_WEB_PORT to the Chrome debugging port.');
  const config = webConfig(env);
  if (config.scope === 'listed' && !['web-list', 'web-status', 'web-doctor', 'web-unread'].includes(command) && config.allowed.size === 0) {
    throw new Error('Use web-list, then set WHATSAPP_WEB_CHATS to the approved chat IDs.');
  }
  const path = env.WHATSAPP_WEB_DB ?? '.whatsapp-for-agents/web.sqlite';
  if (command === 'web-doctor' || command === 'web-unread') {
    let pages;
    try {
      pages = await targets(port);
    } catch {
      console.log(JSON.stringify({ chrome: 'unavailable', tabs: [] }, null, 2));
      return;
    }
    const tabs = await Promise.all(pages.map(async (target) => {
      try {
        return await withPage(target, async (page) => {
          const list = await page.chatList();
          const login = { loggedIn: list?.fault === 'logged_out' ? false : list?.rows ? true : null,
            fault: list?.fault ?? null };
          if (command === 'web-unread') {
            if (!login.loggedIn) return { ...login, unreadSource: null, chats: [] };
            const store = await page.unreadChats();
            const rows = list.rows.filter(row => row.unread > 0);
            const chats = new Map(rows.filter(row => row.chat).map(row => [row.chat, row.unread]));
            for (const { id, count } of store?.unread ?? []) chats.set(id, count);
            return { ...login, unreadSource: store?.unreadSource ?? null,
              storeLoaderPaths: store?.loaderPaths ?? {}, moduleRegistryPresent: !!store?.moduleRegistryPresent,
              visibleUnreadRows: rows.length, visibleUnreadRowsWithoutIds: rows.filter(row => !row.chat).length,
              storeUnreadWithoutIds: store?.unresolvedUnread ?? 0,
              chats: [...chats].map(([id, count]) => ({ chatId: mask(id), unreadCount: count > 0 ? count : null })) };
          }
          const snapshot = await page.snapshot({ fresh: true, readOnly: true });
          const identities = list?.rows?.flatMap(row => row.chat ? [row.chat] : []) ?? [];
          return { ...login, rows: list?.rowCount ?? 0, rowsWithIds: identities.length,
            rowIdSamples: identities.slice(0, 5).map(mask),
            verifiedIdSamples: snapshot?.chat ? [mask(snapshot.chat)] : [],
            contactAlias: snapshot?.contactAlias ? maskedAlias(snapshot.contactAlias) : null,
            replyControls: snapshot?.replyControls ?? { composerFound: false, composerEmpty: null,
              sendButtonSource: null, sendButtonEnabled: false, voiceMessageVisible: false },
            bubbleIdFormat: snapshot?.idFormat ?? 'none', renderedBubbles: snapshot?.renderedBubbles ?? 0,
            renderedMessageIds: snapshot?.renderedMessageIds ?? 0,
            usableMessageIds: snapshot?.messages?.length ?? 0, messageSource: snapshot?.messageSource ?? null,
            currentChatVerified: !!snapshot?.chat, identitySource: snapshot?.identitySource ?? null,
            lastVerifiedSource: snapshot?.lastVerifiedSource ?? null, identityEvidence: snapshot?.identityEvidence ?? {},
            storeAvailable: !!snapshot?.storeAvailable, storeLoaderPaths: snapshot?.storeLoaderPaths ?? {},
            storeActiveSource: snapshot?.storeActiveSource ?? null, moduleRegistryPresent: !!snapshot?.moduleRegistryPresent,
            navigationHint: !!snapshot?.navigationHint,
            contactPaneVisible: !!snapshot?.contactOpen };
        });
      } catch {
        return { fault: 'tab_unavailable' };
      }
    }));
    console.log(JSON.stringify({ chrome: 'available', tabs }, null, 2));
    return;
  }
  if (command === 'web-list') {
    const available = await targets(port);
    await Promise.all(available.map(target => withPage(target, async (page) => {
      const snapshot = await page.snapshot();
      if (snapshot?.chat) console.log(!raw && snapshot.chat.endsWith('@g.us') ? mask(snapshot.chat) : snapshot.chat);
    })));
    return;
  }

  const db = openWebInbox(path);
  const allowed = (chat) => {
    if (!chat) return false;
    const identities = [chat, ...linkedLids(db, chat)];
    return !identities.some(id => config.ignore.has(id)) &&
      (config.scope === 'all' || identities.some(id => config.allowed.has(id)));
  };
  try {
    db.prepare("UPDATE web_events SET reply = 'unknown' WHERE reply IN ('preparing', 'sending') AND reply_started_at <= ?")
      .run(Date.now() - 30_000);
    db.prepare("UPDATE web_sends SET state = 'unknown' WHERE state = 'sending' AND started_at <= ?").run(Date.now() - 30_000);
    db.prepare("UPDATE web_sends SET state = 'held' WHERE state = 'preparing' AND started_at <= ?").run(Date.now() - 30_000);
    if (command === 'web-send') {
      const chat = id.replace(/@s\.whatsapp\.net$/i, '@c.us');
      if (!/^(?:[1-9]\d{5,14}@c\.us|[0-9-]+@g\.us)$/.test(chat)) throw new Error('Use an exact phone or group chat ID.');
      const token = chat.endsWith('@g.us') && readApproval ? await readApproval() : null;
      await proactiveSend(db, { chat, token, requestId, config, allowed, port, readText });
      console.log('New message verified in WhatsApp Web.');
      return;
    }
    if (command === 'web-resolve') {
      const send = db.prepare("SELECT chat FROM web_sends WHERE id = ? AND state IN ('unknown', 'held')").get(id);
      if (send && allowed(send.chat)) {
        db.prepare("UPDATE web_sends SET state = 'reviewed' WHERE id = ? AND state IN ('unknown', 'held')").run(id);
        console.log('Reviewed send cleared without resending.');
        return;
      }
    }
    if (command === 'web-watch') {
      const send = sender();
      const delivering = new Set();
      let stopping = false;
      const stop = () => { stopping = true; };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      async function deliver(event) {
        let state = 'accepted';
        const chat = db.prepare('SELECT chat FROM web_events WHERE id = ?').get(event.id)?.chat;
        if (allowed(chat)) {
          try { await send(notificationFrom(event)); } catch { state = 'held'; }
        } else {
          state = 'held';
        }
        db.prepare(`
          UPDATE web_events SET delivery = ?, webhook_accepted_at = ?
          WHERE id = ? AND attempted_at = ? AND delivery = 'sending'
        `).run(state, state === 'accepted' ? Date.now() : null, event.id, event.attemptedAt);
        if (state === 'held') console.error(`Webhook delivery held for ${event.id}.`);
      }
      function wake() {
        while (!stopping && delivering.size < 4) {
          const event = claimDelivery(db);
          if (!event) return;
          const active = deliver(event).catch(() => console.error('Could not update webhook delivery.'))
            .finally(() => { delivering.delete(active); });
          delivering.add(active);
        }
      }
      let previousFault;
      function faultEvent(code) {
        if (code !== previousFault) console.error(`WhatsApp Web fault: ${code}.`);
        previousFault = code;
        setRuntime(db, 'fault', code);
        if (config.scope !== 'all') return;
        const event = recordFault(db, code);
        if (event) void send(event).catch(() => console.error('Could not deliver WhatsApp fault event.'));
      }
      function clearFault() {
        if (previousFault) console.log('WhatsApp Web watch recovered.');
        previousFault = undefined;
        setRuntime(db, 'fault', '');
      }
      let lastProgress = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - lastProgress > 90_000) {
          console.error('WhatsApp Web watchdog detected a stalled scan.');
          process.exit(1);
        }
      }, 5000).unref();
      try {
        console.log('Watching approved WhatsApp Web chats.');
        while (!stopping) {
          lastProgress = Date.now();
          setRuntime(db, 'heartbeat', new Date(lastProgress).toISOString());
          const observations = [];
          let pageCount;
          const watchPage = (target, work) => withPage(target, async (page) => {
            observations.push(await page.socketHealth().catch(() => null));
            return work(page);
          }, { activate: true }).catch(error => {
            observations.push(null);
            throw error;
          });
          try {
            wake();
            const pages = await targets(port);
            pageCount = pages.length;
            if (config.scope === 'all') {
              if (pages.length !== 1) {
                faultEvent(pages.length ? 'multiple_whatsapp_tabs' : 'no_whatsapp_tab');
              } else {
                const completed = await withBrowserLock(db, () => watchPage(pages[0], async (page) => {
                  const result = await scanAll(db, page, allowed);
                  if (result) faultEvent(result);
                  else clearFault();
                }));
                if (completed) wake();
              }
            } else {
              let scans;
              const completed = await withBrowserLock(db, async () => {
                scans = await Promise.allSettled(pages.map(target => watchPage(target, async (page) => {
                const snapshot = await page.snapshot();
                if (!snapshot?.chat || !rememberContactAlias(db, snapshot) || !allowed(snapshot.chat)) return null;
                recordSnapshot(db, snapshot);
                wake();
                return snapshot.chat;
                })));
              });
              if (!completed) {
                await delay(750);
                continue;
              }
              const readable = new Set(scans.flatMap(scan => scan.status === 'fulfilled' && scan.value ? [scan.value] : []));
              const missing = [...config.allowed].some(chat => allowed(chat) && !readable.has(chat) &&
                ![...readable].some(id => linkedLids(db, id).includes(chat)));
              if (missing) faultEvent(readable.size ? 'some_chats_unavailable' : 'no_readable_approved_chat');
              else clearFault();
            }
          } catch {
            faultEvent('chrome_or_scan_unavailable');
          } finally {
            if (observations.length || !pageCount || (config.scope === 'all' && pageCount !== 1)) {
              recordSocketHealth(db, observations);
            }
          }
          await delay(750);
        }
      } finally {
        clearInterval(watchdog);
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        await Promise.all(delivering);
      }
      return;
    }
    if (command === 'web-status') {
      const events = webStatus(db);
      const socket = socketStatus(db);
      const sends = db.prepare(`SELECT id, chat, state, started_at FROM web_sends
        WHERE state IN ('unknown', 'held') OR rowid IN (SELECT rowid FROM web_sends ORDER BY rowid DESC LIMIT 20)
        ORDER BY started_at DESC`).all().map(item => ({ ...item, chat: mask(item.chat) }));
      if (config.scope === 'all') {
        const runtime = Object.fromEntries(db.prepare('SELECT key, value FROM web_runtime').all().map(({ key, value }) => [key, value]));
        delete runtime.socketHealth;
        const chats = db.prepare(`
          SELECT chat, id AS last_event, delivery, reply
          FROM web_events WHERE seq IN (SELECT MAX(seq) FROM web_events GROUP BY chat)
          ORDER BY seq DESC
        `).all();
        const pendingCandidates = db.prepare('SELECT count(*) AS total FROM web_candidates').get().total;
        const parkedCandidates = db.prepare('SELECT count(*) AS total FROM web_candidates WHERE attempts >= 6').get().total;
        const contactAliases = db.prepare('SELECT lid, pn, source FROM web_contact_aliases ORDER BY rowid DESC LIMIT 20')
          .all().map(maskedAlias);
        console.log(JSON.stringify({ scope: config.scope, ...socket, owners: [...config.owners].map(mask), replyPolicy: config.replyPolicy, runtime,
          pendingCandidates, parkedCandidates, chats: chats.map(item => ({ ...item, chat: mask(item.chat) })),
          contactAliases, events, sends }, null, 2));
      } else {
        console.log(JSON.stringify({ scope: config.scope, ...socket, events, sends }, null, 2));
      }
      return;
    }
    const event = db.prepare('SELECT * FROM web_events WHERE id = ?').get(id);
    const requiresBrowser = command === 'web-read' || command === 'web-reply';
    if (!event || (!requiresBrowser && !allowed(event.chat))) throw new Error('Unknown or unapproved event.');
    const context = db.prepare('SELECT messages, approved_at, identity_source FROM web_context WHERE event_id = ?').get(id);
    if (command === 'web-read' && context?.identity_source && allowed(event.chat)) {
      printReadContext(config, db, event, context);
      return;
    }
    if (command === 'web-approve') {
      if (!validApproval(config, await readText())) throw new Error('Owner approval token was not accepted.');
      const change = db.prepare(`
        UPDATE web_context SET approved_at = ?
        WHERE event_id = ? AND EXISTS (
          SELECT 1 FROM web_events WHERE id = ? AND reply = 'ready' AND delivery IN ('sending', 'accepted')
        )
      `).run(Date.now(), id, id);
      if (!change.changes) throw new Error('No active all-chats event is awaiting a reply.');
      console.log('One reply approved for this event.');
      return;
    }
    if (command === 'web-complete') {
      const result = db.prepare(`
        UPDATE web_events SET reply = 'skipped'
        WHERE id = ? AND reply = 'ready' AND delivery IN ('sending', 'accepted')
      `).run(id);
      if (!result.changes) throw new Error('No active event to complete without a reply.');
      console.log('Event completed without a reply.');
      return;
    }
    if (command === 'web-resolve') {
      const result = db.prepare(`
        UPDATE web_events SET reply = 'reviewed'
        WHERE id = ? AND (reply IN ('unknown', 'held') OR (reply = 'ready' AND delivery IN ('accepted', 'held')))
      `).run(id);
      if (!result.changes) throw new Error('No held or unfinished event to review.');
      console.log('Reviewed event cleared without resending.');
      return;
    }
    const text = command === 'web-reply' ? await readText() : undefined;
    const approved = ownerApproved && context?.approved_at > Date.now() - 10 * 60_000;
    const pages = await targets(port);
    if (config.scope === 'all' && pages.length !== 1) throw new Error('All-chats mode requires exactly one WhatsApp Web tab.');
    const messages = context ? JSON.parse(context.messages) : null;
    const messageIds = messages ? messages.map(message => message.id) : [event.message_id];
    const lookup = async () => {
      let mayHaveWritten = false;
      let policyDenied = false;
      for (const target of pages) {
        try {
          const handled = await withPage(target, async (page) => {
            const expectedChat = db.prepare('SELECT chat FROM web_events WHERE id = ?').get(id)?.chat;
            const prior = await page.snapshot({ fresh: true });
            const originalRows = config.scope === 'all' && !prior?.chat
              ? (await page.chatList())?.rows?.filter(row => row.active) : null;
            const restoreHint = originalRows?.length === 1 ? originalRows[0].id : null;
            try {
              const snapshot = config.scope === 'all' && prior?.chat !== expectedChat
                ? await openVerifiedChat(page, expectedChat, verifiedHint(db, expectedChat)) : prior;
              if (!snapshot?.chat || (snapshot.chat !== expectedChat && snapshot.contactAlias?.lid !== expectedChat) ||
                !rememberContactAlias(db, snapshot) || !allowed(snapshot.chat)) return false;
              const chat = snapshot.chat;
              const aliases = linkedLids(db, chat);
              if (command === 'web-reply' && !mayReply(config, chat, approved, aliases, snapshot.identitySource)) {
                policyDenied = true;
                return false;
              }
              if (command === 'web-read' && messages) {
                printReadContext(config, db, { ...event, chat }, { ...context, identity_source: snapshot.identitySource,
                  groupName: snapshot.groupName });
                return true;
              }
              const keys = new Set(messageIds.map(messageId => messageKey(chat, messageId)));
              const message = snapshot.messages.findLast(item => !item.outgoing && keys.has(messageKey(chat, item.id)));
              if (!message) return false;
              if (command === 'web-read') {
                console.log(JSON.stringify({ id, chatId: chat, ...chatAccess(config, chat, snapshot.identitySource),
                  senderId: message.senderId ?? null, senderName: message.senderName ?? null,
                  replyAllowed: mayReply(config, chat, false, aliases, snapshot.identitySource), messageIds: [message.id], text: message.text,
                  ...(chat.endsWith('@g.us') ? { groupName: snapshot.groupName ?? message.groupName ?? null, messages: [message] } : {}) }));
                return true;
              }
              mayHaveWritten = true;
              await replyToMessage(db, page, { ...event, chat }, message, text, approved);
              return true;
            } finally {
              if (config.scope === 'all' && prior?.chat && prior.chat !== expectedChat && prior.contactAlias?.lid !== expectedChat) {
                try {
                  if (!await openVerifiedChat(page, prior.chat, verifiedHint(db, prior.chat))) throw new Error();
                } catch {
                  setRuntime(db, 'fault', 'original_chat_cannot_be_restored');
                  console.error('Could not restore the previously open chat.');
                }
              } else if (config.scope === 'all' && !prior?.chat) {
                const restored = restoreHint && await page.chatList(restoreHint).catch(() => false);
                setRuntime(db, 'viewRestore', restored ? 'restored_row' : 'starting_view_unavailable');
              }
            }
          });
          if (handled) return;
          if (policyDenied) break;
        } catch (error) {
          if (mayHaveWritten || config.scope === 'all') throw error;
        }
      }
      if (policyDenied) throw new Error('Reply denied by the configured chat policy.');
      db.prepare("UPDATE web_events SET reply = 'held' WHERE id = ? AND reply = 'ready' AND delivery IN ('sending', 'accepted')").run(id);
      throw new Error('The original incoming message is no longer visible in an approved tab.');
    };
    if (!await withBrowserLock(db, lookup, 2000)) throw new Error('The browser is busy with another chat. No reply was attempted.');
  } finally {
    db.close();
  }
}

function printReadContext(config, db, event, context) {
  const chat = event.chat;
  const aliases = linkedLids(db, chat);
  const messages = JSON.parse(context.messages).map(message => aliases.includes(message.chat)
    ? { ...message, chat, senderId: message.outgoing ? null : chat } : message);
  const latest = messages.at(-1);
  console.log(JSON.stringify({ id: event.id, chatId: chat, ...chatAccess(config, chat, context.identity_source),
    senderId: latest.senderId ?? null, senderName: latest.senderName ?? null,
    replyAllowed: mayReply(config, chat, false, aliases, context.identity_source),
    messageIds: messages.map(message => message.id), text: messages.map(message => message.text).filter(Boolean).join('\n'),
    ...(chat.endsWith('@g.us') ? { groupName: context.groupName ?? latest.groupName ?? null } : {}), messages }));
}

export async function proactiveSend(db, { chat, token, requestId, config, allowed, port, readText },
  { getTargets = targets, attach = withPage, send = sendVerifiedMessage } = {}) {
  if (!allowed(chat) || !mayProactiveSend(config, chat, token, linkedLids(db, chat))) {
    throw new Error('New message denied by the configured chat policy or missing owner approval.');
  }
  if (requestId !== undefined && !/^[A-Za-z0-9_.:-]{1,120}$/.test(requestId)) throw new Error('Use an opaque request ID.');
  const text = await readText();
  const hash = createHash('sha256').update(text).digest('hex');
  const id = 'send-' + createHash('sha256').update(requestId === undefined
    ? `draft:${chat}:${hash}` : `request:${requestId}`).digest('hex');
  const run = async () => {
    const existing = db.prepare('SELECT chat, text_hash, state FROM web_sends WHERE id = ?').get(id);
    if (existing) {
      if (existing.chat !== chat || existing.text_hash !== hash) throw new Error('That request ID is bound to a different send.');
      if (existing.state === 'sent') return;
      throw new Error(`Send ${id} is ${existing.state}. Review WhatsApp Web before attempting another send.`);
    }
    const claim = db.prepare(`INSERT INTO web_sends
      SELECT ?, ?, ?, 'preparing', ?
      WHERE NOT EXISTS (SELECT 1 FROM web_sends WHERE chat = ? AND state IN ('preparing', 'sending', 'unknown'))
        AND NOT EXISTS (SELECT 1 FROM web_events WHERE chat = ?
          AND (reply IN ('preparing', 'sending', 'unknown') OR (reply = 'held' AND reply_block_reason IS NULL)))`);
    const startedAt = Date.now();
    if (!claim.run(id, chat, hash, startedAt, chat, chat).changes) throw new Error('The chat has an unfinished send or reply.');
    const mark = db.prepare('UPDATE web_sends SET state = ? WHERE id = ? AND state = ?');
    let clicked = false;
    let state = 'held';
    try {
      const pages = await getTargets(port);
      if (config.scope === 'all' && pages.length !== 1) throw new Error('All-chats mode requires exactly one WhatsApp Web tab.');
      for (const target of pages) {
        const result = await attach(target, async page => {
          const prior = await page.snapshot({ fresh: true });
          const snapshot = config.scope === 'all' && prior?.chat !== chat
            ? await openVerifiedChat(page, chat, verifiedHint(db, chat)) : prior;
          try {
            if (snapshot?.chat !== chat || !verifiedGroupSource(snapshot.identitySource) ||
              !rememberContactAlias(db, snapshot) || !allowed(chat) ||
              !mayProactiveSend(config, chat, token, linkedLids(db, chat))) return null;
            return await send(page, chat, text, () => {
              if (!mark.run('sending', id, 'preparing').changes) throw new Error('The send claim expired.');
              clicked = true;
            }, { deadline: startedAt + 30_000 });
          } finally {
            if (config.scope === 'all' && prior?.chat && prior.chat !== chat) {
              await openVerifiedChat(page, prior.chat, verifiedHint(db, prior.chat)).catch(() => null);
            }
          }
        });
        if (result) {
          state = result === 'blocked' ? 'held' : result;
          break;
        }
      }
    } catch {
      state = clicked ? 'unknown' : 'held';
    }
    if (!mark.run(state, id, clicked ? 'sending' : 'preparing').changes || state !== 'sent') {
      throw new Error(`Send ${id} is ${state}. Review WhatsApp Web before attempting another send.`);
    }
  };
  if (!await withBrowserLock(db, run, 2000)) throw new Error('The browser is busy. No message was sent.');
}

async function replyToMessage(db, page, event, message, text, approved) {
  const startedAt = Date.now();
  const lock = db.prepare(`
    UPDATE web_events SET reply = 'preparing', reply_started_at = ?
    WHERE id = ? AND reply = 'ready' AND delivery IN ('sending', 'accepted')
      AND NOT EXISTS (SELECT 1 FROM web_sends WHERE chat = ? AND state IN ('preparing', 'sending', 'unknown'))
      AND NOT EXISTS (
        SELECT 1 FROM web_events WHERE chat = ? AND (reply IN ('preparing', 'sending', 'unknown')
          OR (reply = 'held' AND reply_block_reason IS NULL))
      )
  `);
  if (!lock.run(startedAt, event.id, event.chat, event.chat).changes) {
    throw new Error('This event is not ready or the chat has a held reply.');
  }
  const update = db.prepare(`
    UPDATE web_events SET reply = ?, reply_verified_at = ?, reply_block_reason = ?
    WHERE id = ? AND reply_started_at = ? AND reply = ?
  `);
  let started = false;
  let state;
  try {
    state = await sendReply(page, message, text, () => {
      if (!update.run('sending', null, null, event.id, startedAt, 'preparing').changes) {
        throw new Error('The reply claim expired. No send was attempted.');
      }
      started = true;
      if (approved) db.prepare('UPDATE web_context SET approved_at = NULL WHERE event_id = ?').run(event.id);
    }, startedAt + 30_000);
  } catch (error) {
    update.run(started ? 'unknown' : error instanceof ChatVerificationError ? 'held' : 'ready',
      null, null, event.id, startedAt, started ? 'sending' : 'preparing');
    if (started) throw new Error('Reply outcome unknown. Review WhatsApp Web before any further reply.');
    throw error;
  }
  if (!update.run(state === 'blocked' ? 'held' : state, state === 'sent' ? Date.now() : null,
    state === 'blocked' ? 'composer' : null, event.id, startedAt, started ? 'sending' : 'preparing').changes) {
    throw new Error('The reply claim expired during delivery. Check WhatsApp Web.');
  }
  if (state !== 'sent') throw new Error(state === 'blocked'
    ? 'Send blocked and held without sending. Check for a draft or unavailable Send button in WhatsApp Web.'
    : state === 'held' ? 'Chat identity changed. Reply held without sending.'
      : 'Reply outcome unknown. Review WhatsApp Web before any further reply.');
  console.log('Reply verified in WhatsApp Web.');
}

export async function scanAll(db, page, allowed) {
  const list = await page.chatList();
  if (!list || list.fault) return list?.fault ?? 'wrong_page';
  const current = await page.snapshot();
  const currentIdentityOk = current?.chat && rememberContactAlias(db, current);
  const rowChat = row => row.chat ?? (row.id.startsWith('hint:') ? null : row.id);
  const activeRows = list.rows.filter(row => row.active);
  const activeRow = activeRows.length === 1 ? activeRows[0] : null;
  const verifiedOriginal = currentIdentityOk && (list.rows.find(row => rowChat(row) === current.chat ||
    rowChat(row) === current.contactAlias?.lid) ??
    (activeRow && !rowChat(activeRow) ? activeRow : null));
  if (verifiedOriginal) rememberVerifiedRow(db, verifiedOriginal, current.chat);
  const originalHint = verifiedOriginal?.id ?? (current?.chat ? verifiedHint(db, current.chat) : activeRow?.id);
  const candidates = chatCandidates(db, list.rows);
  const changedHere = currentIdentityOk
    ? candidates.find(row => row.id === originalHint || rowChat(row) === current.chat ||
      rowChat(row) === current.contactAlias?.lid) : null;
  if (currentIdentityOk && allowed(current.chat)) {
    const complete = recordSnapshot(db, current, new Date(), { batch: true, candidate: !!changedHere, unread: changedHere?.unreadDelta });
    if (changedHere) acknowledgeRow(db, changedHere, complete);
  }
  let fault = list.rowCount > list.rows.length ? 'some_chat_rows_ambiguous' : '';
  if (current?.chat && !currentIdentityOk) fault ||= 'contact_alias_unverified';
  if (!current?.chat && activeRow && candidates.some(row => row.id === activeRow.id)) fault ||= 'open_chat_unverified';
  if (current?.renderedBubbles && !current.chat) fault ||= 'open_chat_unverified';
  else if (current?.renderedBubbles && !current.messages.length) fault ||= 'open_chat_message_ids_unavailable';
  let navigated = false;
  try {
    for (const row of candidates.filter(candidate => candidate.id !== changedHere?.id &&
      (current?.chat || candidate.id !== activeRow?.id)).slice(0, 2)) {
      const expected = rowChat(row);
      if (expected && !allowed(expected)) { acknowledgeRow(db, row); continue; }
      // A row hint selects what to inspect. The verified open chat is always
      // the authority for storing the event, even when a display name changes.
      navigated = true;
      const snapshot = await openVerifiedChat(page, expected, row.id);
      if (!snapshot || !rememberContactAlias(db, snapshot)) {
        fault = 'candidate_chat_unverified';
        acknowledgeRow(db, row, false);
        continue;
      }
      rememberVerifiedRow(db, row, snapshot.chat);
      const complete = !allowed(snapshot.chat) || recordSnapshot(db, snapshot, new Date(),
        { batch: true, candidate: true, unread: row.unreadDelta });
      acknowledgeRow(db, row, complete);
      if (!complete) fault = 'chat_history_incomplete';
    }
  } finally {
    if (navigated) {
      // A selected row is safe to restore visually, without treating it as an
      // identity or reading its contents.
      const restored = current?.chat
        ? await openVerifiedChat(page, current.chat, originalHint)
        : originalHint && await page.chatList(originalHint);
      setRuntime(db, 'viewRestore', restored ? 'restored' : 'starting_view_unavailable');
      if (!restored) fault ||= 'original_chat_cannot_be_restored';
    }
  }
  return fault;
}
