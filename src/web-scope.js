import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

function values(value = '') {
  return new Set(value.split(',').map(item => item.trim()).filter(Boolean));
}

function chats(value) {
  return new Set([...values(value)].map(id => id.replace(/@s\.whatsapp\.net$/i, '@c.us')));
}

export function webConfig(env) {
  const scope = env.WHATSAPP_WEB_SCOPE ?? 'listed';
  if (!['all', 'listed'].includes(scope)) throw new Error('WHATSAPP_WEB_SCOPE must be all or listed.');
  const replyPolicy = env.WHATSAPP_WEB_REPLY_POLICY ?? (scope === 'all' ? 'owners' : 'all');
  if (!['owners', 'all', 'none'].includes(replyPolicy)) throw new Error('Invalid WHATSAPP_WEB_REPLY_POLICY.');
  const owners = values(env.WHATSAPP_WEB_OWNERS);
  if ([...owners].some(owner => !/^[1-9]\d{5,14}$/.test(owner))) {
    throw new Error('WHATSAPP_WEB_OWNERS must contain international phone numbers as digits.');
  }
  const approvalHash = env.WHATSAPP_WEB_APPROVAL_HASH;
  if (approvalHash && !/^[a-f\d]{64}$/i.test(approvalHash)) throw new Error('WHATSAPP_WEB_APPROVAL_HASH must be a SHA-256 hex digest.');
  return { scope, replyPolicy, owners, approvalHash, replyAllow: chats(env.WHATSAPP_WEB_REPLY_ALLOW), allowed: chats(env.WHATSAPP_WEB_CHATS),
    ignore: chats(env.WHATSAPP_WEB_IGNORE), noReply: chats(env.WHATSAPP_WEB_NO_REPLY) };
}

export function chatAccess(config, chat, identitySource) {
  const chatType = chat.endsWith('@g.us') ? 'group' : 'direct';
  const phone = /^(\d+)@(?:c\.us|s\.whatsapp\.net)$/.exec(chat)?.[1];
  return { chatType, trusted: chatType === 'direct' && identitySource !== 'contact_info' && config.owners.has(phone) };
}

export function mayReply(config, chat, approved, aliases = [], identitySource) {
  if (config.replyPolicy === 'none' || [chat, ...aliases].some(id => config.ignore.has(id) || config.noReply.has(id))) return false;
  if (config.replyPolicy === 'all' || chatAccess(config, chat, identitySource).trusted || approved) return true;
  return chat.endsWith('@g.us') && config.replyAllow.has(chat) && verifiedGroupSource(identitySource);
}

export function verifiedGroupSource(source) {
  return ['renderer_id', 'header', 'active_store'].includes(source);
}

export function mayProactiveSend(config, chat, token, aliases = []) {
  if (config.replyPolicy === 'none' || [chat, ...aliases].some(id => config.ignore.has(id) || config.noReply.has(id))) return false;
  return chatAccess(config, chat).trusted ||
    (chat.endsWith('@g.us') && config.replyAllow.has(chat) && typeof token === 'string' && validApproval(config, token));
}

export function validApproval(config, token) {
  return !!config.approvalHash && timingSafeEqual(
    Buffer.from(config.approvalHash, 'hex'), createHash('sha256').update(token).digest(),
  );
}

