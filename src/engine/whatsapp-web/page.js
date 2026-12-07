// Functions that run inside the WhatsApp Web page. Each one is serialised with .toString() and
// evaluated through CDP, so it must not reference anything outside its own body: small helpers
// (jid parsing, LID -> phone) are duplicated on purpose, and normalizeMessage is passed in as an
// argument where needed. Every store access is feature-detected: a missing module or function
// yields null / false, never an exception.

export function normalizeMessage(m) {
  try {
    if (window.location?.origin !== 'https://web.whatsapp.com') return null;
    const jid = value => {
      const raw = typeof value === 'string' ? value : value?._serialized;
      if (typeof raw !== 'string' ||
        !/^[a-z0-9.:_-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)$/i.test(raw)) return null;
      return raw.replace(/@s\.whatsapp\.net$/i, '@c.us');
    };
    const isPn = value => /^[1-9]\d{5,14}@c\.us$/.test(value ?? '');
    let collections = null;
    try { collections = window.require('WAWebCollections'); } catch { /* store missing */ }
    const phoneFor = lid => {
      try {
        const contact = collections?.Contact?.get?.(lid);
        const pub = jid(contact?.phoneNumber);
        const internal = jid(contact?.__x_phoneNumber);
        if (isPn(pub) && isPn(internal) && pub !== internal) return null;
        const pn = isPn(pub) ? pub : isPn(internal) ? internal : null;
        const contactId = jid(contact?.id);
        if (pn && (!contactId || contactId === lid || contactId === pn)) return pn;
      } catch { /* no link */ }
      return null;
    };

    const key = m?.id;
    const id = typeof key?.id === 'string' && key.id ? key.id : null;
    const remote = jid(key?.remote);
    if (!id || !remote || /@(?:broadcast|newsletter)$/.test(remote)) return null;
    const group = remote.endsWith('@g.us');
    const fromMe = key.fromMe === true;

    let chatId = remote;
    let chatLid = null;
    if (!group && remote.endsWith('@lid')) {
      const pn = phoneFor(remote);
      if (pn) { chatLid = remote; chatId = pn; }
    }
    let chatName = null;
    try {
      const chat = collections?.Chat?.get?.(remote);
      const title = chat?.formattedTitle ?? chat?.name;
      if (typeof title === 'string' && title) chatName = title;
    } catch { /* no name */ }

    let me = null;
    try {
      const user = window.require('WAWebUserPrefsMeUser');
      me = jid(user?.getMaybeMePnUser?.() ?? user?.getMeUser?.());
    } catch { /* unknown account */ }

    let sender = fromMe ? me : group ? jid(key.participant ?? m.author) : remote;
    let lid = null;
    if (sender?.endsWith('@lid')) {
      lid = sender;
      const pn = sender === chatLid ? chatId : phoneFor(sender);
      if (pn) sender = pn;
    }
    const phone = isPn(sender) ? sender.slice(0, -'@c.us'.length) : null;
    let name = null;
    if (!fromMe) {
      if (typeof m.notifyName === 'string' && m.notifyName) name = m.notifyName;
      else {
        try {
          const pushname = collections?.Contact?.get?.(lid ?? sender)?.pushname;
          if (typeof pushname === 'string' && pushname) name = pushname;
        } catch { /* no name */ }
      }
    }
    const from = { id: sender ?? null, phone, name };
    if (lid) from.lid = lid;

    const raw = typeof m.type === 'string' && m.type ? m.type : 'unknown';
    const mediaTypes = ['image', 'video', 'document', 'sticker', 'audio'];
    const systemTypes = ['e2e_notification', 'gp2', 'protocol', 'revoked', 'call_log'];
    const type = raw === 'chat' ? 'text' : raw === 'ptt' ? 'voice' : mediaTypes.includes(raw) ? raw
      : raw === 'ciphertext' ? 'ciphertext'
        : raw.startsWith('notification') || systemTypes.includes(raw) ? 'system' : 'unsupported';

    const t = Number(m.t);
    const out = {
      id,
      chat: { id: chatId, type: group ? 'group' : 'direct', name: chatName },
      from,
      from_me: fromMe,
      timestamp: Number.isFinite(t) && t > 0 && t < 253402300800 ? new Date(t * 1000).toISOString() : null,
      type,
    };
    if (type === 'text' && typeof m.body === 'string') out.text = { body: m.body };
    if (type === 'voice' || mediaTypes.includes(type)) {
      // m.body holds a base64 thumbnail for media; only the caption is text.
      const media = {};
      if (typeof m.mimetype === 'string' && m.mimetype) media.mime_type = m.mimetype;
      if (typeof m.caption === 'string' && m.caption) media.caption = m.caption;
      const size = Number(m.size);
      if (m.size != null && Number.isFinite(size)) media.size = size;
      const duration = Number(m.duration);
      if (m.duration != null && Number.isFinite(duration)) media.duration_s = duration;
      out.media = media;
    }
    const quotedId = typeof m.quotedStanzaID === 'string' && m.quotedStanzaID ? m.quotedStanzaID : null;
    const forwarded = m.isForwarded === true;
    if (quotedId || forwarded) {
      const context = {};
      if (quotedId) {
        context.message_id = quotedId;
        let quotedFrom = jid(m.quotedParticipant);
        if (quotedFrom?.endsWith('@lid')) quotedFrom = phoneFor(quotedFrom) ?? quotedFrom;
        if (quotedFrom) context.from = quotedFrom;
        const q = m.quotedMsg;
        const quoted = q && (q.type === undefined || q.type === 'chat') && typeof q.body === 'string' ? q.body
          : typeof q?.caption === 'string' ? q.caption : null;
        if (quoted) context.quoted_text = quoted;
      }
      context.forwarded = forwarded;
      out.context = context;
    }
    if (type === 'unsupported') out.unsupported = { raw_type: raw };
    out.raw_type = raw;
    return out;
  } catch {
    return null;
  }
}

