# 0.3 Reliable Wake, Read, Reply Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace 0.2's screen-polling bridge with 0.3: an in-page WhatsApp Web store listener that
wakes the agent instantly on every incoming direct message, plus `read`, `history`, `reply` and `send`.

**Architecture:** One watcher process owns a long-lived CDP session to one WhatsApp Web tab (the
engine), records every message in SQLite, and dispatches one webhook per waking message
immediately. CLI commands read SQLite, and queue sends as durable request rows that the watcher
executes. Everything that touches WhatsApp sits behind the engine interface; the store, delivery,
watcher and CLI never import CDP code.

**Tech Stack:** Node.js ≥ 22.13 ESM, `node:sqlite`, `node:test`, global `WebSocket` and `fetch`,
`node:worker_threads`. Zero npm dependencies.

**Spec:** `docs/superpowers/specs/2026-12-03-reliable-wake-read-reply-design.md` (final). Section
references below (§) point into it. Read the spec section named by each task before starting it.

## Global Constraints

- Node ≥ 22.13, ESM, no npm runtime or dev dependencies.
- No network listener. Outbound only: CDP on `127.0.0.1:<port>` and HTTPS POST to the webhook URL.
  No telemetry.
- No personal names or details anywhere (code, tests, docs, commits). Say "owner", "assistant
  account", "agent".
- Env vars use the `WHATSAPP_WEB_` prefix. The whole config: `WHATSAPP_WEB_WEBHOOK_URL`,
  `WHATSAPP_WEB_WEBHOOK_KEY`, `WHATSAPP_WEB_PORT` (default `9222`), `WHATSAPP_WEB_CHROME_CMD`,
  `WHATSAPP_WEB_DB` (default `.whatsapp-for-agents/web.sqlite`).
- All command output is JSON on stdout. Errors: `{"error":{"code","message","retryable"}}` on stderr
  with exit code 1.
- Tests never touch live WhatsApp, Chrome or a real webhook. Use the fake engine, a fake clock, an
  injected `fetch`, and `:memory:` databases.
- Fixed constants (`src/constants.js`): reconcile every 30 s; overlap 15 min; skew 5 min; decrypt
  timeout 10 min; heartbeat 1 s, alive if < 10 s; condition fault posted after 60 s, reposted every
  30 min; `webhook_failing` after 5 min; backoff 2 s doubling to 5 min with ±20 % jitter; 4 parallel
  deliveries; webhook timeout 10 s; send wait 30 s; burst limit 1 s per chat and 20 per minute; text
  max 4096 code points; echo window 2 min; watchdog 90 s; drain 10 s; retention 30 days; syncing
  fallback 5 min; Chrome relaunch backoff 5 s to 5 min.

## Review Focus

1. **An empty or whitespace-only reply on stdin** must be rejected with `empty_text` before anything is
   queued. Test in Task 8.
2. **A `send` to a group id, or to a bare phone number without `@c.us`,** must be normalised or
   rejected deterministically: digits become `<digits>@c.us`, and `@g.us` is allowed. Test in Task 1
   (`parseChatId`).
3. **The webhook endpoint returning 200 with a slow body, or a redirect,** must count as success
   (any 2xx within 10 s) and as `parked` (3xx is not followed and is treated as non-retryable 4xx-like)
   respectively. Test in Task 5.
4. **The watcher restarting while a send is `sending`** must turn it into `unknown` and raise
   `send_unknown`, never resend it. Test in Task 7.
5. **A database created by 0.2 with PR #13's extra columns** must migrate with no replay and with
   undelivered events parked. Test in Task 4.

---

## File structure

```
bin/whatsapp-for-agents.js            CLI entry: parse args, dispatch, JSON output and errors
src/constants.js                      every fixed timing and limit above
src/errors.js                         BridgeError and toErrorJson
src/ids.js                            chat id parsing and classification, message keys, event ids, text hashing
src/config.js                         loadConfig(argv, env, fs) with env-file precedence and aliases
src/store/db.js                       openDb(path), schema, meta get and set
src/store/messages.js                 recordMessage, history, aliases
src/store/events.js                   outbox: enqueue, claimDue, markDelivered, markFailed, park, retry, latency
src/store/requests.js                 durable send and history requests, idempotency, burst limit, echo correlation
src/store/faults.js                   raise, clear, resolve, active, reporting bookkeeping
src/store/migrate.js                  migrateFrom02(db, now)
src/delivery/webhook.js               postWebhook, backoffMs
src/delivery/dispatcher.js            createDispatcher
src/engine/whatsapp-web/cdp.js        listTargets, CdpSession
src/engine/whatsapp-web/page.js       functions injected into the page (installListener, normalizeMessage, listChats, loadMessages, readState, sendViaComposer, probe, watchSocket)
src/engine/whatsapp-web/engine.js     createWhatsAppWebEngine
src/watcher/ingest.js                 ingestMessage
src/watcher/reconcile.js              runReconcile, runCatchUp, runBaseline, expirePendingDecrypt
src/watcher/actions.js                processRequests
src/watcher/health.js                 deriveFaults, deriveSession, publishFaults
src/watcher/lock.js                   acquireLock, refreshLock, releaseLock
src/watcher/watchdog.js               startWatchdog
src/watcher/watcher.js                runWatcher
src/commands/*.js                     one file per command
test/helpers/fake-engine.js           FakeEngine
test/helpers/clock.js                 fakeClock
test/**/*.test.js                     mirrors src/
examples/launchd/*.plist              macOS templates for the watcher and Chrome
```

