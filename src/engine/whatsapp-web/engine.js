// The whatsapp_web engine: everything that touches WhatsApp Web sits behind this object.
// Contract (also implemented by test/helpers/fake-engine.js): attach, health, onMessage,
// listChats, loadMessages, send, probe, close, ensureChrome.
import { spawn as nodeSpawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeError } from '../../errors.js';
import { normalizeText } from '../../ids.js';
import {
  CDP_CALL_TIMEOUT_MS, CDP_LONG_CALL_TIMEOUT_MS, CHAT_OPEN_WAIT_MS, CHROME_RELAUNCH_MAX_MS,
  CHROME_RELAUNCH_MIN_MS, COMPOSER_READY_MS, ENGINE_POLL_MS, LISTENER_HEARTBEAT_MS, LISTENER_STALE_MS,
  LOAD_EARLIER_MAX_CALLS, PROBE_LOAD_CHATS, SEND_CONFIRM_MS, SEND_CONFIRM_POLL_MS,
} from '../../constants.js';
import { CdpSession, listTargets as defaultListTargets } from './cdp.js';
import * as page from './page.js';

const BINDING = '__wfaEmit';
const SITE_ORIGIN = 'https://web.whatsapp.com';
const BIND_FLAG = '--remote-debugging-address=127.0.0.1';

// `(fn)(arg1, arg2, ...)` with functions inlined by source and values as JSON.
export function pageExpression(fn, ...args) {
  const encoded = args.map(arg => (typeof arg === 'function' ? arg.toString()
    : arg === undefined ? 'undefined' : JSON.stringify(arg)));
  return `(${fn.toString()})(${encoded.join(', ')})`;
}

// The Chrome command as an argv array: an array, a JSON array string, or a string split on
// whitespace with simple '...' / "..." quoting. Never passed to a shell.
export function toArgv(cmd) {
  const invalid = () => new BridgeError('config_invalid', 'The Chrome command must be a non-empty argv array.');
  let argv = cmd;
  if (typeof cmd === 'string') {
    const text = cmd.trim();
    if (text.startsWith('[')) {
      try { argv = JSON.parse(text); } catch { throw invalid(); }
    } else {
      argv = [];
      const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
      let match;
      while ((match = re.exec(text))) argv.push(match[1] ?? match[2] ?? match[3]);
    }
  }
  if (!Array.isArray(argv) || !argv.length || argv.some(part => typeof part !== 'string' || !part)) throw invalid();
  return argv;
}

const engineUnavailable = message => new BridgeError('engine_unavailable', message, { retryable: true });
const sendTimeout = () => new BridgeError('send_timeout',
  'WhatsApp Web did not confirm the send in time; it may or may not have been sent. Do not retry automatically.',
  { retryable: false });

