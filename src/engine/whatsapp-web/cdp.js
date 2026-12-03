// Chrome DevTools Protocol plumbing: loopback target discovery and one long-lived session.
import { CDP_CALL_TIMEOUT_MS, CDP_CONNECT_TIMEOUT_MS } from '../../constants.js';

const SITE = 'https://web.whatsapp.com';

export class CdpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CdpError';
    this.code = code; // cdp_unreachable | cdp_timeout | cdp_closed | cdp_error | cdp_refused
  }
}

// WhatsApp Web page targets on the loopback debugging endpoint (0.2's checks).
export async function listTargets(port, { fetch = globalThis.fetch } = {}) {
  let list;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(CDP_CALL_TIMEOUT_MS), redirect: 'error',
    });
    if (!response.ok) throw new Error('not ok');
    list = await response.json();
  } catch {
    throw new CdpError('cdp_unreachable', 'Chrome debugging endpoint is unavailable.');
  }
  if (!Array.isArray(list)) throw new CdpError('cdp_unreachable', 'Chrome debugging endpoint returned no target list.');
  return list.filter(target => {
    try {
      const pageUrl = new URL(target.url);
      const socket = new URL(target.webSocketDebuggerUrl);
      return target.type === 'page' && pageUrl.origin === SITE &&
        socket.origin === `ws://127.0.0.1:${port}` && socket.pathname.startsWith('/devtools/page/');
    } catch {
      return false;
    }
  });
}

function assertLoopback(url) {
  let parsed;
  try { parsed = new URL(url); } catch { parsed = null; }
  if (!parsed || parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' ||
    !parsed.pathname.startsWith('/devtools/page/')) {
    throw new CdpError('cdp_refused', 'Only loopback DevTools page sockets are allowed.');
  }
}

// One WebSocket to one page. call() always has a timeout; events go to on() listeners.
// A 'close' pseudo-event fires once when the socket closes or errors.
export class CdpSession {
  #socket;
  #nextId = 0;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  constructor(socket) {
    this.#socket = socket;
    socket.addEventListener('message', event => this.#onMessage(event));
    socket.addEventListener('close', () => this.#onClose());
    socket.addEventListener('error', () => this.#onClose());
  }

  static async connect(url, { WebSocket: Socket = globalThis.WebSocket, timeoutMs = CDP_CONNECT_TIMEOUT_MS } = {}) {
    assertLoopback(url);
    const socket = new Socket(url);
    try {
      await new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(timer);
          socket.removeEventListener('open', onOpen);
          socket.removeEventListener('error', onFail);
          socket.removeEventListener('close', onFail);
          if (error) reject(error); else resolve();
        };
        const onOpen = () => finish();
        const onFail = () => finish(new CdpError('cdp_closed', 'Chrome closed the DevTools connection.'));
        const timer = setTimeout(() => finish(new CdpError('cdp_timeout', 'Chrome did not open the DevTools connection in time.')), timeoutMs);
        socket.addEventListener('open', onOpen);
        socket.addEventListener('error', onFail);
        socket.addEventListener('close', onFail);
      });
    } catch (error) {
      try { socket.close(); } catch { /* already closed */ }
      throw error;
    }
    return new CdpSession(socket);
  }

  get closed() { return this.#closed; }

  call(method, params = {}, { timeoutMs = CDP_CALL_TIMEOUT_MS } = {}) {
    if (this.#closed) return Promise.reject(new CdpError('cdp_closed', 'Chrome connection is closed.'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpError('cdp_timeout', `${method} timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new CdpError('cdp_closed', 'Chrome connection is closed.'));
      }
    });
  }

  on(event, cb) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(cb);
    return () => this.#listeners.get(event)?.delete(cb);
  }

  close() {
    if (this.#closed) return;
    try { this.#socket.close(); } catch { /* already closed */ }
    this.#onClose();
  }

  #onMessage(event) {
    let message;
    try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
    if (message?.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new CdpError('cdp_error', `${pending.method} failed: ${message.error.message ?? 'unknown error'}`));
      } else pending.resolve(message.result ?? {});
    } else if (typeof message?.method === 'string') {
      this.#emit(message.method, message.params ?? {});
    }
  }

  #onClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CdpError('cdp_closed', `${pending.method} failed: Chrome connection closed.`));
    }
    this.#pending.clear();
    this.#emit('close', {});
  }

  #emit(event, params) {
    for (const cb of this.#listeners.get(event) ?? []) {
      try { cb(params); } catch { /* a listener's failure is its own */ }
    }
  }
}
