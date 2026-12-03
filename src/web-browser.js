import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const site = 'https://web.whatsapp.com';
export class ChatVerificationError extends Error {}

export function readActiveStore(readMessages = true, readUnread = false, lidHint = null) {
  const jid = value => {
    const id = typeof value === 'string' ? value : value?._serialized || value?.$1;
    return /^[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us)$/i.test(id ?? '')
      ? id.replace(/@s\.whatsapp\.net$/i, '@c.us') : null;
  };
  const modelsOf = collection => {
    const models = collection?.getModelsArray?.() ?? collection?.models;
    return Array.isArray(models) ? models : null;
  };
  const loaderPaths = {};
  let named;
  if (typeof window.require !== 'function') {
    loaderPaths['require.WAWebCollections'] = 'unavailable';
  } else {
    try {
      named = window.require('WAWebCollections');
    } catch {
      loaderPaths['require.WAWebCollections'] = 'failed';
    }
  }
  const namedPath = 'require.WAWebCollections';
  const chats = new Map();
  const unread = new Map();
  let unreadSource = null;
  let unresolvedUnread = 0;
  for (const [source, collection] of [
    [namedPath, named?.Chat ?? named?.WAWebChatCollection],
    ['window.Store.Chat', window.Store?.Chat],
    ['window.WAWebChatCollection', window.WAWebChatCollection],
  ]) {
    if (loaderPaths[source]) continue;
    const methods = ['getActive', 'getActiveChat'].filter(method => typeof collection?.[method] === 'function');
    const canList = typeof collection?.getModelsArray === 'function' || Array.isArray(collection?.models);
    if (!methods.length && !canList) {
      loaderPaths[source] = collection || source === namedPath ? 'incompatible' : 'unavailable';
      continue;
    }
    loaderPaths[source] = 'loaded';
    const activeModels = new Map();
    const add = active => {
      const id = jid(active?.id);
      if (id) activeModels.set(id, { active, source });
    };
    try {
      const models = canList && (readUnread || !methods.length) ? modelsOf(collection) : null;
      if (readUnread && models && !unreadSource) {
        unreadSource = source;
        for (const model of models) {
          if (!(model?.unreadCount > 0 || model?.unreadCount === -1)) continue;
          const id = jid(model.id);
          if (id) unread.set(id, model.unreadCount);
          else unresolvedUnread++;
        }
      }
      if (!readUnread) {
        for (const method of methods) {
          try { add(collection[method]()); } catch { /* Try other readers. */ }
        }
        for (const model of models ?? (activeModels.size ? [] : modelsOf(collection)) ?? []) {
          if (model?.active === true) add(model);
        }
      }
    } catch {
      // Keep other paths available when a page collection cannot be read.
    }
    for (const [id, entry] of activeModels) {
      if (!chats.has(id)) chats.set(id, entry);
    }
  }
  const result = { exposed: Object.values(loaderPaths).includes('loaded'), loaderPaths,
    moduleRegistryPresent: typeof window.__d === 'function', chat: null, activeSource: null,
    messages: [], conflict: chats.size > 1 };
  if (readUnread) return { ...result, unreadSource, unresolvedUnread,
    unread: [...unread].map(([id, count]) => ({ id, count })) };
  const [[chat, { active, source: activeSource }] = [null, {}]] = chats;
  const lid = lidHint ?? chat;
  let contactAlias = null;
  if (lid?.endsWith('@lid') && !result.conflict) {
    try {
      const contact = named?.Contact?.get?.(lid) ??
        (chat === lid && active?.id ? named?.Contact?.get?.(active.id) : null);
      const publicPn = jid(contact?.phoneNumber);
      const internalPn = jid(contact?.__x_phoneNumber);
      const isPn = value => /^[1-9]\d{5,14}@c\.us$/.test(value ?? '');
      const pn = isPn(publicPn) ? publicPn : isPn(internalPn) ? internalPn : null;
      const contactId = jid(contact?.id);
      if (pn && (!contactId || contactId === lid || contactId === pn) &&
        !(isPn(publicPn) && isPn(internalPn) && publicPn !== internalPn)) {
        const field = pn === publicPn ? 'phoneNumber' : '__x_phoneNumber';
        contactAlias = { lid, pn, source: `WAWebCollections.Contact.${field}` };
      }
    } catch {
      // A lookup failure provides no owner identity evidence.
    }
  }
  if (chats.size !== 1) return { ...result, contactAlias };
  let models = [];
  if (readMessages || chat.endsWith('@g.us')) {
    try {
      models = modelsOf(active.msgs)?.slice(-100) ?? [];
      if (!models.length) {
        const lastKey = active.lastReceivedKey;
        const lookup = lastKey?._serialized || lastKey?.$1;
        const message = typeof lookup === 'string' && named?.Msg?.get?.(lookup);
        if (message) models = [message];
      }
    } catch {
      // Keep identity evidence even if the exposed message collection is incompatible.
    }
  }
  const group = chat.endsWith('@g.us');
  const groupName = group ? active.formattedTitle ?? active.name ?? null : null;
  const ownIds = new Set();
  if (group) {
    try {
      const me = window.require('WAWebUserPrefsMeUser');
      for (const id of [me?.getMaybeMePnUser?.(), me?.getMaybeMeLidUser?.()].map(jid).filter(Boolean)) ownIds.add(id);
    } catch {
      // This build does not expose the logged-in account IDs.
    }
  }
  const messages = models.flatMap(model => {
    const key = model?.id;
    const id = key?.id;
    const outgoing = key?.fromMe;
    if (jid(key?.remote) !== chat || typeof outgoing !== 'boolean' || typeof id !== 'string' || !/^[a-z0-9_.:@-]+$/i.test(id)) return [];
    const text = typeof model.body === 'string' && model.type === 'chat' ? model.body : null;
    const mediaType = ['image', 'video', 'audio', 'document', 'ptt'].includes(model.type) ? model.type : null;
    const senderId = group ? jid(key.participant ?? model.author) : outgoing ? null : chat;
    let senderName = null;
    let senderPhone = null;
    if (group) {
      if (/^[1-9]\d{5,14}@c\.us$/.test(senderId ?? '')) senderPhone = senderId.split('@')[0];
      try {
        const contact = senderId && named?.Contact?.get?.(senderId);
        const fields = [jid(contact?.phoneNumber), jid(contact?.__x_phoneNumber)].filter(Boolean);
        if (senderId?.endsWith('@lid') && fields.length && fields.every(field => field === fields[0]) &&
          /^[1-9]\d{5,14}@c\.us$/.test(fields[0]) && (!jid(contact?.id) || jid(contact.id) === senderId)) {
          senderPhone = fields[0].split('@')[0];
        }
        senderName = contact?.name ?? contact?.pushname ?? model.notifyName ?? null;
      } catch {
        // Display metadata is optional.
      }
    }
    const quote = jid(model.quotedParticipant ?? model.quotedMsg?.id?.participant);
    return [{ id, chat, outgoing, text, senderId, senderName, timestamp: Number.isFinite(model.t) && model.t > 0 && model.t < 253402300800
      ? new Date(model.t * 1000).toISOString() : null, mediaType,
      caption: mediaType && typeof model.caption === 'string' ? model.caption : null,
      ...(group ? { senderPhone, groupName,
        mentionedMe: ownIds.size ? Array.isArray(model.mentionedJidList) && model.mentionedJidList.some(value => ownIds.has(jid(value))) : null,
        quotesMe: ownIds.size ? ownIds.has(quote) : null } : {}) }];
  });
  return { ...result, chat, activeSource, messages, contactAlias, groupName };
}