// Listens on Msg 'add' and 'change:type' and forwards each normalised message through the
// __wfaEmit binding. Re-installing replaces the previous handlers. Emits a heartbeat so the
// node side can tell a reloaded page (no heartbeats) from a quiet one.
export function installListener(normalize, heartbeatMs) {
  try {
    if (window.location?.origin !== 'https://web.whatsapp.com') return { ok: false, reason: 'wrong_origin' };
    let Msg = null;
    try { Msg = window.require('WAWebCollections')?.Msg; } catch { /* store missing */ }
    if (typeof Msg?.on !== 'function') return { ok: false, reason: 'msg_collection_unavailable' };
    const previous = window.__wfaListener;
    if (previous && typeof previous.off === 'function') {
      try { previous.off(); } catch { /* stale */ }
    }
    const emit = payload => {
      try {
        const binding = window.__wfaEmit;
        if (typeof binding === 'function') binding(JSON.stringify(payload));
      } catch { /* binding gone */ }
    };
    const forward = event => model => {
      let message = null;
      try { message = normalize(model); } catch { message = null; }
      if (message) emit({ kind: 'message', event, message });
    };
    const onAdd = forward('add');
    const onType = forward('change:type');
    Msg.on('add', onAdd);
    Msg.on('change:type', onType);
    const timer = setInterval(() => emit({ kind: 'heartbeat' }), heartbeatMs || 5000);
    timer?.unref?.();
    window.__wfaListener = {
      active: true,
      installedAt: Date.now(),
      off() {
        try { Msg.off?.('add', onAdd); } catch { /* ignore */ }
        try { Msg.off?.('change:type', onType); } catch { /* ignore */ }
        clearInterval(timer);
        this.active = false;
      },
    };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'install_failed' };
  }
}

// Chats whose last activity (Chat.t, seconds) is at or after sinceMs. Null when unreadable.
export function listChats(sinceMs) {
  try {
    if (window.location?.origin !== 'https://web.whatsapp.com') return null;
    const jid = value => {
      const raw = typeof value === 'string' ? value : value?._serialized;
      if (typeof raw !== 'string' ||
        !/^[a-z0-9.:_-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)$/i.test(raw)) return null;
      return raw.replace(/@s\.whatsapp\.net$/i, '@c.us');
    };
    const isPn = value => /^[1-9]\d{5,14}@c\.us$/.test(value ?? '');
    let collections = null;
    try { collections = window.require('WAWebCollections'); } catch { /* store missing */ }
    const Chat = collections?.Chat;
    // Same LID -> phone rule as normalizeMessage, so chat ids agree across methods.
    const linkedPhone = lid => {
      try {
        const contact = collections?.Contact?.get?.(lid);
        const pub = jid(contact?.phoneNumber);
        const internal = jid(contact?.__x_phoneNumber);
        if (isPn(pub) && isPn(internal) && pub !== internal) return null;
        const pn = isPn(pub) ? pub : isPn(internal) ? internal : null;
        const contactId = jid(contact?.id);
        return pn && (!contactId || contactId === lid || contactId === pn) ? pn : null;
      } catch { return null; }
    };
    const models = Chat?.getModelsArray?.() ?? Chat?.models;
    if (!Array.isArray(models)) return null;
    const out = [];
    const byId = new Map();
    for (const chat of models) {
      const raw = jid(chat?.id);
      if (!raw || /@(?:broadcast|newsletter)$/.test(raw)) continue;
      const id = raw.endsWith('@lid') ? linkedPhone(raw) ?? raw : raw;
      const t = Number(chat.t);
      if (chat.t == null || !Number.isFinite(t) || t <= 0) continue;
      const lastTs = t * 1000;
      if (lastTs < sinceMs) continue;
      const title = chat.formattedTitle ?? chat.name;
      const known = byId.get(id);
      const name = typeof title === 'string' && title ? title : null;
      if (known) { // a LID chat and its phone chat
        known.lastTs = Math.max(known.lastTs, lastTs);
        known.name ??= name;
        continue;
      }
      const entry = { id, name,
        type: id.endsWith('@g.us') ? 'group' : 'direct', lastTs };
      byId.set(id, entry);
      out.push(entry);
    }
    return out;
  } catch {
    return null;
  }
}