export function installScope(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_context (
      event_id TEXT PRIMARY KEY, messages TEXT NOT NULL, batch_until INTEGER NOT NULL, approved_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS web_sends (
      id TEXT PRIMARY KEY, chat TEXT NOT NULL, text_hash TEXT NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS web_sends_chat ON web_sends(chat, state);
    CREATE TABLE IF NOT EXISTS web_chat_rows (
      chat TEXT PRIMARY KEY, snapshot TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_verified_rows (
      hint TEXT PRIMARY KEY, chat TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_contact_aliases (
      lid TEXT PRIMARY KEY, pn TEXT NOT NULL, source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS web_contact_aliases_pn ON web_contact_aliases(pn);
    CREATE TABLE IF NOT EXISTS web_candidates (
      chat TEXT PRIMARY KEY, snapshot TEXT NOT NULL, retry_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS web_runtime (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_faults (
      code TEXT PRIMARY KEY, reported_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_browser_lock (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS seen_by_chat ON seen(chat);
    CREATE INDEX IF NOT EXISTS web_events_by_chat ON web_events(chat, delivery, reply);
  `);
  if (!db.prepare('PRAGMA table_info(web_context)').all().some(column => column.name === 'identity_source')) {
    db.exec('ALTER TABLE web_context ADD COLUMN identity_source TEXT');
  }
  if (!db.prepare('PRAGMA table_info(web_candidates)').all().some(column => column.name === 'attempts')) {
    db.exec('ALTER TABLE web_candidates ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
  }
}

export function setRuntime(db, key, value) {
  db.prepare('INSERT INTO web_runtime VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function recordFault(db, code, now = Date.now()) {
  const report = db.prepare(`
    INSERT INTO web_faults VALUES (?, ?) ON CONFLICT (code) DO UPDATE SET reported_at = excluded.reported_at
    WHERE web_faults.reported_at <= excluded.reported_at - 300000
  `).run(code, now);
  return report.changes ? { type: 'whatsapp.fault', id: randomUUID(), fault: code, receivedAt: new Date(now).toISOString() } : null;
}

export async function withBrowserLock(db, work, waitMs = 0) {
  const owner = randomUUID();
  const deadline = performance.now() + waitMs;
  const claim = db.prepare(`
    INSERT INTO web_browser_lock VALUES (1, ?, ?)
    ON CONFLICT (singleton) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
    WHERE web_browser_lock.expires_at <= ?
  `);
  for (;;) {
    const now = Date.now();
    if (claim.run(owner, now + 60_000, now).changes) break;
    if (performance.now() >= deadline) return false;
    await delay(100);
  }
  try {
    await work();
    return true;
  } finally {
    db.prepare('DELETE FROM web_browser_lock WHERE owner = ?').run(owner);
  }
}

export async function openVerifiedChat(page, chat, hint = null) {
  const matches = snapshot => chat && (snapshot?.chat === chat || snapshot?.contactAlias?.lid === chat);
  const before = await page.snapshot({ fresh: true });
  if (matches(before)) return before;
  const clicked = await page.chatList(hint ?? chat);
  if (!clicked) {
    const number = /^([1-9]\d{5,14})@(?:c\.us|s\.whatsapp\.net)$/.exec(chat ?? '')?.[1];
    if (!number || !page.openPhone || !await page.openPhone(number)) return null;
  }
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    await delay(125);
    const snapshot = await page.snapshot({ fresh: true });
    if (matches(snapshot)) return snapshot;
    if (!chat && snapshot?.chat && snapshot.chat !== before?.chat && snapshot.navigationConfirmed) return snapshot;
    if (chat && snapshot?.chat && snapshot.chat !== before?.chat) return null;
  }
  return null;
}

export function rememberVerifiedRow(db, row, chat) {
  if (!row) return;
  db.prepare('INSERT INTO web_verified_rows VALUES (?, ?) ON CONFLICT (hint) DO UPDATE SET chat = excluded.chat')
    .run(row.id, chat);
}

export function verifiedHint(db, chat) {
  return db.prepare('SELECT hint FROM web_verified_rows WHERE chat = ? ORDER BY rowid DESC LIMIT 1').get(chat)?.hint;
}

export function chatCandidates(db, rows) {
  const lookup = db.prepare('SELECT snapshot FROM web_chat_rows WHERE chat = ?');
  const save = db.prepare('INSERT INTO web_chat_rows VALUES (?, ?) ON CONFLICT (chat) DO UPDATE SET snapshot = excluded.snapshot');
  const pending = db.prepare('SELECT snapshot FROM web_candidates WHERE chat = ?');
  const saveCandidate = db.prepare(`
    INSERT INTO web_candidates (chat, snapshot, retry_at) VALUES (?, ?, 0)
    ON CONFLICT (chat) DO UPDATE SET snapshot = excluded.snapshot,
      retry_at = CASE WHEN attempts >= 6 THEN 0 ELSE retry_at END,
      attempts = CASE WHEN attempts >= 6 THEN 0 ELSE attempts END
  `);
  const baseline = !db.prepare("SELECT 1 FROM web_runtime WHERE key = 'all_baselined'").get();
  const clockTime = /^\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]\.?m\.?)?$/i;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const saved = lookup.get(row.id);
      const previous = saved ? JSON.parse(saved.snapshot) : null;
      const laterTime = previous && row.time !== previous.time && clockTime.test(row.time) && clockTime.test(previous.time);
      const previewKey = createHash('sha256').update(row.preview ?? '').digest('hex');
      const previousKey = previous?.previewKey ?? (previous && createHash('sha256').update(previous.preview ?? '').digest('hex'));
      const changed = previous && (row.unread > previous.unread || previewKey !== previousKey || laterTime);
      if (!baseline && !row.outgoing && (changed || (!previous && row.unread > 0))) {
        const prior = pending.get(row.id);
        const priorDelta = prior ? JSON.parse(prior.snapshot).unreadDelta : 0;
        saveCandidate.run(row.id, JSON.stringify({ id: row.id, chat: row.chat ?? null,
          unreadDelta: Math.max(row.unread - (previous?.unread ?? 0), priorDelta, 0) }));
      }
      save.run(row.id, JSON.stringify({ unread: row.unread, time: row.time, previewKey }));
    }
    setRuntime(db, 'all_baselined', 'true');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const rendered = new Set(rows.map(row => row.id));
  return db.prepare('SELECT chat, snapshot FROM web_candidates WHERE attempts < 6 AND retry_at <= ? ORDER BY retry_at, rowid').all(Date.now())
    .filter(row => rendered.has(row.chat)).map(row => JSON.parse(row.snapshot));
}

export function acknowledgeRow(db, row, complete = true) {
  if (complete) db.prepare('DELETE FROM web_candidates WHERE chat = ?').run(row.id);
  else db.prepare(`
    UPDATE web_candidates SET attempts = attempts + 1,
      retry_at = ? + min(120000, 2500 * (1 << min(attempts, 6)))
    WHERE chat = ?
  `).run(Date.now(), row.id);
}