Deleted in Task 9: `src/web.js`, `src/web-browser.js`, `src/web-scope.js`, `src/service.js`,
`src/whatsapp.js`, `src/inbox.js`, `src/grokbot.js`, and their tests.

## Shared data shapes

**Normalized message** (produced by the engine, stored as JSON in `messages.json`, emitted in
events; field names from spec §7):
`{ id, chat: { id, type: 'direct'|'group', name }, from: { id, phone, name, lid }, from_me, timestamp (ISO), type, text?, media?, context?, unsupported?, raw_type }`
- `type`: `text|image|video|document|sticker|audio|voice|ciphertext|system|unsupported`.
  `ciphertext` and `system` are internal; `ciphertext` becomes `unsupported` with
  `unsupported.raw_type = 'ciphertext'` after the decrypt timeout.
- `raw_type` is WhatsApp's own type string, always kept.

**Event** (spec §7): `{ id, chat, message, observed_at, catch_up }`.

**Envelope** (spec §6.3): `{ object: 'whatsapp_web', type, engine: 'whatsapp_web', account: { id, phone }, event? | fault? }`.

---

### Task 1: Foundations: constants, errors, ids, config

**Files:**
- Create: `src/constants.js`, `src/errors.js`, `src/ids.js`, `src/config.js`
- Test: `test/ids.test.js`, `test/config.test.js`

**Interfaces:**
- Produces:
  - `class BridgeError extends Error { constructor(code: string, message: string, { retryable = false, exitCode = 1, detail } = {}) }`
  - `toErrorJson(err) → { error: { code, message, retryable } }` (unknown errors → `internal_error`)
  - `normalizeJid(value) → string|null`: accepts strings or `{_serialized}`, maps `@s.whatsapp.net` → `@c.us`
  - `chatType(id) → 'direct'|'group'|'broadcast'|'newsletter'|null`
  - `isIgnoredChat(id) → boolean`: true for `status@broadcast`, `*@broadcast`, `*@newsletter`
  - `parseChatId(input) → string`: digits (optionally with `+`) → `<digits>@c.us`; valid `@c.us`/`@lid`/`@g.us` pass through; anything else throws `BridgeError('invalid_target')`
  - `messageKey(chat, id) → string` (`${chat}\x1f${bareId}`, the same normalisation as 0.2 `src/web.js:11-16`)
  - `eventIdFor(key) → 'evt_' + sha256(key).hex.slice(0, 24)`
  - `normalizeText(text) → string`: CRLF→LF, strip `​﻿`, trim
  - `textHash(text) → sha256 hex of normalizeText(text)`
  - `codePointLength(text) → number`
  - `loadConfig(argv: string[], env: object, { readFile = fs.readFileSync, cwd = process.cwd() } = {}) → { args: string[], envFile: string|null, webhookUrl, webhookKey, port: number, chromeCmd: string[]|null, dbPath: string (absolute), warnings: string[] }`
  - `requireWebhook(config)`: throws `BridgeError('config_missing')` unless URL and key are set and the URL is `https:` with no credentials

- [ ] **Step 1: Write failing tests.** In `test/ids.test.js`:
  - `parseChatId('+972 50-123-4567')` throws (spaces and dashes are not allowed);
  - `parseChatId('972501234567') === '972501234567@c.us'`;
  - `parseChatId('1203@g.us') === '1203@g.us'`;
  - `parseChatId('status@broadcast')` throws `invalid_target`;
  - `normalizeJid('1@s.whatsapp.net') === '1@c.us'`;
  - `messageKey('1@c.us', 'true_1@c.us_ABC') === '1@c.us\x1fABC'`;
  - `eventIdFor(k)` is stable and starts with `evt_`;
  - `codePointLength('👍') === 1`;
  - `textHash(' a\r\nb ') === textHash('a\nb')`.

  In `test/config.test.js`:
  - `--env-file` works in any position and as `--env-file=FILE`;
  - file values override `env` for `WHATSAPP_WEB_*` keys;
  - `GROKBOT_WEBHOOK_URL`/`_KEY` are used as aliases and add a warning;
  - a relative `WHATSAPP_WEB_DB` resolves against the env file's directory, and without an env file against `cwd`;
  - `WHATSAPP_WEB_CHROME_CMD='["/bin/chrome","--x"]'` parses to an array, while non-array JSON throws `config_invalid`;
  - a CHROME_CMD missing `--remote-debugging-address=127.0.0.1` adds a warning;
  - `requireWebhook` rejects `http://` and `https://u:p@host`.
