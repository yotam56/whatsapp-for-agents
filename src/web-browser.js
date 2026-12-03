import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const site = 'https://web.whatsapp.com';
export class ChatVerificationError extends Error {}
export function readPage(contactAction = null, options = {}) {
  if (location.origin !== 'https://web.whatsapp.com') return null;
  const main = document.querySelector('#main');
  if (!main) return null;
  const header = main.querySelector('header');
  const selectedRow = document.querySelector('#pane-side [aria-selected="true"], #pane-side [aria-current="true"]');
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
    opened.anchor.getAttribute('data-id') === opened.anchorId && opened.headerText === header?.innerText &&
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
    if (drawer || !header || !main.querySelector('[data-id]')) return false;
    const control = header.querySelector('[data-testid="conversation-info-header"], [data-testid="conversation-header-title"], [data-testid="conversation-header"] [role="button"]') ||
      header.querySelector('[data-testid="conversation-info-header-chat-title"], [aria-label="Contact info"], [aria-label="Group info"], span[title]');
    if (!control) return false;
    const opener = control.closest('button,[role="button"]') ?? control;
    if (!header.contains(opener)) return false;
    const anchor = Array.from(main.querySelectorAll('[data-id]')).at(-1);
    window.__waBridgeDrawer = { header, main, headerText: header.innerText, selectedRow, anchor, anchorId: anchor.getAttribute('data-id') };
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
  const messages = Array.from(main.querySelectorAll('[data-id]')).slice(-100).flatMap(node => {
    const id = node.getAttribute('data-id');
    const parts = /^(true|false)_([a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid|g\.us))_(.+)$/i.exec(id);
    if (!/^[a-z0-9_.:@-]+$/i.test(id || '')) return [];
    const bubble = node.closest('.message-in,.message-out') || node.querySelector('.message-in,.message-out');
    if (!bubble) return [];
    const outgoing = bubble.classList.contains('message-out');
    if (parts && outgoing !== (parts[1] === 'true')) return [];
    const text = bubble.querySelector('.selectable-text.copyable-text,.selectable-text')?.innerText;
    const declaredSender = node.getAttribute('data-sender-jid') || bubble.getAttribute('data-sender-jid');
    const actor = parts?.[3].split('_').at(-1);
    const author = bubble.querySelector('[data-testid="message-author"], [data-testid="author"]');
    const authorNumber = author?.getAttribute('data-phone-number') ||
      author?.querySelector('a[href^="tel:"]')?.getAttribute('href');
    const senderId = [declaredSender, actor, phone(authorNumber)].find(value =>
      /^[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid)$/i.test(value || '')) ?? null;
    const details = bubble.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text');
    const senderName = details?.match(/^\[[^\]]+\]\s*(.*?):\s*$/)?.[1] ?? null;
    const media = bubble.querySelector('video, audio, img, [data-testid="document-thumb"]');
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
  const structure = { idFormat, contactOpen: !!drawer };
  if (groupDrawer && !groups.length && !bubbleChats.some(id => id.endsWith('@g.us'))) return structure;
  if (groups.length > 1 || directPhones.length > 1 || bubbleChats.length > 1 ||
    (groups.length && directPhones.length)) return structure;
  const remembered = window.__waBridgeVerifiedChat;
  const anchorStillPresent = remembered?.header === header && remembered?.main === main &&
    remembered?.anchor?.isConnected && main.contains(remembered.anchor) &&
    remembered.anchor.getAttribute('data-id') === remembered.anchorId &&
    (!remembered.selectedRow || remembered.selectedRow === selectedRow) &&
    remembered?.headerText === header?.innerText;
  const sessionChat = anchorStillPresent ? remembered.chat : null;
  const chat = groups[0] ?? directPhones[0] ?? headerIds[0] ?? bubbleChats[0] ??
    (options.fresh ? null : sessionChat);
  const conflicting = bubbleChats.some(id => id !== chat && !(id.endsWith('@lid') && chat?.endsWith('@c.us'))) ||
    headerIds.some(id => id !== chat && !(id.endsWith('@lid') && chat?.endsWith('@c.us')));
  if (!chat || conflicting) return structure;
  const marker = options.token ?? (anchorStillPresent && remembered.chat === chat ? remembered.token : null);
  if (options.token && header && messages.length && !options.readOnly) {
    window.__waBridgeVerifiedChat = {
      chat, header, main, selectedRow, anchor: messages.at(-1).node, headerText: header.innerText, token: options.token,
      anchorId: messages.at(-1).id,
    };
  }
  return {
    ...structure, chat, token: marker,
    messages: messages.map(({ node, ...message }) => ({
      ...message, chat,
      senderId: !message.outgoing && !chat.endsWith('@g.us') ? chat : message.senderId,
    })),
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
    for (const label of element.querySelectorAll('[aria-label]')) {
      const value = label.getAttribute('aria-label');
      if (/unread|שלא נקרא/i.test(value || '')) unread = Math.max(unread, Number(value.match(/\d+/)?.[0] ?? 1));
    }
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
    if (readChatList.beforeClick) readChatList.beforeClick();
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

export async function withPage(target, work) {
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
    const evaluate = async (expression) => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
    const dom = (action, options) => evaluate(`(${readPage.toString()})(${JSON.stringify(action)}, ${JSON.stringify(options)})`);
    const chatList = (chat = null) => evaluate(`(() => {
      const scan = ${readChatList.toString()};
      scan.beforeClick = () => { delete window.__waBridgeVerifiedChat; delete window.__waBridgeDrawer; };
      return scan(${JSON.stringify(chat)});
    })()`);
    async function snapshot({ fresh = false, readOnly = false } = {}) {
      const initial = await dom(null, { fresh, readOnly, token: fresh && !readOnly ? randomUUID() : undefined });
      if (readOnly || !initial || initial.chat || initial.idFormat === 'none' || initial.contactOpen) return initial;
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
    return await work({ call, evaluate, snapshot, chatList, openPhone });
  } finally {
    socket.close();
  }
}

export async function sendReply(page, incoming, text, markSending, deadline = Infinity) {
  const expected = JSON.stringify(incoming.id);
  let before = await page.snapshot({ fresh: true });
  if (before?.chat !== incoming.chat || !before.messages.some(message => message.id === incoming.id && !message.outgoing)) {
    throw new ChatVerificationError('The original incoming message must be visible in the verified chat.');
  }
  if (before.idFormat && !before.token) throw new ChatVerificationError('Could not bind verified identity to this browser view.');
  const previous = new Set(before.messages.map(message => message.id));
  const inspect = (action) => `(() => {
    if (location.origin !== 'https://web.whatsapp.com') return null;
    const main = document.querySelector('#main');
    if (!main) return null;
    const header = main.querySelector('header');
    const headerChat = header?.getAttribute('data-chat-id') || header?.getAttribute('data-jid');
    if (headerChat && headerChat.replace(/@s\\.whatsapp\\.net$/i, '@c.us') !== ${JSON.stringify(incoming.chat)} &&
      !(headerChat.endsWith('@lid') && ${JSON.stringify(incoming.chat.endsWith('@c.us'))})) return null;
    const token = ${JSON.stringify(before.token ?? null)};
    if (token) {
      const verified = window.__waBridgeVerifiedChat;
      const selectedRow = document.querySelector('#pane-side [aria-selected="true"], #pane-side [aria-current="true"]');
      if (verified?.token !== token || verified.header !== header || verified.main !== main ||
        !verified.anchor?.isConnected || !main.contains(verified.anchor) ||
        verified.anchor.getAttribute('data-id') !== verified.anchorId ||
        (verified.selectedRow && verified.selectedRow !== selectedRow) ||
        verified.headerText !== header?.innerText || verified.chat !== ${JSON.stringify(incoming.chat)}) return null;
    }
    const message = Array.from(main.querySelectorAll('[data-id]')).find(node =>
      node.getAttribute('data-id') === ${expected} && (node.closest('.message-in') || node.querySelector('.message-in')));
    const composer = main.querySelector('footer [contenteditable="true"][role="textbox"]');
    if (!message || !composer) return null;
    ${action}
  })()`;
  const inserted = await page.evaluate(inspect(`
    if (Date.now() >= ${deadline} || composer.innerText.trim()) return false;
    composer.focus();
    if (document.activeElement !== composer || !composer.isConnected || !message.isConnected) return false;
    return document.execCommand('insertText', false, ${JSON.stringify(text)});
  `));
  if (inserted === null) throw new ChatVerificationError('Chat verification expired before typing.');
  if (!inserted) throw new Error('The correct chat and an empty composer are required.');
  if (before.idFormat === 'bare' || before.idFormat === 'mixed') {
    before = await page.snapshot({ fresh: true });
    if (before?.chat !== incoming.chat || !before.token) throw new ChatVerificationError('Chat identity changed before sending.');
  }
  markSending();
  const clicked = await page.evaluate(inspect(`
    if (Date.now() >= ${deadline} || composer.innerText.replace(/\\r\\n/g, '\\n') !== ${JSON.stringify(text)}) return false;
    const icon = main.querySelector('footer [data-icon="send"]');
    const button = icon?.closest('button,[role="button"]');
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    button.click();
    return true;
  `));
  if (clicked === null) return 'held';
  if (!clicked) return 'blocked';
  for (let attempt = 0; attempt < 12; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const latest = await page.snapshot();
    if (latest?.chat !== incoming.chat) break;
    if (latest.messages.some(message => message.outgoing && !previous.has(message.id) && message.text === text)) return 'sent';
  }
  return 'unknown';
}