function normalizeComposerText(text) {
  return text.replace(/\r\n?/g, '\n').replace(/[\u200b\ufeff]/g, '').trim();
}

function replyControls(main) {
  const composers = main?.querySelectorAll('footer [contenteditable="true"][role="textbox"]');
  const composer = composers?.length === 1 ? composers[0] : null;
  const controls = [...(composer?.closest('footer')?.querySelectorAll('button, [role="button"]') ?? [])];
  const label = button => button.getAttribute('aria-label')?.trim().toLowerCase();
  const visible = button => button.getClientRects().length > 0 && !button.closest('[hidden], [aria-hidden="true"]');
  const candidates = controls.filter(visible).flatMap(button => {
    if (['send', 'שלח'].includes(label(button))) return [{ button, source: 'aria-label' }];
    const marker = '[data-icon="send"], [data-testid="send"], [data-testid="compose-btn-send"]';
    if (button.matches(marker) || button.querySelector(marker)) return [{ button, source: 'send-marker' }];
    return [];
  });
  const { button, source } = candidates.length === 1 ? candidates[0] : {};
  const sendEnabled = !!button && !button.matches(':disabled') && !button.closest('[aria-disabled="true"], [inert]');
  const voiceVisible = controls.some(button => visible(button) && ['voice message', 'הודעה קולית'].includes(label(button)));
  return { composer, button, source: source ?? null, sendEnabled, voiceVisible };
}