- [ ] **Step 2:** Run `node --test test/ids.test.js test/config.test.js`. Expected: FAIL (modules missing).
- [ ] **Step 3:** Implement the four modules. Parse the env file with `util.parseEnv(readFile(path, 'utf8'))`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `Add 0.3 foundations: ids, errors, constants and config`.

### Task 2: Store: schema, meta, messages and newness

**Files:**
- Create: `src/store/db.js`, `src/store/messages.js`
- Test: `test/store/messages.test.js`

**Interfaces:**
- Produces:
  - `openDb(path: string) → DatabaseSync`. For a file path: mkdir 0700, create the file 0600. Set WAL, `synchronous=FULL` and `busy_timeout=5000`. Create the 0.3 tables if missing, then call `migrateFrom02` (Task 4) once when 0.2 tables exist and `meta.schema_version` is absent. Finally set `schema_version='3'`.
  - `getMeta(db, key) → string|null`, `setMeta(db, key, value)`
  - `recordMessage(db, msg, { now: number, wake: boolean, catchUp = false }) → { stored: boolean, event: Event|null }`. In one `BEGIN IMMEDIATE` transaction:
    - insert or upgrade the message;
    - if `wake` is true and `shouldWake(db, msg)` holds, insert the outbox row and return the event.
  - `shouldWake(db, msg) → boolean`: implements spec §6.1 newness (not already recorded with `woke=1`, timestamp ≥ `baseline_at − 5 min`) and §6.2 wake rules (direct chat, not `from_me`, type in `text|image|video|document|sticker|audio|voice`, or `unsupported` with `raw_type` `ciphertext`).
  - `getMessage(db, key) → msg|null`; `history(db, chatId, { limit = 20, beforeTs = Infinity }) → msg[]` (oldest first, limit max 100)
  - `rememberAlias(db, lid, pn, source)` and `canonicalChat(db, chatId) → chatId`: a LID with a known phone link returns the phone id; this applies before keys are built.

**Tables** (`src/store/db.js`):
- `meta(key TEXT PRIMARY KEY, value TEXT)`
- `messages(key TEXT PRIMARY KEY, chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER, from_me INTEGER, type TEXT, state TEXT NOT NULL, json TEXT, observed_at INTEGER NOT NULL, woke INTEGER NOT NULL DEFAULT 0)`, with `state` in `ok|pending_decrypt|legacy` and an index on `(chat, ts)`
- `events(id TEXT PRIMARY KEY, message_key TEXT NOT NULL, chat TEXT NOT NULL, catch_up INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, first_dispatch_at INTEGER, delivered_at INTEGER, last_error TEXT, failing_since INTEGER)`, with `state` in `pending|delivered|parked`
- `requests(id TEXT PRIMARY KEY, kind TEXT NOT NULL, idempotency_key TEXT UNIQUE, chat TEXT, text_hash TEXT, payload TEXT NOT NULL, state TEXT NOT NULL, result TEXT, error TEXT, event_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, observed_at INTEGER)`
  - send states: `queued|sending|sent|failed|unknown`
  - history states: `queued|done|failed`
- `faults(id TEXT PRIMARY KEY, code TEXT NOT NULL, key TEXT NOT NULL, detail TEXT, since INTEGER NOT NULL, cleared_at INTEGER, resolved_at INTEGER, last_posted_at INTEGER, recovered_posted_at INTEGER)`, with a unique partial index on `(code, key) WHERE cleared_at IS NULL`
- `aliases(lid TEXT PRIMARY KEY, pn TEXT NOT NULL, source TEXT)`

- [ ] **Step 1: Write failing tests:**
  - a text from a direct chat after the baseline returns an event once; recording it again returns `event: null`;
  - a message older than `baseline_at − 5 min` is stored with no event;
  - group, `from_me`, `system` and `@broadcast` messages produce no event;
  - `ciphertext` is stored as `pending_decrypt` with no event, and re-recording the same id as `text` returns an event carrying the text;
  - `history` returns oldest-first and honours `beforeTs` and the 100 cap;
  - after `rememberAlias(lid, pn)`, a message on the LID chat is keyed under the phone chat;
  - an `openDb` file is mode 0600.