// A chat's messages since sinceMs, loading earlier ones (without opening the chat) until the
// oldest loaded message reaches sinceMs, the store says there are no earlier messages, or
// maxCalls loads were made. `complete` says whether sinceMs is covered.
export async function loadMessages(chatId, sinceMs, normalize, maxCalls) {
  try {
    if (window.location?.origin !== 'https://web.whatsapp.com') return { messages: [], complete: false, reason: 'wrong_origin' };
    const jid = value => {
      const raw = typeof value === 'string' ? value : value?._serialized;
      if (typeof raw !== 'string' || !/^[a-z0-9.:_-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us)$/i.test(raw)) return null;
      return raw.replace(/@s\.whatsapp\.net$/i, '@c.us');
    };
    const isPn = value => /^[1-9]\d{5,14}@c\.us$/.test(value ?? '');
    let collections = null;
    try { collections = window.require('WAWebCollections'); } catch { /* store missing */ }
    const linkedPhone = lid => {
      try {
        const contact = collections?.Contact?.get?.(lid);
        const pub = jid(contact?.phoneNumber);
        const internal = jid(contact?.__x_phoneNumber);
        if (isPn(pub) && isPn(internal) && pub !== internal) return null;
        const pn = isPn(pub) ? pub : isPn(internal) ? internal : null;
        const contactId = jid(contact?.id);
        return pn && (!contactId || contactId === lid || contactId === pn) ? pn : null;
      } catch { return null; }
    };
    // The chat itself plus, for a phone id, every LID chat linked to it: spec 6.4 treats them as
    // one chat, and the store may hold both. Each is loaded separately; coverage needs all of them.
    const chats = [];
    try {
      const direct = collections?.Chat?.get?.(chatId) ?? null;
      if (direct) chats.push(direct);
      if (isPn(chatId)) {
        const all = collections?.Chat?.getModelsArray?.() ?? collections?.Chat?.models;
        for (const c of Array.isArray(all) ? all : []) {
          const id = jid(c?.id);
          if (c !== direct && id?.endsWith('@lid') && linkedPhone(id) === chatId) chats.push(c);
        }
      }
    } catch { /* checked below */ }
    if (!chats.length) return { messages: [], complete: false, reason: 'chat_not_found' };
    let loader = null;
    try { loader = window.require('WAWebChatLoadMessages')?.loadEarlierMsgs; } catch { loader = null; }
    // Current WhatsApp Web takes { chat } and returns the earlier messages without adding them to
    // chat.msgs; older builds took (chat, msgs) and filled chat.msgs. The first call that works
    // fixes the shape for the rest of this load.
    let shape = null;
    const callLoader = async chat => {
      let first = null;
      if (shape !== 'positional') {
        try { const r = await loader({ chat }); shape = 'options'; return r; } catch (e) {
          if (shape === 'options') throw e;
          first = e;
        }
      }
      try { const r = await loader(chat, chat.msgs); shape = 'positional'; return r; } catch (e) { throw first ?? e; }
    };
    const keyOf = model => {
      try { return model?.id?._serialized ?? model?.id?.$1 ?? model?.id?.id ?? null; } catch { return null; }
    };
    const loadOne = async chat => {
      const extra = new Map(); // models the loader returned that chat.msgs does not hold
      const modelsOf = () => {
        const models = chat.msgs?.getModelsArray?.() ?? chat.msgs?.models;
        const list = Array.isArray(models) ? [...models] : [];
        if (extra.size) {
          const held = new Set(list.map(keyOf));
          for (const [key, model] of extra) if (!held.has(key)) list.push(model);
        }
        return list;
      };
      const oldest = () => {
        let min = Infinity;
        for (const model of modelsOf()) {
          const t = Number(model?.t);
          if (Number.isFinite(t) && t > 0 && t * 1000 < min) min = t * 1000;
        }
        return min;
      };
      // The { chat } loader answers nothing (null or []) once the chat's history is exhausted.
      let ended = false;
      const noEarlier = () => ended || chat.msgs?.msgLoadState?.noEarlierMsgs === true;
      const covered = () => oldest() <= sinceMs || noEarlier();
      let calls = 0;
      let error = null;
      let stalled = false;
      while (!covered() && calls < (maxCalls || 10) && typeof loader === 'function') {
        calls++;
        const beforeCount = modelsOf().length;
        const beforeOldest = oldest();
        let returned;
        try { returned = await callLoader(chat); } catch (e) {
          try { error = String(e?.message ?? e).slice(0, 200); } catch { error = 'error'; }
          break;
        }
        if (shape === 'options' && !(Array.isArray(returned) && returned.length)) { ended = true; break; }
        if (Array.isArray(returned)) {
          for (const model of returned) {
            const key = keyOf(model);
            if (typeof key === 'string' && !extra.has(key)) extra.set(key, model);
          }
        }
        if (!covered() && modelsOf().length === beforeCount && !(oldest() < beforeOldest)) { stalled = true; break; }
      }
      // Why coverage stopped where it did: counts and times only, never ids or text.
      const first = oldest();
      const diag = {
        count: modelsOf().length, oldest: Number.isFinite(first) ? new Date(first).toISOString() : null,
        no_earlier: noEarlier(), calls, loader: typeof loader === 'function', shape, stalled, error,
      };
      return { models: modelsOf(), complete: covered(), calls, diag };
    };
    let complete = true;
    let calls = 0;
    const diag = [];
    const seen = new Set();
    const models = [];
    for (const chat of chats) {
      const loaded = await loadOne(chat);
      complete = complete && loaded.complete;
      calls += loaded.calls;
      diag.push(loaded.diag);
      for (const model of loaded.models) {
        const t = Number(model?.t);
        const id = model?.id?.id;
        if (!Number.isFinite(t) || t * 1000 < sinceMs || (typeof id === 'string' && seen.has(id))) continue;
        if (typeof id === 'string') seen.add(id);
        models.push(model);
      }
    }
    const messages = models
      .sort((a, b) => Number(a.t) - Number(b.t))
      .map(model => { try { return normalize(model); } catch { return null; } })
      .filter(Boolean);
    return { messages, complete, calls, diag };
  } catch {
    return { messages: [], complete: false, reason: 'load_failed' };
  }
}