export function readPage(contactAction = null, options = {}, readStore = () => ({}),
  controls = () => ({}), normalizeText = text => text.trim()) {
  if (location.origin !== 'https://web.whatsapp.com') return null;
  const navigationHint = new URLSearchParams(location.search ?? '').has('phone') || !!location.hash;
  const selectedRow = document.querySelector('#pane-side [aria-selected="true"], #pane-side [aria-current="true"]');
  const navigation = window.__waBridgeRowNavigation;
  const main = document.querySelector('#main') ??
    document.querySelector('[data-testid="conversation-panel-wrapper"], [data-testid="conversation-panel"]');
  if (!main) {
    if (contactAction) return false;
    const store = readStore();
    return { idFormat: 'none', renderedBubbles: 0, storeAvailable: !!store.exposed, navigationHint,
      storeLoaderPaths: store.loaderPaths, storeActiveSource: store.activeSource, moduleRegistryPresent: store.moduleRegistryPresent,
      navigationConfirmed: false,
      identityEvidence: { activeStore: !!store.chat }, identitySource: store.chat ? 'active_store' : null,
      messageSource: store.messages?.length ? 'active_store' : null, chat: store.contactAlias?.pn ?? store.chat,
      contactAlias: store.contactAlias, messages: (store.messages ?? []).map(message => store.contactAlias
        ? { ...message, chat: store.contactAlias.pn, senderId: message.outgoing ? null : store.contactAlias.pn } : message) };
  }
  const header = main.querySelector('header');
  const idAttributes = ['data-id', 'data-message-id', 'data-msg-id'];
  const bubbleSelector = '.message-in, .message-out, [data-testid="msg-container"]';
  const messageSelector = '[data-id], [data-message-id], [data-msg-id], .message-in[id], .message-out[id], [data-testid="msg-container"][id]';
  const nodeId = node => idAttributes.map(field => node?.getAttribute(field)).find(Boolean) || node?.getAttribute('id');
  const evidence = element => [element?.getAttribute('data-chat-id'), element?.getAttribute('data-jid'),
    element?.getAttribute('data-group-id')].filter(value => /^[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us)$/i.test(value || ''));
  const phone = value => {
    const cleaned = (value || '').trim().replace(/^tel:/i, '');
    return /^\+?[1-9][\d ().-]{5,24}$/.test(cleaned) && /^[1-9]\d{5,14}$/.test(cleaned.replace(/\D/g, ''))
      ? cleaned.replace(/\D/g, '') + '@c.us' : null;
  };
  const drawer = document.querySelector('[data-testid="contact-info-drawer"], [data-testid="group-info-drawer"], [data-testid="contact-info"], [data-testid="group-info"], section[aria-label="Contact info"], section[aria-label="Group info"]') ||
    [...document.querySelectorAll('[role="dialog"], [data-testid="drawer-right"]')].find(node =>
      /^(?:Contact info|Group info|פרטי איש הקשר|פרטי הקבוצה)$/i.test(node.querySelector('header h1, header h2, [data-testid="drawer-title"]')?.innerText?.trim() || ''));
  const drawerTitle = drawer?.querySelector('header h1, header h2, [data-testid="drawer-title"]')?.innerText?.trim();
  const groupDrawer = drawer?.matches('[data-testid="group-info-drawer"], [data-testid="group-info"], section[aria-label="Group info"]') ||
    /^(?:Group info|פרטי הקבוצה)$/i.test(drawerTitle || '');
  const directDrawer = drawer?.matches('[data-testid="contact-info-drawer"], [data-testid="contact-info"], section[aria-label="Contact info"]') ||
    /^(?:Contact info|פרטי איש הקשר)$/i.test(drawerTitle || '');
  const opened = window.__waBridgeDrawer;
  const contactDrawer = opened?.header === header && opened?.main === main &&
    opened?.anchor?.isConnected && main.contains(opened.anchor) &&
    nodeId(opened.anchor) === opened.anchorId && opened.headerText === header?.innerText &&
    (!opened.selectedRow || opened.selectedRow === selectedRow) ? drawer : null;
  const phones = source => {
    if (!source) return [];
    const fields = source.querySelectorAll('a[href^="tel:"], [data-phone-number], [data-testid="contact-phone-number"], [data-testid="phone-number"], [itemprop="telephone"]');
    const numbers = [...fields].map(field => phone(field.getAttribute('href') || field.getAttribute('data-phone-number') || field.innerText));
    if (source === contactDrawer) {
      for (const label of source.querySelectorAll('span, label, dt')) {
        if (/^(?:Phone(?: number)?|Mobile(?: number)?|טלפון|מספר טלפון)$/i.test(label.innerText?.trim() || '')) {
          numbers.push(phone(label.nextElementSibling?.innerText || label.parentElement?.nextElementSibling?.innerText));
        }
      }
    }
    return numbers.filter(Boolean);
  };
  if (contactAction === 'open') {
    if (drawer || !header) return false;
    const control = header.querySelector('[data-testid="conversation-info-header"], [data-testid="conversation-header-title"], [data-testid="conversation-header"] [role="button"]') ||
      header.querySelector('[data-testid="conversation-info-header-chat-title"], [aria-label="Contact info"], [aria-label="Group info"], span[title]');
    if (!control) return false;
    const opener = control.closest('button,[role="button"]') ?? control;
    if (!header.contains(opener)) return false;
    const anchor = Array.from(main.querySelectorAll(messageSelector)).at(-1) ??
      main.querySelector(bubbleSelector) ?? header;
    window.__waBridgeDrawer = { header, main, headerText: header.innerText, selectedRow, anchor, anchorId: nodeId(anchor) };
    opener.click();
    return true;
  }
  if (contactAction === 'close') {
    if (!contactDrawer) return false;
    delete window.__waBridgeDrawer;
    const control = contactDrawer.querySelector('[data-testid="btn-close-drawer"], [data-icon="x"], [aria-label="Close"]');
    const button = control?.closest('button,[role="button"]');
    if (!button || !contactDrawer.contains(button)) return false;
    button.click();
    return true;
  }
  const normalize = id => id.replace(/@s\.whatsapp\.net$/i, '@c.us');
  const messages = Array.from(main.querySelectorAll(messageSelector)).slice(-100).flatMap(node => {
    const id = nodeId(node);
    const parts = /^(true|false)_([a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us))_(.+)$/i.exec(id);
    if (!/^[a-z0-9_.:@-]+$/i.test(id || '')) return [];
    const bubble = node.closest('.message-in,.message-out') || node.querySelector('.message-in,.message-out') ||
      (node.querySelector('[data-testid="msg-container"]') ? node : null);
    if (!bubble) return [];
    const outgoing = bubble.classList.contains('message-out') ? true : bubble.classList.contains('message-in') ? false : null;
    if (outgoing === null || (parts && outgoing !== (parts[1] === 'true'))) return [];
    const quoteSelector = '[data-testid="quoted-message"], [data-testid="quoted-message-preview"], [data-testid="quoted-msg"]';
    const text = [...(bubble.querySelectorAll?.('.selectable-text.copyable-text,.selectable-text,[data-testid="msg-text"]') ?? [])]
      .find(item => !item.closest(quoteSelector))?.innerText;
    const declaredSender = node.getAttribute('data-sender-jid') || bubble.getAttribute('data-sender-jid');
    const actor = parts?.[3].split('_').at(-1);
    const author = bubble.querySelector('[data-testid="message-author"], [data-testid="author"]');
    const authorNumber = author?.getAttribute('data-phone-number') ||
      author?.querySelector('a[href^="tel:"]')?.getAttribute('href');
    const senderId = [declaredSender, actor, phone(authorNumber)].find(value =>
      /^[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid)$/i.test(value || '')) ?? null;
    const details = bubble.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text');
    const senderName = details?.match(/^\[[^\]]+\]\s*(.*?):\s*$/)?.[1] ?? null;
    const media = [...(bubble.querySelectorAll?.('video, audio, img, [data-testid="document-thumb"]') ?? [])]
      .find(item => !item.closest(`${quoteSelector}, .selectable-text`));
    const mediaType = media?.matches('video') ? 'video' : media?.matches('audio') ? 'audio'
      : media?.matches('img') ? 'image' : media ? 'document' : null;
    const timestamp = bubble.querySelector('time[datetime]')?.getAttribute('datetime') ?? null;
    return [{ node, id, chat: parts ? normalize(parts[2]) : null, outgoing, text: text ?? null,
      senderId, senderName, timestamp, mediaType, caption: mediaType ? text ?? null : null }];
  });
  const distinct = values => [...new Set(values.map(normalize))];
  const groups = distinct([...evidence(header), ...evidence(contactDrawer)].filter(id => id.endsWith('@g.us')));
  const directPhones = distinct([...phones(header), ...(!groupDrawer && directDrawer ? phones(contactDrawer) : []),
    ...evidence(header).filter(id => /^\d+@(?:c\.us|s\.whatsapp\.net)$/.test(id))]);
  const headerIds = distinct([...evidence(header), ...evidence(contactDrawer)]);
  const bubbleChats = distinct(messages.map(message => message.chat).filter(Boolean));
  const idFormat = messages.length === 0 ? 'none' : messages.every(message => message.chat) ? 'prefixed'
    : messages.some(message => message.chat) ? 'mixed' : 'bare';
  const renderedLids = distinct([...headerIds, ...bubbleChats].filter(id => id.endsWith('@lid')));
  const store = readStore(!messages.length || [...groups, ...bubbleChats].some(id => id.endsWith('@g.us')), false, renderedLids.length === 1 ? renderedLids[0] : null);
  const selectedNavigation = !!navigation && !!selectedRow &&
    selectedRow.closest('[role="row"], [data-testid="cell-frame-container"]') === navigation.row;
  const viewChanged = !!navigation &&
    (main !== navigation.main || (!!navigation.header &&
      (header !== navigation.header || header?.innerText !== navigation.headerText) &&
      !!navigation.anchor && !navigation.anchor.isConnected));
  const structure = { idFormat, contactOpen: !!drawer, renderedBubbles: main.querySelectorAll(bubbleSelector).length,
    renderedMessageIds: messages.length,
    navigationConfirmed: viewChanged && (!selectedRow || selectedNavigation),
    storeAvailable: !!store.exposed, navigationHint,
    storeLoaderPaths: store.loaderPaths, storeActiveSource: store.activeSource, moduleRegistryPresent: store.moduleRegistryPresent,
    identityEvidence: { contactInfo: !!(evidence(contactDrawer).length ||
      (!groupDrawer && directDrawer && phones(contactDrawer).length)), header: !!(phones(header).length || evidence(header).length),
      renderedMessageId: bubbleChats.length === 1, activeStore: !!store.chat }, identitySource: null };
  if (options.readOnly) {
    const { composer, source, sendEnabled, voiceVisible } = controls(main);
    structure.replyControls = { composerFound: !!composer, composerEmpty: composer ? !normalizeText(composer.innerText) : null,
      sendButtonSource: source ?? null, sendButtonEnabled: !!sendEnabled, voiceMessageVisible: !!voiceVisible };
  }
  if (groupDrawer && !groups.length && !bubbleChats.some(id => id.endsWith('@g.us')) && !store.chat?.endsWith('@g.us')) return structure;
  if (groups.length > 1 || directPhones.length > 1 || bubbleChats.length > 1 ||
    (groups.length && directPhones.length)) return structure;
  const remembered = window.__waBridgeVerifiedChat;
  const anchorStillPresent = remembered?.header === header && remembered?.main === main &&
    remembered?.anchor?.isConnected && main.contains(remembered.anchor) &&
    nodeId(remembered.anchor) === remembered.anchorId &&
    (!remembered.selectedRow || remembered.selectedRow === selectedRow) &&
    remembered?.headerText === header?.innerText;
  const sessionChat = anchorStillPresent ? remembered.chat : null;
  structure.lastVerifiedSource = anchorStillPresent ? remembered.identitySource ?? null : null;
  const structured = groups[0] ?? directPhones[0] ?? headerIds[0];
  const lids = distinct([...renderedLids, ...[store.chat].filter(id => id?.endsWith('@lid'))]);
  if (lids.length > 1 || (lids.length && (groupDrawer || groups.length))) return structure;
  const [lid] = lids;
  const alias = store.contactAlias?.lid === lid ? store.contactAlias : null;
  const chat = alias?.pn ?? lid ?? structured ?? bubbleChats[0] ?? store.chat ?? (options.fresh ? null : sessionChat);
  const conflicting = [...directPhones, ...headerIds, ...bubbleChats, store.chat].filter(Boolean).some(id =>
    id !== chat && id !== lid && !(!alias && lid && id.endsWith('@c.us')));
  if (!chat || conflicting || store.conflict) return structure;
  const identitySource = structured && (structured === chat || structured === lid)
    ? evidence(header).map(normalize).includes(structured) || phones(header).includes(structured) ? 'header' : 'contact_info'
    : bubbleChats[0] ? 'renderer_id' : store.chat ? 'active_store' : 'verified_view';
  const groupName = chat.endsWith('@g.us') ? store.groupName ??
    header?.querySelector?.('[data-testid="conversation-info-header-chat-title"]')?.innerText ?? null : null;
  const groupModels = new Map((store.chat === chat && chat.endsWith('@g.us') ? store.messages : [])
    .map(message => [message.id, message]));
  const enrich = message => {
    if (!chat.endsWith('@g.us')) return {};
    const bare = message.id.replace(/^(?:true|false)_[^_]+_/, '').replace(/_[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid)$/i, '');
    const match = groupModels.get(bare);
    if (match && match.outgoing === message.outgoing && (!message.senderId || !match.senderId || message.senderId === match.senderId)) {
      return { ...match, id: message.id, senderName: match.senderName ?? message.senderName, text: match.text ?? message.text };
    }
    return { groupName, senderPhone: /^[1-9]\d{5,14}@c\.us$/.test(message.senderId ?? '') ? message.senderId.split('@')[0] : null,
      mentionedMe: null, quotesMe: null };
  };
  const fromStore = !messages.length && (store.chat === chat || store.chat === lid) && store.messages?.length > 0;
  const marker = options.token ?? (anchorStillPresent && remembered.chat === chat ? remembered.token : null);
  const viewAnchor = messages.at(-1)?.node ?? header;
  if (options.token && header && viewAnchor && !options.readOnly) {
    window.__waBridgeVerifiedChat = {
      chat, header, main, selectedRow, anchor: viewAnchor, headerText: header.innerText, token: options.token,
      anchorId: nodeId(viewAnchor), identitySource, storeChat: store.chat ?? null,
    };
  }
  return {
    ...structure, chat, token: marker, identitySource, contactAlias: alias, groupName,
    messageSource: fromStore ? 'active_store' : messages.length ? 'renderer' : null,
    messages: fromStore ? store.messages.map(message => ({
      ...message, chat, senderId: !message.outgoing && !chat.endsWith('@g.us') ? chat : message.senderId,
    })) : messages.map(({ node, ...message }) => {
      const context = enrich(message);
      return { ...message, ...context, chat,
        senderId: !message.outgoing && !chat.endsWith('@g.us') ? chat : message.senderId ?? context.senderId ?? null };
    }),
  };
}

