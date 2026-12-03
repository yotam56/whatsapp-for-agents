import { once } from 'node:events';

const site = 'https://web.whatsapp.com';
function readPage() {
  if (location.origin !== 'https://web.whatsapp.com') return null;
  const main = document.querySelector('#main');
  if (!main) return null;
  const messages = Array.from(main.querySelectorAll('[data-id]')).slice(-100).flatMap(node => {
    const id = node.getAttribute('data-id');
    const parts = /^(true|false)_([^_]+)_(.+)$/.exec(id);
    if (!parts || !/^[a-z0-9.:-]+@[a-z.]+$/i.test(parts[2])) return [];
    const bubble = node.closest('.message-in,.message-out') || node.querySelector('.message-in,.message-out');
    if (!bubble || bubble.classList.contains('message-out') !== (parts[1] === 'true')) return [];
    const text = bubble.querySelector('.selectable-text.copyable-text,.selectable-text')?.innerText;
    const declaredSender = node.getAttribute('data-sender-jid') || bubble.getAttribute('data-sender-jid');
    const actor = parts[3].split('_').at(-1);
    const senderId = parts[2].endsWith('@g.us')
      ? [declaredSender, actor].find(value => /^[a-z0-9.:-]+@(?:c\.us|s\.whatsapp\.net|lid)$/i.test(value || '')) ?? null
      : parts[1] === 'false' ? parts[2] : null;
    const details = bubble.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text');
    const senderName = details?.match(/^\[[^\]]+\]\s*(.*?):\s*$/)?.[1] ?? null;
    const media = bubble.querySelector('video, audio, img, [data-testid="document-thumb"]');
    const mediaType = media?.matches('video') ? 'video' : media?.matches('audio') ? 'audio'
      : media?.matches('img') ? 'image' : media ? 'document' : null;
    const timestamp = bubble.querySelector('time[datetime]')?.getAttribute('datetime') ?? null;
    return [{ id, chat: parts[2], outgoing: parts[1] === 'true', text: text ?? null,
      senderId, senderName, timestamp, mediaType, caption: mediaType ? text ?? null : null }];
  });
  const chats = [...new Set(messages.map(message => message.chat))];
  if (chats.length !== 1) return null;
  const header = main.querySelector('header');
  const headerChat = header?.getAttribute('data-chat-id') || header?.getAttribute('data-jid');
  if (headerChat && headerChat !== chats[0]) return null;
  return { chat: chats[0], messages };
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
    if (ids.size !== 1) { unverified++; continue; }
    const [id] = ids;
    const status = element.querySelector('[data-testid="last-msg-status"]') ??
      element.querySelector('[data-testid="cell-frame-secondary"]');
    const outgoingIcon = status?.querySelector('[data-icon*="check"], [data-icon*="clock"]') ||
      [...(status?.querySelectorAll('svg title') ?? [])].some(node => /^(?:wds-ic-(?:read|check|delivered|sent|clock)|msg-|status-(?:check|time|read))/i.test(node.textContent || ''));
    const title = element.querySelector('[data-testid="cell-frame-title"] [title]');
    let unread = 0;
    for (const label of element.querySelectorAll('[aria-label]')) {
      const value = label.getAttribute('aria-label');
      if (/unread|שלא נקרא/i.test(value || '')) unread = Math.max(unread, Number(value.match(/\d+/)?.[0] ?? 1));
    }
    if (entries.has(id)) { entries.set(id, null); continue; }
    entries.set(id, { element, row: {
      id, title: title?.getAttribute('title') ?? '',
      unread, preview: status?.getAttribute('title') || status?.innerText || '',
      time: element.querySelector('[data-testid="chat-list-timestamp"]')?.innerText ?? '',
      outgoing: !!outgoingIcon || /^(?:You|את\/ה)\s*:/i.test(status?.innerText || ''),
    } });
  }
  if (chatToOpen !== null) {
    const match = entries.get(chatToOpen);
    if (!match) return false;
    const row = match.element.querySelector('[role="gridcell"], [data-testid="cell-frame-container"]') ?? match.element;
    row.click();
    return true;
  }
  return { rows: [...entries.values()].filter(Boolean).map(entry => entry.row), unverified };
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
    const chatList = (chat = null) => evaluate(`(${readChatList.toString()})(${JSON.stringify(chat)})`);
    return await work({ call, evaluate, snapshot: () => evaluate(`(${readPage.toString()})()`), chatList });
  } finally {
    socket.close();
  }
}

export async function sendReply(page, incoming, text, markSending, deadline = Infinity) {
  const expected = JSON.stringify(incoming.id);
  const inspect = (action) => `(() => {
    if (location.origin !== 'https://web.whatsapp.com') return null;
    const main = document.querySelector('#main');
    if (!main) return null;
    const header = main.querySelector('header');
    const headerChat = header?.getAttribute('data-chat-id') || header?.getAttribute('data-jid');
    if (headerChat && headerChat !== ${JSON.stringify(incoming.chat)}) return null;
    const message = Array.from(main.querySelectorAll('[data-id]')).find(node =>
      node.getAttribute('data-id') === ${expected} && (node.closest('.message-in') || node.querySelector('.message-in')));
    const composer = main.querySelector('footer [contenteditable="true"][role="textbox"]');
    if (!message || !composer) return null;
    ${action}
  })()`;
  const before = await page.snapshot();
  if (before?.chat !== incoming.chat || !before.messages.some(message => message.id === incoming.id && !message.outgoing)) {
    throw new Error('The original incoming message must be visible in the configured chat.');
  }
  const inserted = await page.evaluate(inspect(`
    if (Date.now() >= ${deadline} || composer.innerText.trim()) return false;
    composer.focus();
    if (document.activeElement !== composer || !composer.isConnected || !message.isConnected) return false;
    return document.execCommand('insertText', false, ${JSON.stringify(text)});
  `));
  if (!inserted) throw new Error('The correct chat and an empty composer are required.');
  markSending();
  const clicked = await page.evaluate(inspect(`
    if (Date.now() >= ${deadline} || composer.innerText.replace(/\\r\\n/g, '\\n') !== ${JSON.stringify(text)}) return false;
    const icon = main.querySelector('footer [data-icon="send"]');
    const button = icon?.closest('button,[role="button"]');
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    button.click();
    return true;
  `));
  if (!clicked) return 'blocked';
  const previous = new Set(before.messages.map(message => message.id));
  for (let attempt = 0; attempt < 12; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const latest = await page.snapshot();
    if (latest?.chat !== incoming.chat) break;
    if (latest.messages.some(message => message.outgoing && !previous.has(message.id) && message.text === text)) return 'sent';
  }
  return 'unknown';
}
