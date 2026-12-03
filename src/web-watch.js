import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { notificationFrom } from './grokbot.js';
import { setRuntime } from './web-scope.js';

export function chromeLauncher(value, launch = spawn, warn = console.error) {
  if (!value) return () => {};
  let argv;
  try { argv = JSON.parse(value); } catch { /* Invalid launch configuration. */ }
  if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || !arg || arg.includes('\0'))) {
    throw new Error('Set WHATSAPP_WEB_CHROME_CMD to a JSON array containing a Chrome executable and its arguments.');
  }
  if (!argv.includes('--remote-debugging-address=127.0.0.1')) {
    warn('WHATSAPP_WEB_CHROME_CMD should bind Chrome debugging to 127.0.0.1.');
  }
  let nextAt = -Infinity;
  let backoff = 5000;
  return (reachable, now) => {
    if (reachable) {
      nextAt = -Infinity;
      backoff = 5000;
    } else if (now >= nextAt) {
      nextAt = now + backoff;
      backoff = Math.min(backoff * 2, 300_000);
      try {
        const child = launch(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' });
        child.once('error', () => warn('Could not launch Chrome.'));
        child.unref();
      } catch {
        warn('Could not launch Chrome.');
      }
    }
  };
}

export function faultReporter(send, write, { clock = Date.now, log = console.error } = {}) {
  let active;
  let recovery;
  let sending = false;
  const stamp = time => new Date(time).toISOString();
  function observe(reason, immediate = false) {
    const now = clock();
    if (reason !== (active?.reason ?? '')) {
      if (reason) {
        log(`WhatsApp Web fault: ${reason}.`);
        active = { reason, since: now, nextAt: now + (immediate ? 0 : 60_000), id: randomUUID() };
      } else {
        if (active.reported || active.inFlight) recovery = { ...active, id: randomUUID(), nextAt: now };
        active = null;
      }
    } else if (immediate && active && !active.reported) {
      active.nextAt = now;
    }
    write('fault', active?.reason ?? '');
    write('faultSince', active ? stamp(active.since) : '');
  }
  async function flush() {
    const now = clock();
    const current = recovery?.nextAt <= now ? recovery : active?.nextAt <= now ? active : null;
    if (sending || !current) return;
    const recovered = current === recovery;
    sending = true;
    current.inFlight = true;
    try {
      await send({ type: recovered ? 'whatsapp.recovered' : 'whatsapp.fault', id: current.id,
        reason: current.reason, since: stamp(current.since), receivedAt: stamp(now) });
      if (recovered && recovery === current) recovery = null;
      else {
        current.reported = true;
        current.nextAt = clock() + 1_800_000;
        current.id = randomUUID();
      }
    } catch {
      if (!recovered && recovery?.since === current.since && !current.reported) recovery = null;
      current.nextAt = clock() + (current.retryDelay ?? 5000);
      current.retryDelay = Math.min((current.retryDelay ?? 5000) * 2, 60_000);
    } finally {
      sending = false;
      current.inFlight = false;
    }
  }
  return { observe, flush };
}

export async function scanWatcher({ db, port, config, allowed, targets, withPage, withBrowserLock,
  scanAll, scanListed, recordSocket, relaunch, clock }) {
  const observations = [];
  let pageCount;
  const watchPage = (target, work) => withPage(target, async page => {
    observations.push(await page.socketHealth().catch(() => null));
    return work(page);
  }, { activate: true }).catch(error => {
    observations.push(null);
    throw error;
  });
  try {
    let pages;
    try {
      pages = await targets(port);
    } catch {
      relaunch(false, clock());
      return 'chrome_or_scan_unavailable';
    }
    relaunch(true, clock());
    pageCount = pages.length;
    if (!pageCount) return 'no_whatsapp_tab';
    if (config.scope === 'all') {
      if (pageCount !== 1) return 'multiple_whatsapp_tabs';
      let fault;
      const locked = await withBrowserLock(db, () => watchPage(pages[0], async page => {
        fault = await scanAll(db, page, allowed);
      }));
      return locked ? fault : 'browser_lock_busy';
    }
    let results;
    const locked = await withBrowserLock(db, async () => {
      results = await Promise.allSettled(pages.map(target => watchPage(target, scanListed)));
    });
    if (!locked) return 'browser_lock_busy';
    const scans = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    if (!scans.length) return 'chrome_or_scan_unavailable';
    const chats = new Set(scans.flatMap(scan => scan.chat ? [scan.chat, ...scan.aliases] : []));
    const missing = [...config.allowed].some(chat => allowed(chat) && !chats.has(chat));
    if (missing) {
      if (scans.some(scan => scan.fault === 'logged_out')) return 'logged_out';
      return chats.size ? 'some_chats_unavailable' : 'no_readable_approved_chat';
    }
    return scans.find(scan => scan.fault)?.fault ?? '';
  } finally {
    if (observations.length || !pageCount || (config.scope === 'all' && pageCount !== 1)) recordSocket(observations);
  }
}