function readChatList(chatToOpen = null) {
  if (location.origin !== 'https://web.whatsapp.com') return null;
  const pane = document.querySelector('#pane-side');
  if (!pane) return { fault: document.querySelector('canvas[data-ref], [data-testid="qrcode"], [data-ref] canvas') ? 'logged_out' : 'missing_chat_list' };
  const list = [...pane.querySelectorAll('[role="row"], [data-testid="cell-frame-container"]')];
  const entries = new Map();
  let unverified = 0;
  for (const element of list) {
    if (element.closest('[role="row"]') && element.getAttribute('role') !== 'row') continue;
    const ids = new Set();
    for (const node of [element, ...element.querySelectorAll('[data-id], [data-jid], [data-chat-id]')]) {
      for (const field of ['data-id', 'data-jid', 'data-chat-id']) {
        const value = node.getAttribute(field);
        if (/^[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us)$/i.test(value || '')) ids.add(value);
        if (field === 'data-id') {
          const messageChat = /^(?:true|false)_([a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us))_/i.exec(value || '')?.[1];
          if (messageChat) ids.add(messageChat);
        }
      }
    }
    if (ids.size > 1) { unverified++; continue; }
    const status = element.querySelector('[data-testid="last-msg-status"]') ??
      element.querySelector('[data-testid="cell-frame-secondary"]');
    const outgoingIcon = status?.querySelector('[data-icon*="check"], [data-icon*="clock"]') ||
      [...(status?.querySelectorAll('svg title') ?? [])].some(node => /^(?:wds-ic-(?:read|check|delivered|sent|clock)|msg-|status-(?:check|time|read))/i.test(node.textContent || ''));
    const title = element.querySelector('[data-testid="cell-frame-title"] [title], [data-testid="cell-frame-title"][title], span[title]');
    const titleText = title?.getAttribute('title')?.trim() ?? '';
    const [identity] = [...ids].map(value => value.replace(/@s\.whatsapp\.net$/i, '@c.us'));
    if (!identity) unverified++;
    if (!identity && !titleText) continue;
    const id = identity ?? `hint:${titleText}`;
    let unread = 0;
    for (const label of [element, ...element.querySelectorAll('[aria-label]')]) {
      const value = label.getAttribute('aria-label');
      if (/unread|שלא נקרא/i.test(value || '')) unread = Math.max(unread, Number(value.match(/\d+/)?.[0] ?? 1));
    }
    const badge = element.querySelector('[data-testid="icon-unread-count"], [data-testid="unread-count"]');
    if (badge) unread = Math.max(unread, Number(badge.innerText?.match(/\d+/)?.[0] ?? 1));
    if (entries.has(id)) { entries.set(id, null); continue; }
    entries.set(id, { element, row: {
      id, chat: identity ?? null, title: titleText,
      active: element.matches('[aria-selected="true"], [aria-current="true"]') ||
        !!element.querySelector('[aria-selected="true"], [aria-current="true"]'),
      unread, preview: status?.getAttribute('title') || status?.innerText || '',
      time: element.querySelector('[data-testid="chat-list-timestamp"]')?.innerText ?? '',
      outgoing: !!outgoingIcon || /^(?:You|את\/ה)\s*:/i.test(status?.innerText || ''),
    } });
  }
  if (chatToOpen !== null) {
    const match = entries.get(chatToOpen);
    if (!match) return false;
    const row = match.element.querySelector('[role="gridcell"], [data-testid="cell-frame-container"]') ?? match.element;
    if (readChatList.beforeClick) readChatList.beforeClick(match.element);
    row.click();
    return true;
  }
  return { rows: [...entries.values()].filter(Boolean).map(entry => entry.row),
    rowCount: list.filter(element => !element.closest('[role="row"]') || element.getAttribute('role') === 'row').length, unverified };
}