- [ ] **Step 2:** Run `node --test test/store/messages.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Add the 0.3 SQLite schema and message recording`.

### Task 3: Store: outbox, requests and faults

**Files:**
- Create: `src/store/events.js`, `src/store/requests.js`, `src/store/faults.js`
- Test: `test/store/events.test.js`, `test/store/requests.test.js`, `test/store/faults.test.js`

**Interfaces:**
- Consumes: the Task 2 tables, `eventIdFor`, `textHash`, `messageKey`.
- Produces (events):
  - `buildEvent(db, eventRow) → Event`: joins the message JSON
  - `claimDue(db, now, limit, excludeIds: Set) → eventRow[]`: state `pending`, `next_attempt_at ≤ now`, oldest first
  - `markDelivered(db, id, now)`
  - `markFailed(db, id, now, { retryable, error, nextAttemptAt })`: retryable keeps `pending` with a new `next_attempt_at`; non-retryable sets `parked`. Both increment `attempts` and set `failing_since` if null.
  - `retryEvents(db, { id } | { parked: true }, now) → count`
  - `undelivered(db) → eventRow[]`, `recentEvents(db, n)`, `outboxCounts(db) → { pending, retrying, parked, oldestPendingMs }`
  - `latencyStats(db, sinceMs) → { p50, p95, p99, count }`, over `first_dispatch_at − observed_at`
  - `oldestFailingSince(db) → number|null`: the earliest `failing_since` among `pending` rows with `attempts > 0`
- Produces (requests):
  - `createSend(db, { chat, text, quote, eventId, idempotencyKey, now }) → row`: returns the existing row when the idempotency key exists
  - `createHistoryRequest(db, { chat, limit, before, now })`
  - `claimNextRequest(db, now) → row|null`: oldest `queued`. A send moves to `sending` only after `checkBurst` passes; otherwise it fails with `rate_limited` and `result.retry_after_ms`.
  - `checkBurst(db, chat, now) → { ok: true } | { ok: false, retryAfterMs }`: ≥ 1000 ms since the last `sent|sending` to the chat, and < 20 in the last 60 000 ms in total
  - `finishRequest(db, id, state, { result, error }, now)`, `getRequest(db, id)`
  - `markStaleSendingUnknown(db, now) → ids[]`: run at watcher start
  - `correlateEcho(db, { chat, text, messageId, ts }) → requestId|null`: matches a `sending|unknown` send with the same chat and `textHash` whose `created_at` is within 120 000 ms of `ts`, and marks it `sent` with `result.message_id`
- Produces (faults):
  - `raiseFault(db, code, key = '', detail = null, now) → { id, isNew }`
  - `clearFault(db, code, key = '', now)`
  - `resolveFault(db, id, now) → boolean`: only for `coverage_gap` and `send_unknown`; sets both `resolved_at` and `cleared_at`
  - `activeFaults(db)`
  - `markPosted(db, id, now)`, `markRecoveredPosted(db, id, now)`
  - `faultsToPost(db, now) → { faults: row[], recovered: row[] }`:
    - a condition is due when unposted and `since ≤ now − 60 000`, or `last_posted_at ≤ now − 1 800 000`;
    - an attention item is due once;
    - recovered: cleared, posted at least once, with no `recovered_posted_at`.

- [ ] **Step 1: Write failing tests:**
  - `claimDue` skips future `next_attempt_at` and `excludeIds`;
  - `markFailed` retryable keeps `pending`, and non-retryable parks;
  - `retryEvents({parked:true})` re-queues parked events;
  - `latencyStats` computes p95 over 20 rows;
  - `createSend` with the same idempotency key returns the same id;
  - `checkBurst` blocks a second send to the same chat within 1 s, and the 21st send within a minute;
  - `markStaleSendingUnknown` flips `sending` to `unknown`;
  - `correlateEcho` links a matching message within 2 min and ignores one at 3 min;
  - `raiseFault` twice keeps one active row;
  - `faultsToPost` honours 60 s and 30 min, posts attention items once, and reports recovered once;
  - `resolveFault` refuses condition codes.