export function createWhatsAppWebEngine({
  port = 9222,
  chromeCmd = null,
  log = () => {},
  connect = url => CdpSession.connect(url),
  listTargets = p => defaultListTargets(p),
  spawn = nodeSpawn,
  clock = { now: () => Date.now() },
  sleep = ms => delay(ms),
} = {}) {
  let session = null;
  let targetId = null;
  let lastHeartbeat = 0;
  // When this process last installed the page listener; null while it is not known to be running.
  // Every message from then on reaches onMessage, so the coverage rule may count on it (reconcile.js).
  let listenerSince = null;
  // Execution contexts whose origin is WhatsApp Web. The binding survives navigation, so a call
  // from any other context (another site in the tab, an extension world) is ignored.
  const trustedContexts = new Set();
  const subscribers = new Set();
  let launches = 0;
  let nextLaunchAt = 0;

  const argv = chromeCmd ? toArgv(chromeCmd) : null;
  if (argv && !argv.includes(BIND_FLAG)) {
    log({ level: 'warn', code: 'chrome_cmd_unbound',
      message: `The Chrome command lacks ${BIND_FLAG}; Chrome might expose its debugging port beyond localhost.` });
  }

  const live = () => (session && !session.closed ? session : null);

  function closeSession() {
    const s = session;
    session = null;
    targetId = null;
    listenerSince = null;
    trustedContexts.clear();
    if (s) { try { s.close(); } catch { /* already closed */ } }
  }

  async function evaluate(s, expression, { timeoutMs = CDP_CALL_TIMEOUT_MS, awaitPromise = false } = {}) {
    const response = await s.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, { timeoutMs });
    if (response?.exceptionDetails) throw engineUnavailable('A WhatsApp Web page function threw.');
    return response?.result?.value;
  }

  function onContextCreated(params) {
    const context = params?.context;
    if (context && context.origin === SITE_ORIGIN) trustedContexts.add(context.id);
    else if (context) trustedContexts.delete(context.id);
  }

  function onBinding(params) {
    if (params?.name !== BINDING) return;
    if (!trustedContexts.has(params.executionContextId)) return;
    let payload;
    try { payload = JSON.parse(params.payload); } catch { return; }
    if (payload?.kind === 'heartbeat') { lastHeartbeat = clock.now(); return; }
    if (payload?.kind !== 'message') return;
    const message = payload.message;
    // The page is not trusted to be well-formed: require the identity fields ingest keys on.
    if (!message || typeof message.id !== 'string' || typeof message.chat?.id !== 'string') return;
    lastHeartbeat = clock.now();
    for (const cb of subscribers) {
      try { cb(message); } catch (error) {
        log({ level: 'error', code: 'on_message_failed', message: error?.message || String(error) });
      }
    }
  }

  async function install(s) {
    listenerSince = null;
    const result = await evaluate(s, pageExpression(page.installListener, page.normalizeMessage, LISTENER_HEARTBEAT_MS));
    if (result?.ok) { lastHeartbeat = clock.now(); listenerSince = lastHeartbeat; }
    return result?.ok === true;
  }

  // Lists WhatsApp Web targets. A session whose target left the filtered list (closed, or
  // navigated off web.whatsapp.com) is closed: nothing in that tab is trusted any more.
  async function targetsOrNull() {
    let targets;
    try { targets = await listTargets(port); } catch { return null; }
    if (session && !targets.some(target => target.id === targetId)) closeSession();
    return targets;
  }

  function requireSession() {
    const s = live();
    if (!s) throw engineUnavailable('The engine is not attached to WhatsApp Web.');
    return s;
  }

  async function run(fn, args, opts) {
    const s = requireSession();
    try {
      return await evaluate(s, pageExpression(fn, ...args), opts);
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw engineUnavailable(`WhatsApp Web did not answer: ${error?.message || error}`);
    }
  }

  // Polls a phase while it answers { pending: true }, up to windowMs.
  async function poll(fn, windowMs) {
    const deadline = clock.now() + windowMs;
    for (;;) {
      const result = await fn();
      if (result?.ok || !result?.pending || clock.now() >= deadline) return result;
      await sleep(ENGINE_POLL_MS);
    }
  }

  const engine = {
    async attach() {
      const targets = await targetsOrNull();
      if (!targets) return { ok: false, fault: 'chrome_unreachable' };
      if (!targets.length) return { ok: false, fault: 'whatsapp_tab_missing' };
      if (targets.length > 1) { closeSession(); return { ok: false, fault: 'multiple_whatsapp_tabs' }; }
      const [target] = targets;
      let s = live();
      if (!s || targetId !== target.id) {
        closeSession();
        try { s = await connect(target.webSocketDebuggerUrl); } catch { return { ok: false, fault: 'chrome_unreachable' }; }
        session = s;
        targetId = target.id;
        s.on('Runtime.executionContextCreated', onContextCreated);
        s.on('Runtime.executionContextDestroyed', p => trustedContexts.delete(p?.executionContextId));
        s.on('Runtime.executionContextsCleared', () => trustedContexts.clear());
        s.on('Runtime.bindingCalled', onBinding);
        s.on('close', () => { if (session === s) { session = null; targetId = null; listenerSince = null; } });
      }
      try {
        await s.call('Runtime.enable');
        // Background-tab protection: keep the tab focused and lifecycle-active so Chrome does not
        // throttle the listener's timers.
        await Promise.allSettled([
          s.call('Emulation.setFocusEmulationEnabled', { enabled: true }),
          s.call('Page.setWebLifecycleState', { state: 'active' }),
        ]);
        await s.call('Runtime.addBinding', { name: BINDING });
      } catch {
        closeSession();
        return { ok: false, fault: 'chrome_unreachable' };
      }
      let installed = false;
      try { installed = await install(s); } catch { installed = false; }
      return installed ? { ok: true } : { ok: false, fault: 'listener_unavailable' };
    },

    async health() {
      const out = {
        chrome: 'ok', tab: 'ok', attached: false, store: false, listener: 'unavailable',
        state: null, syncing: null, socket: null, version: null, account: null, listenerSince: null,
      };
      const targets = await targetsOrNull();
      if (!targets) return { ...out, chrome: 'unreachable', tab: 'missing' };
      if (!targets.length) return { ...out, tab: 'missing' };
      if (targets.length > 1) return { ...out, tab: 'multiple' };
      const s = live();
      if (!s || targetId !== targets[0].id) return out;
      out.attached = true;
      let state;
      try {
        state = await evaluate(s, pageExpression(page.readState, page.watchSocket));
      } catch {
        return out;
      }
      if (!state || typeof state !== 'object') return out;
      out.store = state.store === true;
      out.state = typeof state.state === 'string' ? state.state : null;
      out.syncing = typeof state.syncing === 'boolean' ? state.syncing : null;
      out.socket = state.socket && typeof state.socket === 'object' ? state.socket : null;
      out.version = typeof state.version === 'string' ? state.version : null;
      out.account = state.account && typeof state.account === 'object' ? state.account : null;
      if (out.store) {
        // Re-inject after a reload (listener gone) or when heartbeats stopped arriving.
        let ok = state.listenerInstalled === true && clock.now() - lastHeartbeat <= LISTENER_STALE_MS;
        if (!ok) {
          const reason = state.listenerInstalled === true ? 'heartbeat_stale' : 'missing';
          try { ok = await install(s); } catch { ok = false; }
          if (ok) log({ level: 'info', event: 'listener_reinstalled', reason });
        }
        out.listener = ok ? 'store' : 'unavailable';
        out.listenerSince = ok ? listenerSince : null;
      }
      return out;
    },

    onMessage(cb) {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },

    async listChats(sinceMs) {
      const chats = await run(page.listChats, [sinceMs]);
      if (!Array.isArray(chats)) throw engineUnavailable('The WhatsApp Web chat list is unavailable.');
      return chats;
    },

    async loadMessages(chatId, sinceMs) {
      const result = await run(page.loadMessages, [chatId, sinceMs, page.normalizeMessage, LOAD_EARLIER_MAX_CALLS],
        { timeoutMs: CDP_LONG_CALL_TIMEOUT_MS, awaitPromise: true });
      if (!result || !Array.isArray(result.messages)) throw engineUnavailable('WhatsApp Web messages are unavailable.');
      const out = { messages: result.messages, complete: result.complete === true };
      // Why a load stopped short, for the coverage_gap fault detail.
      if (Array.isArray(result.diag)) out.diag = result.diag;
      else if (typeof result.reason === 'string') out.diag = [{ reason: result.reason }];
      return out;
    },

    async send({ chatId, text, quote = null } = {}) {
      const failed = code => ({ status: 'failed', code });
      if (quote !== null && quote !== undefined) return failed('quote_unsupported');
      const draft = normalizeText(text ?? '');
      if (!draft) return failed('empty_text');
      const s = live();
      if (!s) return failed('engine_unavailable');
      const phase = (name, options, timeoutMs = CDP_CALL_TIMEOUT_MS) =>
        evaluate(s, pageExpression(page.sendViaComposer, chatId, draft, name, options ?? {}), { timeoutMs, awaitPromise: true });
      const clearQuietly = async () => {
        try {
          const result = await phase('clear');
          if (!result?.cleared) log({ level: 'warn', code: 'draft_left', message: 'Could not clear the composer after a failed send.' });
        } catch {
          log({ level: 'warn', code: 'draft_left', message: 'Could not clear the composer after a failed send.' });
        }
      };

      // Before typing, a failure means nothing was sent.
      let opened;
      try { opened = await phase('open', {}, CDP_LONG_CALL_TIMEOUT_MS); } catch { return failed('engine_unavailable'); }
      if (!opened?.ok) return failed(opened?.code ?? 'send_unavailable');
      let verified;
      try { verified = await poll(() => phase('verify', {}, CDP_LONG_CALL_TIMEOUT_MS), CHAT_OPEN_WAIT_MS); } catch { return failed('engine_unavailable'); }
      if (!verified?.ok) return failed(verified?.code ?? 'chat_mismatch');

      try {
        await s.call('Input.insertText', { text: draft }, { timeoutMs: CDP_LONG_CALL_TIMEOUT_MS });
      } catch {
        await clearQuietly();
        return failed('engine_unavailable');
      }

      // Re-verify chat and exact draft, then click, in one page evaluation.
      let clicked;
      try {
        clicked = await poll(() => phase('click', {}, CDP_LONG_CALL_TIMEOUT_MS), COMPOSER_READY_MS);
      } catch {
        throw sendTimeout(); // the click may or may not have happened
      }
      if (!clicked?.ok) {
        if (clicked?.pending) await clearQuietly();
        else if (clicked?.cleared === false) {
          log({ level: 'warn', code: 'draft_left', message: 'The chat changed before sending; a draft may be left in the target chat.' });
        }
        return failed(clicked?.code ?? 'chat_mismatch');
      }

      const deadline = clock.now() + SEND_CONFIRM_MS;
      for (;;) {
        try {
          const found = await phase('confirm', { before: clicked.before ?? [], since: clicked.at });
          if (found?.ok && typeof found.messageId === 'string') return { status: 'sent', messageId: found.messageId };
        } catch { /* keep looking until the deadline */ }
        if (clock.now() >= deadline) throw sendTimeout();
        await sleep(SEND_CONFIRM_POLL_MS);
      }
    },

    async probe() {
      const report = { engine: 'whatsapp_web', chrome: 'ok', tab: 'ok', attached: false, page: null, error: null };
      const targets = await targetsOrNull();
      if (!targets) return { ...report, chrome: 'unreachable', tab: 'missing' };
      if (targets.length !== 1) return { ...report, tab: targets.length ? 'multiple' : 'missing' };
      let s = live();
      let temporary = false;
      if (s && targetId === targets[0].id) report.attached = true;
      else {
        try { s = await connect(targets[0].webSocketDebuggerUrl); temporary = true; } catch {
          return { ...report, chrome: 'unreachable', error: 'connect_failed' };
        }
      }
      try {
        report.page = await evaluate(s, pageExpression(page.probe), { timeoutMs: CDP_LONG_CALL_TIMEOUT_MS });
        // Separate call: a failing load test must not hide the capability report.
        try {
          report.load = await evaluate(s, pageExpression(page.probeLoad, PROBE_LOAD_CHATS),
            { timeoutMs: CDP_LONG_CALL_TIMEOUT_MS, awaitPromise: true });
        } catch (error) {
          report.load = { ran: false, reason: error?.code || 'probe_failed' };
        }
      } catch (error) {
        report.error = error?.code || 'probe_failed';
      } finally {
        if (temporary) { try { s.close(); } catch { /* ignore */ } }
      }
      return report;
    },

    close() {
      closeSession();
    },

    // Launch Chrome when CDP is unreachable, with backoff 5 s doubling to 5 min.
    async ensureChrome() {
      if (!argv) return { launched: false, reason: 'no_command' };
      if (await targetsOrNull()) {
        launches = 0;
        nextLaunchAt = 0;
        return { launched: false, reason: 'reachable' };
      }
      const now = clock.now();
      if (now < nextLaunchAt) return { launched: false, reason: 'backoff', retryAt: nextLaunchAt, attempts: launches };
      launches++;
      nextLaunchAt = now + Math.min(CHROME_RELAUNCH_MIN_MS * 2 ** (launches - 1), CHROME_RELAUNCH_MAX_MS);
      try {
        const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' });
        child.on?.('error', error => log({ level: 'error', code: 'chrome_launch_failed', message: error?.message || String(error) }));
        child.unref?.();
      } catch (error) {
        log({ level: 'error', code: 'chrome_launch_failed', message: error?.message || String(error) });
      }
      return { launched: true, attempts: launches, retryAt: nextLaunchAt };
    },
  };
  return engine;
}