export async function targets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2000), redirect: 'error',
  });
  if (!response.ok) throw new Error('Chrome debugging endpoint is unavailable.');
  return (await response.json()).filter(target => {
    try {
      const page = new URL(target.url);
      const socket = new URL(target.webSocketDebuggerUrl);
      return target.type === 'page' && page.origin === site &&
        socket.origin === `ws://127.0.0.1:${port}` && socket.pathname.startsWith('/devtools/page/');
    } catch {
      return false;
    }
  });
}

export function watchSocket() {
  const unavailable = { socketState: 'UNKNOWN', stalled: false, reconnect: null, attemptAt: null };
  if (location.origin !== 'https://web.whatsapp.com') return unavailable;
  let socket;
  let state;
  try {
    socket = window.require?.('WAWebSocketModel')?.Socket;
    state = socket?.state;
  } catch {
    // A missing module is not evidence of a disconnected socket.
  }
  if (typeof state !== 'string' || !/^[A-Z][A-Z_]{0,31}$/.test(state)) {
    const monitor = window.__waBridgeSocketWatch;
    if (monitor) {
      monitor.since = null;
      monitor.reconnectSince = null;
      monitor.reconnect = null;
    }
    return unavailable;
  }
  const now = performance.now();
  const monitor = window.__waBridgeSocketWatch ??= {
    socket: null, since: null, reconnectSince: null, lastAttempt: -Infinity, reconnect: null,
  };
  if (monitor.socket !== socket || state === 'CONNECTED') {
    monitor.socket = socket;
    monitor.since = null;
    monitor.reconnectSince = null;
    monitor.reconnect = null;
  }
  if (state === 'CONNECTED') return { ...unavailable, socketState: state };
  monitor.since ??= now;
  const stalled = now - monitor.since >= 10_000;
  const status = { ...unavailable, socketState: state, stalled };
  const canResume = ['OPENING', 'TIMEOUT', 'DISCONNECTED'].includes(state) && !!document.querySelector('#pane-side');
  monitor.reconnectSince = canResume ? monitor.reconnectSince ?? now : null;
  if (!stalled) return status;
  if (!canResume) return { ...status, reconnect: 'manual' };
  if (navigator.onLine === false) return { ...status, reconnect: 'offline' };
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
    // Let WhatsApp own the async reconnect loop. The next poll observes its state.
    Promise.resolve(reconnect.call(target)).catch(() => {
      if (monitor.lastAttempt === now && monitor.reconnect === 'requested') monitor.reconnect = 'failed';
    });
  } catch {
    monitor.reconnect = 'failed';
  }
  return { ...status, reconnect: monitor.reconnect, attemptAt: new Date().toISOString() };
}