// Store, socket and stream state, version and account. Fields are null when unreadable.
// `watch` (watchSocket) is passed in so its self-heal runs on each health check.
export function readState(watch) {
  const out = { store: false, state: null, syncing: null, socket: null, version: null, account: null, listenerInstalled: false };
  try { if (window.location?.origin !== 'https://web.whatsapp.com') return out; } catch { return out; }
  const load = name => {
    try { return typeof window.require === 'function' ? window.require(name) ?? null : null; } catch { return null; }
  };
  try {
    const collections = load('WAWebCollections');
    out.store = typeof collections?.Msg?.on === 'function' && !!collections?.Chat;
  } catch { /* no store */ }
  try {
    const state = load('WAWebSocketModel')?.Socket?.state;
    if (typeof state === 'string') out.state = state;
  } catch { /* no socket */ }
  let stream = null;
  try {
    const s = load('WAWebStreamModel')?.Stream;
    const mode = typeof s?.mode === 'string' ? s.mode : null;
    const info = typeof s?.displayInfo === 'string' ? s.displayInfo : null;
    if (mode || info) {
      stream = { mode, info };
      out.syncing = mode === 'SYNCING' || ['OPENING', 'SYNCING', 'RESUMING', 'CONNECTING'].includes(info);
    }
  } catch { /* no stream */ }
  try {
    const version = window.Debug?.VERSION;
    if (typeof version === 'string' && version) out.version = version;
  } catch { /* no version */ }
  try {
    const user = load('WAWebUserPrefsMeUser');
    const value = user?.getMaybeMePnUser?.() ?? user?.getMeUser?.();
    const raw = typeof value === 'string' ? value : value?._serialized;
    const pn = typeof raw === 'string' ? raw.replace(/@s\.whatsapp\.net$/i, '@c.us') : null;
    if (/^[1-9]\d{5,14}@c\.us$/.test(pn ?? '')) out.account = { id: pn, phone: pn.slice(0, -'@c.us'.length) };
  } catch { /* unknown account */ }
  try { out.listenerInstalled = window.__wfaListener?.active === true; } catch { /* no listener */ }
  if (typeof watch === 'function') {
    try {
      const socket = watch();
      if (socket && typeof socket === 'object') out.socket = { ...socket, stream };
    } catch { /* no socket report */ }
  }
  return out;
}

// Socket health and native reconnect (0.2's watchSocket). When the socket has been stuck in a
// recoverable state for 10 s and the browser is online, ask WhatsApp Web to reconnect, at most
// once a minute.
export function watchSocket() {
  const unavailable = { state: 'UNKNOWN', stalled: false, reconnect: null, attemptAt: null };
  try {
    if (window.location?.origin !== 'https://web.whatsapp.com') return unavailable;
    let socket;
    let state;
    try {
      socket = window.require?.('WAWebSocketModel')?.Socket;
      state = socket?.state;
    } catch { /* a missing module is not evidence of a disconnected socket */ }
    if (typeof state !== 'string' || !/^[A-Z][A-Z_]{0,31}$/.test(state)) {
      const monitor = window.__wfaSocketWatch;
      if (monitor) { monitor.since = null; monitor.reconnectSince = null; monitor.reconnect = null; }
      return unavailable;
    }
    const now = window.performance?.now?.() ?? Date.now();
    const monitor = window.__wfaSocketWatch ??= {
      socket: null, since: null, reconnectSince: null, lastAttempt: -Infinity, reconnect: null,
    };
    if (monitor.socket !== socket || state === 'CONNECTED') {
      monitor.socket = socket;
      monitor.since = null;
      monitor.reconnectSince = null;
      monitor.reconnect = null;
    }
    if (state === 'CONNECTED') return { ...unavailable, state };
    monitor.since ??= now;
    const stalled = now - monitor.since >= 10_000;
    const status = { ...unavailable, state, stalled };
    const canResume = ['OPENING', 'TIMEOUT', 'DISCONNECTED'].includes(state) &&
      !!window.document?.querySelector?.('#pane-side');
    monitor.reconnectSince = canResume ? monitor.reconnectSince ?? now : null;
    if (!stalled) return status;
    if (!canResume) return { ...status, reconnect: 'manual' };
    if (window.navigator?.onLine === false) return { ...status, reconnect: 'offline' };
    if (now - monitor.reconnectSince < 10_000) return { ...status, reconnect: 'waiting' };
    if (now - monitor.lastAttempt < 60_000) return { ...status, reconnect: monitor.reconnect ?? 'cooldown' };
    let target = socket;
    let reconnect = socket.reconnect;
    if (typeof reconnect !== 'function') {
      try {
        target = window.require('WAWebBackendEventBus')?.BackendEventBus;
        reconnect = target?.triggerReconnectSocket;
      } catch {
        return { ...status, reconnect: 'unavailable' };
      }
    }
    if (typeof reconnect !== 'function') return { ...status, reconnect: 'unavailable' };
    monitor.lastAttempt = now;
    monitor.reconnect = 'requested';
    try {
      Promise.resolve(reconnect.call(target)).catch(() => {
        if (monitor.lastAttempt === now && monitor.reconnect === 'requested') monitor.reconnect = 'failed';
      });
    } catch {
      monitor.reconnect = 'failed';
    }
    return { ...status, reconnect: monitor.reconnect, attemptAt: new Date().toISOString() };
  } catch {
    return unavailable;
  }
}