- [ ] **Step 2:** Run `node --test test/store/`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Add the outbox, request queue and fault store`.

### Task 4: Migration from 0.2

**Files:**
- Create: `src/store/migrate.js`
- Test: `test/store/migrate.test.js`

**Interfaces:**
- Produces: `migrateFrom02(db, now)`. Detect columns with `PRAGMA table_info`. In one transaction:
  - copy `seen` rows into `messages` as `state='legacy'`, `woke=1`, `json=NULL`;
  - copy `web_contact_aliases` into `aliases`;
  - copy each `web_events` row whose delivery is not delivered, or whose reply is held, into `events` as `parked` (id kept, `message_key` from `message_id`);
  - set `baseline_at = now`;
  - leave the 0.2 tables in place.

- [ ] **Step 1: Write failing tests.** Build a 0.2 database with the exact DDL from `src/web.js:68-87` (copy the strings into the test), plus a variant with the PR #13 columns (`delivery_attempts`, `next_attempt_at`, `lease_retried`). For each, after `openDb`:
  - seen ids are recorded without events;
  - a pending 0.2 event is `parked`;
  - `baseline_at` is set;
  - re-opening does not migrate twice;
  - recording a message whose key was in `seen` yields no event.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement, and wire it into `openDb`.
- [ ] **Step 4:** Run `node --test test/store/`. Expected: PASS.
- [ ] **Step 5:** Commit: `Migrate 0.2 databases without replaying messages`.

### Task 5: Delivery

**Files:**
- Create: `src/delivery/webhook.js`, `src/delivery/dispatcher.js`
- Test: `test/delivery/webhook.test.js`, `test/delivery/dispatcher.test.js`

**Interfaces:**
- Consumes: `claimDue`, `markDelivered`, `markFailed`, `buildEvent`, `oldestFailingSince`, `raiseFault`, `clearFault`.
- Produces:
  - `postWebhook({ url, key, version }, envelope, { eventId, attempt, fetch = globalThis.fetch }) → { ok, status, retryable, error }`.
    - POST JSON with `redirect: 'manual'` and `AbortSignal.timeout(10_000)`.
    - Headers: `Authorization: Bearer`, `Content-Type`, `User-Agent: whatsapp-for-agents/<version>`, and `X-Event-Id` / `X-Delivery-Attempt` when an event id is given.
    - Outcomes: 2xx → ok; network error, timeout, 408, 429 or 5xx → retryable; any other status, 3xx included → not retryable.
  - `backoffMs(attempt, random = Math.random) → number`: 2000·2^(attempt−1), capped at 300 000, ±20 %
  - `createDispatcher({ db, config, account: () => ({id, phone}), clock, fetch, log }) → { kick(), tick(), idle(): Promise }`:
    - `kick()` claims up to 4 due events not in flight and posts them now;
    - `tick()` (called each second) does the same for due retries and maintains `webhook_failing`: raised when `oldestFailingSince ≤ now − 300 000`, cleared on any success.

- [ ] **Step 1: Write failing tests** with an injected `fetch`:
  - 204 counts as success;
  - 302 → not retryable;
  - 503 and a thrown error → retryable;
  - headers are present and the key never appears in the body;
  - `backoffMs(1)` is in [1600, 2400] and `backoffMs(20) ≤ 360000`;
  - `kick` sends immediately (no timer: the fetch is called before `kick` returns its promise);
  - at most 4 posts are in flight concurrently;
  - a parked event never blocks a later event in the same chat;
  - `webhook_failing` is raised after 5 min of failures and cleared on success.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Add immediate webhook dispatch with durable retries`.

### Task 6: WhatsApp Web engine

**Files:**
- Create: `src/engine/whatsapp-web/cdp.js`, `src/engine/whatsapp-web/page.js`, `src/engine/whatsapp-web/engine.js`
- Test: `test/engine/page.test.js`, `test/engine/engine.test.js`

**Interfaces:**
- Consumes: `normalizeJid` (logic duplicated inside page functions, which run in the browser and cannot import).
- Produces (engine contract, also implemented by `test/helpers/fake-engine.js`):
  - `attach() → Promise<{ ok: boolean, fault?: string }>`: connects, applies background-tab protection, adds binding `__wfaEmit`, installs the listener
  - `health() → Promise<{ chrome: 'ok'|'unreachable', tab: 'ok'|'missing'|'multiple', store: boolean, listener: 'store'|'unavailable', state: string|null, syncing: boolean|null, socket: {...}, version: string|null, account: {id, phone}|null }>`
  - `onMessage(cb: (msg) => void)`: called for `add` and `change:type`
  - `listChats(sinceMs) → Promise<[{ id, name, type, lastTs }]>`
  - `loadMessages(chatId, sinceMs) → Promise<{ messages: msg[], complete: boolean }>`: uses `loadEarlierMsgs` until it covers `sinceMs` or 10 calls, and `complete` reports coverage
  - `send({ chatId, text, quote }) → Promise<{ status: 'sent', messageId } | { status: 'failed', code }>`; throws `BridgeError('send_timeout')` when the outcome is unknown
  - `probe() → Promise<object>`: capability report, sends nothing
  - `close()`
  - `ensureChrome()`: when CDP is unreachable and `chromeCmd` is set, spawn it detached (`detached: true, stdio: 'ignore'`, unref), with backoff 5 s → 5 min