export async function withPage(target, work, { activate = false } = {}) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const signal = AbortSignal.timeout(2500);
  // EventTarget's error events aren't handled by events.once when waiting for open.
  const connectionFailed = new AbortController();
  const failed = () => connectionFailed.abort();
  socket.addEventListener('error', failed);
  socket.addEventListener('close', failed);
  let requestId = 0;
  try {
    if (socket.readyState !== WebSocket.OPEN) {
      await once(socket, 'open', { signal: AbortSignal.any([signal, connectionFailed.signal]) });
    }
    async function call(method, params = {}) {
      const id = ++requestId;
      const deadline = AbortSignal.timeout(2000);
      return new Promise((resolve, reject) => {
        const cancel = () => {
          cleanup();
          reject(new Error('Chrome connection closed or timed out.'));
        };
        const message = (event) => {
          let response;
          try { response = JSON.parse(event.data); } catch { return; }
          if (response.id !== id) return;
          cleanup();
          if (response.error || response.result?.exceptionDetails) reject(new Error('Chrome could not complete the operation.'));
          else resolve(response.result);
        };
        function cleanup() {
          socket.removeEventListener('message', message);
          deadline.removeEventListener('abort', cancel);
          connectionFailed.signal.removeEventListener('abort', cancel);
        }
        if (connectionFailed.signal.aborted || socket.readyState !== WebSocket.OPEN) return cancel();
        socket.addEventListener('message', message);
        deadline.addEventListener('abort', cancel);
        connectionFailed.signal.addEventListener('abort', cancel);
        try { socket.send(JSON.stringify({ id, method, params })); } catch { cancel(); }
      });
    }
    if (activate) {
      await Promise.allSettled([
        call('Emulation.setFocusEmulationEnabled', { enabled: true }),
        call('Page.setWebLifecycleState', { state: 'active' }),
      ]);
    }
    const evaluate = async (expression) => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
    const socketHealth = () => evaluate(`(${watchSocket.toString()})()`);
    const dom = (action, options) => evaluate(`(${readPage.toString()})(${JSON.stringify(action)}, ${JSON.stringify(options)},
      ${readActiveStore.toString()}, ${replyControls.toString()}, ${normalizeComposerText.toString()})`);
    const unreadChats = () => evaluate(`location.origin === ${JSON.stringify(site)}
      ? (${readActiveStore.toString()})(false, true) : null`);
    const chatList = (chat = null) => evaluate(`(() => {
      const scan = ${readChatList.toString()};
      scan.beforeClick = (row) => {
        const main = document.querySelector('#main, [data-testid="conversation-panel-wrapper"], [data-testid="conversation-panel"]');
        const header = main?.querySelector('header');
        window.__waBridgeRowNavigation = {
          row, main, header, headerText: header?.innerText,
          anchor: main?.querySelector('.message-in, .message-out, [data-testid="msg-container"]'),
          selectedRow: document.querySelector('#pane-side [aria-selected="true"], #pane-side [aria-current="true"]'),
        };
        delete window.__waBridgeVerifiedChat;
        delete window.__waBridgeDrawer;
      };
      return scan(${JSON.stringify(chat)});
    })()`);
    async function snapshot({ fresh = false, readOnly = false } = {}) {
      const initial = await dom(null, { fresh, readOnly, token: fresh && !readOnly ? randomUUID() : undefined });
      if (readOnly || !initial || initial.chat || initial.contactOpen) return initial;
      if (!await dom('open')) return initial;
      try {
        const deadline = performance.now() + 1200;
        while (performance.now() < deadline) {
          const result = await dom(null, { fresh: true, token: randomUUID() });
          if (result?.chat) return result;
          await delay(100);
        }
        return initial;
      } finally {
        await dom('close');
      }
    }
    const openPhone = (number) => {
      if (!/^[1-9]\d{5,14}$/.test(number)) return false;
      return call('Page.navigate', { url: `${site}/send?phone=${number}` }).then(result => !result.errorText);
    };
    return await work({ call, evaluate, snapshot, chatList, openPhone, unreadChats, socketHealth });
  } finally {
    socket.close();
  }
}