// One phase of a composer send. The node side drives the phases in order:
//   open    find the chat (Chat.get, or the LID chat linked to a phone id) and open it
//   verify  the active chat is the target and the composer is empty; focus it
//   (node)  Input.insertText
//   click   in this one evaluation: re-verify the active chat and that the composer holds
//           exactly the draft, then click Send. Returns the own-message ids that already
//           carried this text (`before`) and the page time (`at`) for confirm.
//   clear   remove our draft from the composer
//   confirm find a new own message in the chat with the draft as body; return its id
// Results: { ok: true, ... } or { ok: false, code, pending? }. `pending` means "not yet, poll
// again"; the node side gives up after its window. A quote is refused before anything else.
export async function sendViaComposer(chatId, draft, phase, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.quote !== undefined && opts.quote !== null) return { ok: false, code: 'quote_unsupported' };
  try {
    if (window.location?.origin !== 'https://web.whatsapp.com') return { ok: false, code: 'wrong_origin' };
    const jid = value => {
      const raw = typeof value === 'string' ? value : value?._serialized;
      if (typeof raw !== 'string' || !/^[a-z0-9.:_-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us)$/i.test(raw)) return null;
      return raw.replace(/@s\.whatsapp\.net$/i, '@c.us');
    };
    const isPn = value => /^[1-9]\d{5,14}@c\.us$/.test(value ?? '');
    const normalize = text => String(text ?? '').replace(/\r\n?/g, '\n').replace(/[​﻿]/g, '').trim();
    const target = normalize(draft);
    let collections = null;
    try { collections = window.require('WAWebCollections'); } catch { /* store missing */ }
    const Chat = collections?.Chat;
    const linkedPhone = lid => {
      try {
        const contact = collections?.Contact?.get?.(lid);
        const pub = jid(contact?.phoneNumber);
        const internal = jid(contact?.__x_phoneNumber);
        if (isPn(pub) && isPn(internal) && pub !== internal) return null;
        const pn = isPn(pub) ? pub : isPn(internal) ? internal : null;
        const contactId = jid(contact?.id);
        return pn && (!contactId || contactId === lid || contactId === pn) ? pn : null;
      } catch { return null; }
    };
    // A LID chat and its linked phone chat are the same chat (spec 6.4); nothing else is.
    const sameChat = (a, b) => !!a && !!b && (a === b ||
      (a.endsWith('@lid') && linkedPhone(a) === b) || (b.endsWith('@lid') && linkedPhone(b) === a));
    const modelsOf = collection => {
      const models = collection?.getModelsArray?.() ?? collection?.models;
      return Array.isArray(models) ? models : [];
    };
    const findChat = () => {
      try {
        const direct = Chat?.get?.(chatId);
        if (direct) return direct;
        if (!isPn(chatId)) return null;
        const linked = modelsOf(Chat).filter(chat => {
          const id = jid(chat?.id);
          return id?.endsWith('@lid') && linkedPhone(id) === chatId;
        });
        return linked.length === 1 ? linked[0] : null;
      } catch { return null; }
    };
    const activeChatId = () => {
      const ids = new Set();
      for (const method of ['getActive', 'getActiveChat']) {
        try {
          if (typeof Chat?.[method] === 'function') {
            const id = jid(Chat[method]()?.id);
            if (id) ids.add(id);
          }
        } catch { /* try the next reader */ }
      }
      if (!ids.size) {
        for (const chat of modelsOf(Chat)) {
          if (chat?.active === true) { const id = jid(chat.id); if (id) ids.add(id); }
        }
      }
      return ids.size === 1 ? [...ids][0] : null;
    };
    const controls = () => {
      const doc = window.document;
      const main = doc?.querySelector?.('#main') ??
        doc?.querySelector?.('[data-testid="conversation-panel-wrapper"], [data-testid="conversation-panel"]');
      const composers = main?.querySelectorAll?.('footer [contenteditable="true"][role="textbox"]');
      const composer = composers?.length === 1 ? composers[0] : null;
      const buttons = [...(composer?.closest?.('footer')?.querySelectorAll?.('button, [role="button"]') ?? [])];
      const label = button => button.getAttribute('aria-label')?.trim().toLowerCase();
      const visible = button => button.getClientRects().length > 0 && !button.closest('[hidden], [aria-hidden="true"]');
      const marker = '[data-icon="send"], [data-testid="send"], [data-testid="compose-btn-send"]';
      const candidates = buttons.filter(visible).filter(button =>
        ['send', 'שלח'].includes(label(button)) || button.matches(marker) || !!button.querySelector(marker));
      const button = candidates.length === 1 ? candidates[0] : null;
      const sendEnabled = !!button && !button.matches(':disabled') && !button.closest('[aria-disabled="true"], [inert]');
      return { main, composer, button, sendEnabled };
    };
    const textOf = composer => normalize(composer?.innerText);
    const headerOf = main => main?.querySelector?.('header') ?? null;
    // DOM identity evidence (0.2): header data-chat-id / data-jid and the chat jid inside message
    // node data-ids in #main. The store's active chat can change before #main re-renders, so any
    // evidence naming another chat fails closed. No evidence at all is not a contradiction.
    const domContradicts = main => {
      const ids = [];
      const header = headerOf(main);
      for (const attr of ['data-chat-id', 'data-jid']) {
        const id = jid(header?.getAttribute?.(attr));
        if (id) ids.push(id);
      }
      for (const node of main?.querySelectorAll?.('[data-id]') ?? []) {
        const match = /^(?:true|false)_([a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us))_/i.exec(node?.getAttribute?.('data-id') ?? '');
        const id = match ? jid(match[1]) : null;
        if (id) ids.push(id);
      }
      return ids.some(id => !sameChat(id, chatId));
    };
    // Verify records the exact #main, composer and header nodes it checked; click and clear
    // require those same connected nodes, so a re-render between phases fails closed.
    const anchored = (main, composer) => {
      const anchor = window.__wfaSend;
      const header = headerOf(main);
      return !!anchor && anchor.chatId === chatId && anchor.draft === target &&
        !!main && anchor.main === main && main.isConnected === true &&
        !!composer && anchor.composer === composer && composer.isConnected === true &&
        anchor.header === header && (header?.innerText ?? null) === anchor.headerText;
    };
    const wipe = composer => {
      try {
        composer.focus();
        window.document.execCommand('selectAll', false);
        window.document.execCommand('delete', false);
      } catch { /* checked by the caller */ }
    };
    // Remove our draft. `true` only when the composer is provably the target chat's (store active
    // chat is the target, the nodes are the ones verify anchored, no DOM evidence names another
    // chat) and is now empty. Otherwise
    // WhatsApp may still keep our draft in the target chat, so report false; visible text that is
    // exactly our draft is still removed, and any other text (an owner's draft) is never touched.
    const clear = () => {
      const { main, composer } = controls();
      if (composer && sameChat(activeChatId(), chatId) && anchored(main, composer) && !domContradicts(main)) {
        if (textOf(composer)) wipe(composer);
        return !textOf(controls().composer);
      }
      if (composer && textOf(composer) === target) wipe(composer);
      return false;
    };
    const ownDraftIds = chat => modelsOf(chat?.msgs)
      .filter(m => m?.id?.fromMe === true && typeof m.id.id === 'string' && normalize(m.body) === target)
      .map(m => m.id.id);

    if (phase === 'open') {
      const chat = findChat();
      if (!chat) return { ok: false, code: 'invalid_target' };
      let Cmd = null;
      try { Cmd = window.require('WAWebCmd')?.Cmd; } catch { Cmd = null; }
      if (typeof Cmd?.openChatBottom !== 'function') return { ok: false, code: 'send_unavailable', reason: 'open_chat_unavailable' };
      try { await Cmd.openChatBottom(chat); } catch { /* checked by verify */ }
      if (!sameChat(activeChatId(), chatId)) {
        // Some builds take { chat } instead of the model; opening the same chat twice is harmless.
        try { await Cmd.openChatBottom({ chat }); } catch { /* checked by verify */ }
      }
      return { ok: true };
    }
    if (phase === 'verify') {
      delete window.__wfaSend;
      if (!sameChat(activeChatId(), chatId)) return { ok: false, code: 'chat_mismatch', pending: true };
      const { main, composer } = controls();
      if (domContradicts(main)) return { ok: false, code: 'chat_mismatch', pending: true, reason: 'dom_evidence' };
      if (!composer) return { ok: false, code: 'send_unavailable', pending: true, reason: 'composer_not_found' };
      if (textOf(composer)) return { ok: false, code: 'composer_busy' };
      composer.focus();
      if (window.document.activeElement !== composer) return { ok: false, code: 'send_unavailable', pending: true, reason: 'focus_failed' };
      const header = headerOf(main);
      window.__wfaSend = { chatId, draft: target, main, composer, header, headerText: header?.innerText ?? null };
      return { ok: true };
    }
    if (phase === 'click') {
      const { main, composer, button, sendEnabled } = controls();
      if (!sameChat(activeChatId(), chatId) || !composer || !anchored(main, composer) || domContradicts(main)) {
        return { ok: false, code: 'chat_mismatch', cleared: clear() };
      }
      if (textOf(composer) !== target) return { ok: false, code: 'chat_mismatch', pending: true };
      if (!button || !sendEnabled) return { ok: false, code: 'send_unavailable', pending: true };
      const before = ownDraftIds(findChat());
      const at = Date.now();
      delete window.__wfaSend;
      button.click();
      return { ok: true, before, at };
    }
    if (phase === 'clear') return { ok: true, cleared: clear() };
    if (phase === 'confirm') {
      const before = new Set(Array.isArray(opts.before) ? opts.before : []);
      const since = Number(opts.since);
      const found = modelsOf(findChat()?.msgs).filter(m => m?.id?.fromMe === true && typeof m.id.id === 'string' &&
        !before.has(m.id.id) && normalize(m.body) === target &&
        (!Number.isFinite(since) || !Number.isFinite(Number(m.t)) || Number(m.t) * 1000 >= since - 2000));
      if (!found.length) return { ok: false, pending: true };
      const latest = found.at(-1);
      return { ok: true, messageId: latest.id.id, ack: Number.isFinite(latest.ack) ? latest.ack : null };
    }
    return { ok: false, code: 'invalid_phase' };
  } catch {
    return { ok: false, code: 'send_unavailable', reason: 'page_error' };
  }
}