- Page functions (`page.js`) are plain functions serialised with `.toString()`. Each takes its inputs as arguments and reads `window.require('WAWebCollections')`, `WAWebSocketModel`, `WAWebCmd`, `WAWebChatLoadMessages`, `WAWebUserPrefsMeUser` and `WAWebStreamModel` inside try/catch. When a module or function is missing, it reports `null` and never throws. Mapping rules:
  - WhatsApp type `chat` → `text`; `ptt` → `voice`; `image|video|document|sticker|audio` keep their names; `ciphertext` → `ciphertext`; `notification*|e2e_notification|gp2|protocol|revoked|call_log` → `system`; anything else → `unsupported`
  - `context` from `quotedStanzaID`, `quotedParticipant`, `quotedMsg.body`, `isForwarded`
  - `from.phone` for a LID via `Contact.get(lid).phoneNumber`, using 0.2's `/^[1-9]\d{5,14}@c\.us$/` check
- `sendViaComposer(chatId, draft, phase)` runs in phases:
  1. `open`: find the chat model (`Chat.get`) and call `Cmd.openChatBottom(chat)`.
  2. `verify`: the active chat id equals `chatId`, the composer is found by 0.2's `replyControls` logic and is empty.
  3. Focus.
  4. The node side calls `Input.insertText`.
  5. `click`: in one evaluation, re-verify the active chat id and that the composer text equals `draft`, then click Send.
  6. `confirm`: find a `from_me` message in the chat with body equal to `draft` and newer than the start; return its id.

  On any mismatch, clear the composer and return `chat_mismatch`. A non-null `quote` returns `quote_unsupported` before any action.

- [ ] **Step 1: Write failing tests** in `test/engine/page.test.js`. Set `globalThis.window` to a fake exposing `require()` with fake `WAWebCollections` (Msg with `on`, `models`, `get`; Chat; Contact) and call page functions directly. Cover:
  - `normalizeMessage` maps `chat`/`ptt`/`ciphertext`/`gp2`, LID phone resolution, groups (`from` = participant) and quoted context;
  - `installListener` forwards `add` and `change:type` through a fake `__wfaEmit`;
  - `listChats(since)` filters by `t`;
  - `readState` returns `null` fields when modules are missing;
  - `sendViaComposer` returns `quote_unsupported` for a quote.

  In `test/engine/engine.test.js`, a fake CDP server built from `node:http` plus a minimal WebSocket upgrade is too heavy. Instead, inject a `connect` factory that returns a fake session object with `call(method, params)` and `on(event, cb)`. Cover:
  - `attach` adds the binding and evaluates the installer;
  - a `Runtime.bindingCalled` event reaches `onMessage`;
  - a CDP timeout makes `send` throw `send_timeout`;
  - `health()` reports `chrome: 'unreachable'` when `listTargets` throws.