export function sendReply(page, incoming, text, markSending, deadline = Infinity) {
  return sendVerifiedMessage(page, incoming.chat, text, markSending, { incomingId: incoming.id, deadline });
}

export async function sendVerifiedMessage(page, chat, text, markSending, { incomingId = null, deadline = Infinity } = {}) {
  const expected = JSON.stringify(incomingId);
  const draft = normalizeComposerText(text);
  if (!draft) return 'blocked';
  let before = await page.snapshot({ fresh: true });
  if (before?.chat !== chat || (incomingId && !before.messages.some(message => message.id === incomingId && !message.outgoing))) {
    throw new ChatVerificationError('The original incoming message must be visible in the verified chat.');
  }
  if ((before.idFormat || !incomingId) && !before.token) throw new ChatVerificationError('Could not bind verified identity to this browser view.');
  const previous = new Set(before.messages.map(message => message.id));
  const inspect = (action) => `(() => {
    if (location.origin !== 'https://web.whatsapp.com') return null;
    const main = document.querySelector('#main') ??
      document.querySelector('[data-testid="conversation-panel-wrapper"], [data-testid="conversation-panel"]');
    if (!main) return null;
    const header = main.querySelector('header');
    const headerChat = header?.getAttribute('data-chat-id') || header?.getAttribute('data-jid');
    const alias = ${JSON.stringify(before.contactAlias ?? null)};
    if (headerChat && headerChat.replace(/@s\\.whatsapp\\.net$/i, '@c.us') !== ${JSON.stringify(chat)} &&
      headerChat !== alias?.lid) return null;
    const token = ${JSON.stringify(before.token ?? null)};
    const nodeId = node => node?.getAttribute('data-id') || node?.getAttribute('data-message-id') ||
      node?.getAttribute('data-msg-id') || node?.getAttribute('id');
    if (token) {
      const verified = window.__waBridgeVerifiedChat;
      const selectedRow = document.querySelector('#pane-side [aria-selected="true"], #pane-side [aria-current="true"]');
      if (verified?.token !== token || verified.header !== header || verified.main !== main ||
        !verified.anchor?.isConnected || !main.contains(verified.anchor) ||
        nodeId(verified.anchor) !== verified.anchorId ||
        (verified.selectedRow && verified.selectedRow !== selectedRow) ||
        verified.chat !== ${JSON.stringify(chat)}) return null;
      const current = (${readPage.toString()})(null, { fresh: true, readOnly: true }, ${readActiveStore.toString()});
      if (current?.chat !== ${JSON.stringify(chat)}) return null;
      if (!${expected} && !['renderer_id', 'header', 'active_store'].includes(current.identitySource)) return null;
    }
    const message = Array.from(main.querySelectorAll('[data-id], [data-message-id], [data-msg-id], .message-in[id]')).find(node =>
      nodeId(node) === ${expected} && (node.closest('.message-in') || node.querySelector('.message-in')));
    const storeChat = window.__waBridgeVerifiedChat?.storeChat;
    const store = (storeChat || alias) && (${readActiveStore.toString()})(!!storeChat, false, alias?.lid);
    if ((storeChat && store.chat !== storeChat) || (alias && store.contactAlias?.pn !== alias.pn)) return null;
    const storeMessage = store && store.chat === storeChat && store.messages.some(message => message.id === ${expected} && !message.outgoing);
    if (${expected} && !message && !storeMessage) return null;
    const { composer, button, sendEnabled } = (${replyControls.toString()})(main);
    if (!composer) return false;
    const normalize = ${normalizeComposerText.toString()};
    const ready = () => Date.now() < ${deadline} && sendEnabled && normalize(composer.innerText) === ${JSON.stringify(draft)};
    ${action}
  })()`;
  const inserted = await page.evaluate(inspect(`
    if (Date.now() >= ${deadline} || normalize(composer.innerText)) return false;
    composer.focus();
    if (document.activeElement !== composer || !composer.isConnected || (message && !message.isConnected)) return false;
    document.execCommand('insertText', false, ${JSON.stringify(text)});
    return normalize(composer.innerText) === ${JSON.stringify(draft)};
  `));
  if (inserted === null) throw new ChatVerificationError('Chat verification expired before typing.');
  if (!inserted) return 'blocked';
  let clicked = false;
  let clickUncertain = false;
  try {
    if (before.contactAlias || before.idFormat === 'bare' || before.idFormat === 'mixed' || before.messageSource === 'active_store') {
      const lid = before.contactAlias?.lid;
      const refreshed = await page.snapshot({ fresh: true });
      if (refreshed?.chat !== chat || !refreshed.token || (lid && refreshed.contactAlias?.lid !== lid)) {
        throw new ChatVerificationError('Chat identity changed before sending.');
      }
      before = refreshed;
    }
    const readyBy = Math.min(deadline, Date.now() + 1500);
    while (true) {
      const ready = await page.evaluate(inspect('return ready();'));
      if (ready === null) throw new ChatVerificationError('Chat identity changed before sending.');
      if (ready) break;
      if (Date.now() >= readyBy) return 'blocked';
      await delay(75);
    }
    markSending();
    clickUncertain = true;
    clicked = await page.evaluate(inspect(`
      if (!ready()) return false;
      button.click();
      return true;
    `));
    clickUncertain = false;
    if (clicked === null) return 'held';
    if (!clicked) return 'blocked';
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const latest = await page.snapshot();
      if (latest?.chat !== chat) break;
      if (before.messageSource && latest.messageSource !== before.messageSource) continue;
      if (latest.messages.some(message => message.outgoing && !previous.has(message.id) &&
        typeof message.text === 'string' && normalizeComposerText(message.text) === draft)) return 'sent';
    }
    return 'unknown';
  } finally {
    if (!clicked && !clickUncertain) {
      await page.evaluate(inspect(`
        if (document.activeElement !== composer || normalize(composer.innerText) !== ${JSON.stringify(draft)}) return false;
        const selection = window.getSelection();
        if (!selection) return false;
        const range = document.createRange();
        range.selectNodeContents(composer);
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('delete');
        return !normalize(composer.innerText);
      `)).catch(() => {});
    }
  }
}