// Capability report for doctor --probe. Reads only: never opens a chat, types or sends.
export function probe() {
  const report = {
    require: typeof window.require === 'function', modules: {}, functions: {}, quoteCandidates: [],
    socketStates: null, streamExports: null, state: null, stream: null, version: null, account: null,
    counts: { chats: null, msgs: null }, listenerInstalled: false, origin: false,
  };
  try { report.origin = !(window.location?.origin !== 'https://web.whatsapp.com'); } catch { report.origin = false; }
  if (!report.origin) return report;
  const load = name => {
    try {
      const mod = report.require ? window.require(name) : null;
      report.modules[name] = !!mod;
      return mod ?? null;
    } catch {
      report.modules[name] = false;
      return null;
    }
  };
  const has = (label, fn) => { try { report.functions[label] = typeof fn() === 'function'; } catch { report.functions[label] = false; } };
  const methodNames = obj => {
    const names = new Set();
    for (let p = obj; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const name of Object.getOwnPropertyNames(p)) {
        try { if (name !== 'constructor' && typeof obj[name] === 'function') names.add(name); } catch { /* getter */ }
      }
    }
    return [...names];
  };
  const collections = load('WAWebCollections');
  const socketModel = load('WAWebSocketModel');
  const streamModel = load('WAWebStreamModel');
  const cmdModule = load('WAWebCmd');
  const loadModule = load('WAWebChatLoadMessages');
  const meModule = load('WAWebUserPrefsMeUser');
  load('WAWebBackendEventBus');
  const Cmd = cmdModule?.Cmd;
  has('Msg.on', () => collections?.Msg?.on);
  has('Msg.off', () => collections?.Msg?.off);
  has('Msg.get', () => collections?.Msg?.get);
  has('Chat.get', () => collections?.Chat?.get);
  has('Chat.getActive', () => collections?.Chat?.getActive);
  has('Contact.get', () => collections?.Contact?.get);
  has('Cmd.openChatBottom', () => Cmd?.openChatBottom);
  has('loadEarlierMsgs', () => loadModule?.loadEarlierMsgs);
  has('Socket.reconnect', () => socketModel?.Socket?.reconnect);
  has('getMaybeMePnUser', () => meModule?.getMaybeMePnUser);
  has('getMeUser', () => meModule?.getMeUser);
  try { if (Cmd) report.quoteCandidates = methodNames(Cmd).filter(name => /reply|quote/i.test(name)); } catch { /* none */ }
  try {
    const states = socketModel?.SOCKET_STATE;
    if (states && typeof states === 'object') report.socketStates = Object.keys(states);
  } catch { /* none */ }
  try { if (streamModel) report.streamExports = Object.keys(streamModel); } catch { /* none */ }
  try { if (typeof socketModel?.Socket?.state === 'string') report.state = socketModel.Socket.state; } catch { /* none */ }
  try {
    const s = streamModel?.Stream;
    if (s) report.stream = { mode: typeof s.mode === 'string' ? s.mode : null, info: typeof s.displayInfo === 'string' ? s.displayInfo : null };
  } catch { /* none */ }
  try { if (typeof window.Debug?.VERSION === 'string') report.version = window.Debug.VERSION; } catch { /* none */ }
  try {
    const value = meModule?.getMaybeMePnUser?.() ?? meModule?.getMeUser?.();
    const raw = typeof value === 'string' ? value : value?._serialized;
    if (/^[1-9]\d{5,14}@(?:c\.us|s\.whatsapp\.net)$/.test(raw ?? '')) {
      const pn = raw.replace(/@s\.whatsapp\.net$/, '@c.us');
      report.account = { id: pn, phone: pn.slice(0, -'@c.us'.length) };
    }
  } catch { /* none */ }
  const count = collection => {
    try {
      const models = collection?.getModelsArray?.() ?? collection?.models;
      return Array.isArray(models) ? models.length : null;
    } catch { return null; }
  };
  report.counts = { chats: count(collections?.Chat), msgs: count(collections?.Msg) };
  try { report.listenerInstalled = window.__wfaListener?.active === true; } catch { /* none */ }
  return report;
}