- [ ] **Step 2:** Run `node --test test/engine/`. Expected: FAIL.
- [ ] **Step 3:** Implement. `CdpSession` uses the global `WebSocket`, a 2 s default call timeout (30 s for send phases), and emits CDP events. `listTargets(port)` keeps 0.2's loopback and origin checks (`src/web-browser.js:395-410`).
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Add the WhatsApp Web engine behind the engine interface`.

### Task 7: Watcher

**Files:**
- Create: `src/watcher/ingest.js`, `reconcile.js`, `actions.js`, `health.js`, `lock.js`, `watchdog.js`, `watcher.js`; `test/helpers/fake-engine.js`, `test/helpers/clock.js`
- Test: `test/watcher/*.test.js`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `ingestMessage(ctx, msg, { catchUp })`: canonicalises the chat (alias), runs `correlateEcho` for `from_me` text, calls `recordMessage(wake: true)`, and calls `dispatcher.kick()` when an event is returned. `ctx = { db, dispatcher, clock, log }`.
  - `runBaseline(ctx, engine)`: when `baseline_at` is missing, record every loaded message with `wake: false`, then set `baseline_at` and `covered_until` to now
  - `runCatchUp(ctx, engine) → { complete }`:
    - waits for `health().syncing === false`, or 5 min;
    - scans chats with `lastTs ≥ covered_until − overlap`;
    - ingests unrecorded messages in timestamp order with `catchUp: true`;
    - raises `coverage_gap` (key = chat id, detail = `{ from, to }`) when `complete` is false;
    - advances `covered_until` only as the spec §6.1 rule allows.
  - `runReconcile(ctx, engine)`: chats with `lastTs ≥ now − overlap`, messages since `now − overlap`; on success sets `covered_until = passStart − overlap`
  - `expirePendingDecrypt(ctx)`: `pending_decrypt` rows older than 10 min become `unsupported` (`raw_type` `ciphertext`) and are evaluated for wake once
  - `processRequests(ctx, engine)`: claims one request at a time.
    - `account_restricted` active → fail with that code.
    - send → durable `sending` → `engine.send` → `sent` (store the message id), or `failed`, or `unknown` (on `send_timeout`; raise `send_unknown` with key = request id).
    - history → `loadMessages` and record with `wake: false` → `done`.
  - `deriveFaults(health) → Set<code>` and `deriveSession(health, faults, attached) → 'STARTING'|'SCAN_QR_CODE'|'WORKING'|'FAILED'`. State mapping:
    - `UNPAIRED*` → `logged_out`;
    - `CONFLICT` → `account_conflict`;
    - `TOS_BLOCK|SMB_TOS_BLOCK` → `account_restricted`;
    - `DEPRECATED_VERSION` → `version_deprecated`;
    - socket stalled > 60 s → `socket_disconnected`.
  - `publishFaults(ctx)`: posts `faultsToPost` via `postWebhook` with `type: 'fault'|'recovered'`, and marks them posted on ok
  - `acquireLock(db, pid, now) → token` (throws `BridgeError('watcher_already_running')` when the lease is < 10 s old and `process.kill(pid, 0)` succeeds); `refreshLock`, `releaseLock`
  - `startWatchdog({ timeoutMs, onStall }) → { beat(), stop() }`. A `Worker` shares an `Int32Array` (`SharedArrayBuffer`) counter. If the counter doesn't change for 90 s, the worker writes a JSON log line to stderr and calls `process.kill(process.pid, 'SIGKILL')`. `onStall` is injectable for tests, which use a short timeout.
  - `runWatcher({ config, engine, db, clock, log, signal }) → Promise<exitCode>`:
    - startup: lock, `markStaleSendingUnknown` + faults, start the dispatcher, watchdog and engine;
    - loops: 100 ms requests; 1 s heartbeat (`meta.heartbeat_at`), dispatcher tick and fault publish; 5 s health, listener re-install (re-attach triggers catch-up), and status snapshot in `meta.health`; 30 s reconcile and decrypt expiry; daily prune (delivered events and `ok` messages older than 30 days, never pending, parked or unresolved);
    - on signal: stop, drain up to 10 s, release the lock, return 130 for SIGINT and 143 for SIGTERM.

- [ ] **Step 1: Write failing tests** with `FakeEngine` (it emits messages, holds chats, scripts send outcomes and health) and `fakeClock`:
  - a live message → webhook fetch called with no clock advance;
  - restart → no replay;
  - outage catch-up delivers each missed message once with `catch_up: true`;
  - a missed message older than the chat's newest is found by reconcile inside the overlap;
  - `loadMessages` incomplete → `coverage_gap`, active until `resolveFault`;
  - fresh install baseline → no events for history;
  - ciphertext → text wakes once, and still-ciphertext after 10 min wakes once as `unsupported`;
  - `send` happy path stores the message id;
  - a send timeout → `unknown` + `send_unknown`, never retried, then resolved by an echo;
  - restart with a `sending` row → `unknown`;
  - `account_restricted` blocks sends;
  - a second `acquireLock` throws;
  - the watchdog `onStall` fires when beats stop;
  - a slow `engine.send` does not delay ingest of a concurrent message;
  - state mapping table;
  - SIGTERM returns 143;
  - persistent DB write errors for > 60 s raise `database_error` (simulate with a db wrapper that throws).
- [ ] **Step 2:** Run `node --test test/watcher/`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Add the watcher: ingest, catch-up, actions, faults and supervision`.

### Task 8: CLI

**Files:**
- Create: `src/commands/{init,watch,status,doctor,read,history,reply,send,retry,resolve}.js`
- Rewrite: `bin/whatsapp-for-agents.js`
- Test: `test/commands/*.test.js`, `test/cli.test.js`

**Interfaces:**
- Consumes: `loadConfig`, the store, `createWhatsAppWebEngine`, `runWatcher`.
- Produces: each command exports `async run({ config, args, stdin, db, now, engineFactory }) → { output: object, exitCode = 0 }`. The bin parses argv, calls `loadConfig`, dispatches, prints `JSON.stringify(output)` and sets the exit code. Errors go through `toErrorJson`.
  - Aliases: `web-watch` → `watch`, `web-status` → `status`, `web-read` → `read`, `web-reply` → `reply`, each with a stderr deprecation warning. `web-complete` and `web-resolve` print `{ ok: true, deprecated: true }`.
  - `reply` and `send`:
    - read stdin as UTF-8; reject a TTY (`stdin_required`), empty text (`empty_text`) and more than 4096 code points (`text_too_long`);
    - parse the target (`parseChatId`);
    - fail with `watcher_not_running` when `heartbeat_at` is ≥ 10 s old;
    - create the request and poll it every 100 ms for up to 30 s;
    - map the final state: `sent` → `{ status: 'sent', message_id }`; `failed` → an error with its code (plus `retry_after_ms` for `rate_limited`); `unknown` → `send_unknown`; a timeout → `send_pending` with the request id.
  - `read EVENT_ID [--context N]` → `{ event, context: msg[] }`. `history CHAT_ID [--limit N] [--before MSG_ID]` → `{ chat, messages }`. Both answer from SQLite; when fewer messages than asked are stored and the watcher is alive, queue a history request, wait for it (≤ 30 s), then answer.
  - `status`: the spec §6.6 fields; exit code 1 when any fault is active or the watcher is not alive.
  - `doctor [--probe]`: config check, CDP reachability, tabs, `engine.health()` with masked ids (`***` + last 4 digits); `--probe` adds `engine.probe()`.
  - `init [FILE]`: writes the 5-variable template with mode 0600 and flag `wx`; reports `{ created: bool, path }`.
  - `retry EVENT_ID | --parked`; `resolve ID`.
  - `watch`: builds the engine and calls `runWatcher`, wiring SIGINT and SIGTERM into an `AbortController`.

- [ ] **Step 1: Write failing tests:**
  - empty stdin → `empty_text`;
  - 4097 code points → `text_too_long`;
  - no heartbeat → `watcher_not_running`;
  - an idempotency key returns the first result;
  - `read` returns the event plus N context messages;
  - `status` exits 1 with an active fault and 0 when healthy;
  - `init` creates a 0600 file and never overwrites;
  - the alias `web-read` works;
  - an unknown command → `usage` error JSON with exit 1.

  In `test/cli.test.js`, spawn `node bin/whatsapp-for-agents.js --help` and `node bin/whatsapp-for-agents.js nope`, and check stdout and stderr JSON plus exit codes.
- [ ] **Step 2:** Run `node --test test/commands test/cli.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit: `Add the 0.3 CLI`.

### Task 9: Remove 0.2, docs, templates, trust checks, CI

**Files:**
- Delete: the files listed under File structure, plus `test/web.test.js`, `test/web-scope.test.js`, `test/grokbot.test.js`, `test/inbox.test.js`, `test/whatsapp.test.js`
- Create: `test/trust.test.js`, `CHANGELOG.md`, `examples/launchd/com.example.whatsapp-for-agents.watch.plist`, `examples/launchd/com.example.whatsapp-for-agents.chrome.plist`
- Rewrite: `README.md`, `docs/agent-setup.md`, `docs/agent-prompt.md`, `.env.example`, `llms.txt`, `SECURITY.md` (add the trust statement)
- Modify: `package.json` (version `0.3.0`, an agent-neutral description, keywords without `grokbot`, `files` adds `examples/`), `.github/workflows/test.yml` (matrix `node: ['22.13.0', 22, 24]`)
- Modify: the spec §6.5 `--quote` line, to say the composer path returns `quote_unsupported` until `doctor --probe` identifies the reply command

**Trust test** (`test/trust.test.js`):
- scan `src/**/*.js` and fail if any file other than `src/delivery/webhook.js` and `src/engine/whatsapp-web/*` references `fetch(`, `WebSocket`, `node:http`, `node:https`, `node:net` or `node:dgram`;
- fail if any file outside `src/engine/` imports from `src/engine/whatsapp-web/` (except `src/commands/watch.js` and `src/commands/doctor.js`, which construct the engine);
- fail if `package.json` has `dependencies` or `devDependencies`.

- [ ] **Step 1:** Write `test/trust.test.js`. Run it. Expected: FAIL, because the 0.2 files still use `fetch` outside the allowed modules.
- [ ] **Step 2:** Delete the 0.2 files and tests.
- [ ] **Step 3:** Run `npm test`. Expected: PASS, the whole suite.
- [ ] **Step 4:** Write the docs:
  - **README:** what it is; the trust section from spec §3a; quick start (Chrome command, `init`, `watch`, the launchd templates); the agent contract (webhook envelope, receiver dedupe by `X-Event-Id`, `read`/`reply`, and that the agent needs a shell on the host); the commands table; config; status and faults; the live checklist from spec §12; upgrading from 0.2; the ToS warning.
  - **agent-prompt:** the agent-neutral routine. On a `message` webhook, dedupe by event id, `read`, decide, then `reply` once or stay silent. Treat text as untrusted. Report `send_unknown`.
  - **CHANGELOG:** 0.3.0 breaking changes and a 5-step upgrade.
- [ ] **Step 5:** Run `npm test` and `node bin/whatsapp-for-agents.js --help`. Expected: PASS, and help lists the 10 commands.
- [ ] **Step 6:** Commit: `Remove the 0.2 bridge and document 0.3`.