export function scanIsStalled(lastProgress, now) {
  return now - lastProgress >= 90_000;
}

export async function runWebWatcher(options, {
  clock = Date.now, monotonic = () => performance.now(), pause = delay, signals = process,
  log = console.error, scan = scanWatcher, schedule = setInterval, cancel = clearInterval,
} = {}) {
  const { db, claim, finish, expire, send, allowed } = options;
  const relaunch = chromeLauncher(options.chromeCommand);
  const delivering = new Set();
  const write = (key, value) => {
    try { setRuntime(db, key, value); } catch { log('Could not update watcher status.'); }
  };
  const faults = faultReporter(send, write, { clock, log });
  let exitCode;
  let completeStop;
  let alert;
  const stopped = new Promise(resolve => { completeStop = resolve; });
  function stop(code) {
    if (exitCode !== undefined) return;
    exitCode = code;
    completeStop();
  }
  const interrupt = () => { log('WhatsApp watcher received SIGINT.'); stop(130); };
  const terminate = () => { log('WhatsApp watcher received SIGTERM.'); stop(143); };
  signals.once('SIGINT', interrupt);
  signals.once('SIGTERM', terminate);
  let lastProgress = monotonic();
  const watchdog = schedule(() => {
    if (exitCode === undefined && scanIsStalled(lastProgress, monotonic())) {
      faults.observe('stalled_scan', true);
      alert = faults.flush();
      stop(1);
    }
  }, 5000);
  watchdog?.unref?.();
  async function deliver(event) {
    const chat = db.prepare('SELECT chat FROM web_events WHERE id = ?').get(event.id)?.chat;
    let result = 'held';
    if (allowed(chat)) {
      try {
        await send(notificationFrom(event));
        result = 'accepted';
      } catch (error) {
        result = error?.retryable === false ? 'held' : 'retry';
      }
    }
    finish(event, result, clock());
    if (result === 'held' || (result === 'retry' && event.attempts >= 5)) {
      log(`Webhook delivery held for ${event.id}.`);
      write('lastDeliveryHoldAt', new Date(clock()).toISOString());
    }
  }
  const wake = () => {
    while (exitCode === undefined && delivering.size < 4) {
      const event = claim(clock());
      if (!event) return;
      const pending = deliver(event).catch(() => log('Could not update webhook delivery.'))
        .finally(() => delivering.delete(pending));
      delivering.add(pending);
    }
  };
  console.log('Watching approved WhatsApp Web chats.');
  try {
    while (exitCode === undefined) {
      lastProgress = monotonic();
      write('heartbeat', new Date(clock()).toISOString());
      let reason = '';
      try {
        if (expire(clock())) {
          reason = 'reply_lease_expired';
          write('lastReplyLeaseExpiredAt', new Date(clock()).toISOString());
        }
        wake();
        reason = await Promise.race([scan({ ...options, clock, relaunch,
          recordSocket: observations => {
            try { options.recordSocket(observations); } catch { log('Could not update socket status.'); }
          },
        }), stopped]) || reason;
        if (exitCode !== undefined) break;
        if (!reason || reason === 'chat_history_gap') write('lastScanAt', new Date(clock()).toISOString());
        wake();
      } catch {
        reason = 'chrome_or_scan_unavailable';
      }
      faults.observe(reason, reason === 'reply_lease_expired');
      void faults.flush();
      await Promise.race([pause(750), stopped]);
    }
  } finally {
    cancel(watchdog);
    signals.removeListener('SIGINT', interrupt);
    signals.removeListener('SIGTERM', terminate);
    if (exitCode === 1) {
      await Promise.race([Promise.allSettled([alert, ...delivering]), delay(2000, undefined, { ref: false })]);
    } else {
      await Promise.allSettled(delivering);
      write('heartbeat', '');
    }
  }
  return exitCode ?? 0;
}