// Load self-test for doctor --probe: does loadEarlierMsgs bring back older messages for a chat
// that is not open? For the most recent chats other than the active one, it records the in-memory
// message count and oldest time, calls the loader (with { chat }, then the older (chat, msgs) and
// (chat) shapes until one works, then that one a second time) and records what each call returned
// and the same counts again. It never opens a chat, types or sends, and it reports only
// counts, times, the chat kind and method names: no ids and no message text.
export async function probeLoad(maxChats) {
  const out = { ran: false, loader: false, arity: null, chats: [], reason: null };
  try {
    if (window.location?.origin !== 'https://web.whatsapp.com') { out.reason = 'wrong_origin'; return out; }
    let collections = null;
    let loader = null;
    try { collections = window.require('WAWebCollections'); } catch { /* store missing */ }
    try { loader = window.require('WAWebChatLoadMessages')?.loadEarlierMsgs; } catch { loader = null; }
    out.loader = typeof loader === 'function';
    if (out.loader) out.arity = loader.length;
    const all = collections?.Chat?.getModelsArray?.() ?? collections?.Chat?.models;
    if (!Array.isArray(all)) { out.reason = 'no_chats'; return out; }
    let active = null;
    try { active = collections.Chat.getActive?.() ?? null; } catch { active = null; }
    const picked = all.filter(c => c && c !== active && c.msgs)
      .sort((a, b) => Number(b.t || 0) - Number(a.t || 0)).slice(0, maxChats || 3);
    const snap = chat => {
      let models = [];
      try { models = chat.msgs?.getModelsArray?.() ?? chat.msgs?.models ?? []; } catch { models = []; }
      if (!Array.isArray(models)) models = [];
      let min = Infinity;
      for (const m of models) { const t = Number(m?.t); if (Number.isFinite(t) && t > 0 && t * 1000 < min) min = t * 1000; }
      const state = {};
      try {
        const ls = chat.msgs?.msgLoadState;
        for (const key of ['noEarlierMsgs', 'isLoadingEarlierMsgs', 'contextLoaded', 'noLaterMsgs']) {
          const v = ls?.[key];
          state[key] = typeof v === 'boolean' ? v : null;
        }
        state.keys = ls && typeof ls === 'object' ? Object.keys(ls).slice(0, 20) : null;
      } catch { /* none */ }
      return { count: models.length, oldest: Number.isFinite(min) ? new Date(min).toISOString() : null, state };
    };
    const span = models => {
      let min = Infinity;
      for (const m of models) { const t = Number(m?.t); if (Number.isFinite(t) && t > 0 && t * 1000 < min) min = t * 1000; }
      return { count: models.length, oldest: Number.isFinite(min) ? new Date(min).toISOString() : null };
    };
    const methods = obj => {
      const names = new Set();
      try {
        for (let p = obj; p && p !== Object.prototype && names.size < 20; p = Object.getPrototypeOf(p)) {
          for (const name of Object.getOwnPropertyNames(p)) {
            try { if (/load|earlier/i.test(name) && typeof obj[name] === 'function') names.add(name); } catch { /* getter */ }
          }
        }
      } catch { /* none */ }
      return [...names].slice(0, 20);
    };
    for (const chat of picked) {
      let kind = 'other';
      try { kind = (chat.id?._serialized ?? '').split('@')[1] || 'other'; } catch { kind = 'other'; }
      const entry = { kind, before: snap(chat), attempts: [], chat_methods: methods(chat), msgs_methods: methods(chat.msgs) };
      if (out.loader) {
        // Shapes in order: { chat } (current), (chat, msgs) and (chat) (older builds). After the
        // first one that works, the same call runs once more: does a second call reach further back?
        const shapes = [['options', () => [{ chat }]], ['chat,msgs', () => [chat, chat.msgs]], ['chat', () => [chat]]];
        const attempt = async (label, args) => {
          let result = null;
          let error = null;
          let returned = null;
          try {
            const r = await loader(...args);
            result = Array.isArray(r) ? `array:${r.length}` : r === null ? 'null' : typeof r;
            if (Array.isArray(r)) returned = span(r);
          } catch (e) {
            try { error = String(e?.message ?? e).slice(0, 200); } catch { error = 'error'; }
          }
          const after = snap(chat);
          entry.attempts.push({ args: label, result, error, returned, after });
          return !error && ((returned?.count ?? 0) > 0 || after.count > entry.before.count);
        };
        for (const [label, args] of shapes) {
          if (await attempt(label, args())) { await attempt(`${label}#2`, args()); break; }
        }
      }
      out.chats.push(entry);
    }
    out.ran = true;
  } catch {
    out.reason = 'probe_failed';
  }
  return out;
}
