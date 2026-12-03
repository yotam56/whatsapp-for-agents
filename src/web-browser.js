import { once } from 'node:events';

const site = 'https://web.whatsapp.com';
const readPage = `(() => {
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
    return [{ id, chat: parts[2], outgoing: parts[1] === 'true', text: text ?? null }];
  });
  const chats = [...new Set(messages.map(message => message.chat))];
  if (chats.length !== 1) return null;
  return { chat: chats[0], messages };
})()`;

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
    return await work({ call, evaluate, snapshot: () => evaluate(readPage) });
  } finally {
    socket.close();
  }
}

export async function sendReply(page, incoming, text, markSending) {
  const expected = JSON.stringify(incoming.id);
  const inspect = (action) => `(() => {
    if (location.origin !== 'https://web.whatsapp.com') return null;
    const main = document.querySelector('#main');
    if (!main) return null;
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
  if (!await page.evaluate(inspect("if (composer.innerText.trim()) return false; composer.focus(); return document.activeElement === composer;"))) {
    throw new Error('The correct chat and an empty composer are required.');
  }
  await page.call('Input.insertText', { text });
  markSending();
  const clicked = await page.evaluate(inspect(`
    if (composer.innerText.replace(/\\r\\n/g, '\\n') !== ${JSON.stringify(text)}) return false;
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
