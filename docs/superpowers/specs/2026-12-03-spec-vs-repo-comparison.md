# Phase 1 spec vs. the current repository

Compares `2026-12-03-reliable-wake-read-reply-design.md` (revision 2, the trimmed phase 1) with:
- `main` @ `f259564` (version 0.2);
- open PR #13 (`codex/critic-review-fixes`), which the spec makes the 0.3 starting point.

PRs #14–#16 are noted only where a piece can be ported.

**Legend.** `main` = in 0.2 today · `#13` = added by PR #13 · **Spec §** = where the spec covers it.

---

## 1. Have it, implemented well: keep and reuse

- **WhatsApp Web store access:** `readActiveStore` loads `require('WAWebCollections')` and reads
  `Chat`, `Msg`, `Contact` with fallbacks (`src/web-browser.js:8-132`). This is the foundation for
  the spec's listener (§4, §6.1); extend it rather than replace it.
- **LID → phone resolution:** `Contact.phoneNumber` with conflict checks (`src/web-browser.js:86-103`),
  plus the alias table that merges LID history into the phone id without replays
  (`src/web.js:26-58`). Spec §6.4 and §7 keep it.
- **Canonical message-id dedupe:** `messageKey` and the `seen` table (`src/web.js:11-16, 148-150`).
  Spec §6.1 keeps it.
- **SQLite durability:** WAL, `synchronous=FULL`, 0600 file, additive migrations guarded by
  `PRAGMA table_info` (`src/web.js:60-102`). Spec §6.6 and §11 keep it.
- **Fail-closed send verification:** the chat check and the Send click run in one synchronous
  in-page evaluation, and "sent" is confirmed through the new message id
  (`src/web-browser.js:571-660`). The critic review found no wrong-chat send path. Spec §6.5
  requirement 1 builds on it.
- **Webhook sender basics:** HTTPS only, no URL credentials, no redirects, 10 s timeout, Bearer key,
  secrets never in argv or logs (`src/grokbot.js`). Spec §6.3 keeps Bearer-only auth.
- **CDP primitives:** loopback target discovery, a timeout on every call, socket error handling
  (`src/web-browser.js:395-567`). Reuse them inside the long-lived session.
- **Socket health and WhatsApp's native reconnect** (`main`, PR #11). Spec §6.6 keeps it as the
  first recovery step.
- **Background-tab protection:** focus emulation and the lifecycle `active` state on the tab
  (`src/web-browser.js:518-523`). Spec §6.6 keeps it.
- **Private config bootstrap:** `web-init` writes a 0600 template (`bin/whatsapp-for-agents.js:53-70`).
  Spec §8 `init`.
- **Delivery recovery `#13`:** attempts and `next_attempt_at` backoff, stale `sending` reclaimed,
  `web-retry`. Reuse it, then adjust: no expiry, no per-chat ordering, 4xx → parked (§6.3).
- **Watcher resilience `#13`:**
  - fault and recovered events in both scopes;
  - `WHATSAPP_WEB_CHROME_CMD` relaunch (detached);
  - SIGINT/SIGTERM exit 130/143;
  - `busy_timeout` 5 s;
  - `faultSince`, `lastScanAt`, `watcherAlive` in status.

  This matches spec §6.6. It lives in the new `src/web-watch.js`. The watchdog must move off the
  main event loop (see §2).
- **Latency metrics** (`detected_to_webhook_ms`, `detected_to_reply_ms`, `src/web.js:116-117`).
  Spec §6.6 renames them `observed_to_dispatch_ms` / `observed_to_reply_ms` and adds percentiles.
- **Tests:** fixture-based `node:test` with no live WhatsApp. 40 tests on `main`, plus the
  `test/web-watch.test.js` suite in `#13`. Spec §12 keeps the approach.

## 2. Have it, needs refactoring

- **Ingest: screen polling → store listener (the largest change).**
  - Today: DOM bubbles are read every 750 ms. Listed mode needs a tab per chat; single-tab mode
    clicks into at most 2 chats per scan (`src/web.js:371-420, 614-673`).
  - Spec §6.1: one long-lived CDP session, `Msg` `add` and type-change listeners through
    `Runtime.addBinding`, overlapping reconciliation, catch-up from `covered_until`.
  - `#13`'s `chat_history_gap` catch-up is still screen-based and limited to the rendered window.
- **CDP session lifetime.** Today a new WebSocket opens per tab per scan, and per CLI call
  (`withPage`). Spec §5: the watcher holds one session and performs every browser action.
- **Who drives the browser for sends.** Today the CLI process drives Chrome itself. Spec §5: the
  CLI enqueues the action in SQLite and the watcher executes it.
- **Webhook payload.** Today: a content-free `{type,id,receivedAt}`, and only HTTP 200 counts as
  success (`src/grokbot.js:13, 33, 42`). Spec §6.3:
  - one payload, the full event;
  - `X-Event-Id`, `X-Delivery-Attempt`;
  - any 2xx is success; other 4xx → `parked`;
  - a documented receiver dedupe contract.
- **Delivery ordering and agent lock.** `main` blocks a chat until the agent replies or completes,
  which causes deadlocks; `#13` mitigates this with leases. Spec §6.3 drops both the agent lock and
  per-chat ordering: every event is dispatched independently and retried with no expiry. `#13`'s
  lease code goes away.
- **Batching.** Today every event is held a fixed 2 s (`enqueueBatch`, `src/web.js:197-215`).
  Spec §6.2: one event per message, dispatched immediately. No batching at all in phase 1.
- **Watchdog.** `#13` uses `performance.now()` on the main loop, which cannot fire if the loop is
  blocked. Spec §6.6: run it off the main loop (a worker thread) and kill the process on a stall.
- **`web-read`.**
  - Today: one message in listed mode, with no stored content, so the browser must still show it
    (`src/web.js:524-531`). In all mode it returns the burst only.
  - Spec §8: `read EVENT_ID --context N` answers from stored content plus the last N messages, and
    never navigates.
- **`web-reply`.**
  - Today: one reply per event, and the original incoming message must still be rendered
    (`src/web.js:570-612`, `src/web-browser.js:576`).
  - Spec §6.5: several replies, `--quote`, an idempotency key, echo correlation, no anchor needed.
- **Wake scope.** Today all mode wakes on group messages too. Spec §6.2: direct, incoming messages
  only; groups are recorded for `history`.
- **Media.** Today: type and caption, all-chats mode only; listed mode drops it (`src/web.js:178-179`).
  Spec §7: placeholders with mime type, caption, size and duration in every case.
- **Read state.** Today chats are marked read as a side effect of opening them. Spec §6.5: the
  bridge never opens chats and never marks them read.
- **Status.** `#13` adds health fields. Spec §6.6 still needs:
  - exit code 1 when any fault is active;
  - the login state, the listener state and the WhatsApp Web build;
  - `coveredUntil`;
  - outbox counts by state and the oldest pending age;
  - every undelivered event, and latency percentiles.
- **CLI config.** Today `--env-file` must be the first argument, does not override the process
  environment, and the DB path is relative to the working directory. Spec §8 and §9: the flag
  anywhere, the file wins, the DB path is relative to the env file. PR #16 has env-file precedence
  that may be portable.
- **Naming.** Today: `GROKBOT_WEBHOOK_*`, "Grok Bot" throughout the README, docs and package
  description. Spec §9 and §10: `WHATSAPP_WEB_*` names, agent-neutral docs, and the old names as
  deprecated aliases.
- **Errors.** Today: plain-text messages and exit code 1. Spec §8: JSON `{error:{code,message,retryable}}`.

## 3. Don't have it: new work

- **Step-0 live probe:** `doctor --probe` (§8, §12), built and run before anything else.
- **Store listener:** binding, re-injection on reload, 5 s heartbeat (§6.1).
- **Delayed decryption:** `pending_decrypt`, the type-change listener, the 10 min fallback (§6.1).
- **Baseline and newness rule:** record everything present at baseline as seen, plus the skew
  allowance (§6.1).
- **Overlapping reconciliation and `covered_until`** (§6.1).
- **`coverage_gap` and `send_unknown` attention faults** with `resolve ID` (§6.6).
- **Watcher-owned action queue:** CLI → SQLite → watcher → result (§5).
- **Durable send record and echo correlation:** `queued/sending/sent/failed/unknown`, an idempotency
  key, a text hash (§6.5). PR #15 has a `web_sends` table to start from.
- **Send targeting checks:** exact ids, number exists, no broadcast or channels (§6.4).
- **New commands:** `history`, `send` (portable from PR #15), `resolve ID`, `retry --parked` (§8).
- **Burst limit:** 1 s per chat, 20 per minute (§6.5).
- **Single-instance lock** (§5).
- **`database_error` fault** (§6.6).
- **Retention:** daily pruning that never drops pending work (§6.6).
- **Migration to 0.3:** `baseline_at`, both 0.2 schemas, undelivered events imported as `parked` (§11).
- **macOS launchd templates** for the watcher and Chrome (§3).
- **Revision 3 additions:**
  - trust rules and the egress test (§3a, §12);
  - `SECURITY.md` and code scanning;
  - the engine boundary (§5);
  - the `session` state and the WhatsApp Web state faults (§6.6);
  - waiting for the syncing-done signal before catch-up (§6.1);
  - `engine` and `account` in the webhook envelope (§6.3).
- **CI matrix:** add Node 22.13.0 (§12).
- **Soak test:** 7 days unattended before the 0.3.0 release (§12).

## 4. Have it, not in phase 1: verdict

**Remove, as the spec says**
- **Cloud API receiver** (`src/service.js`, `src/whatsapp.js`, `src/inbox.js`, `serve`/`status`/`resolve`/
  `preview`/`grokbot`). A wake-only side path with no read or reply and no docs.
- **Listed mode** (a tab per chat). It doesn't scale, and the store listener covers every chat.
- **The policy layer** (owners, reply policy, no-reply, approval tokens, `trusted` / `replyAllowed`).
  Nothing replaces it: the reply guard was dropped in revision 2. Wrong-chat safety comes from
  exact-id targeting and the verified send path; the remaining risk is noted in spec §15.
- **The per-chat agent lock and `held` states,** with `web-complete` and `web-resolve` for events.
  They were the source of the C2–C4 deadlocks.
- **Single-tab navigation machinery:** sidebar candidates, row hints and verified rows
  (`web_candidates`, `web_verified_rows`), parking after 6 attempts, view restore
  (`src/web-scope.js`, `src/web.js:614-673`). `openVerifiedChat` survives only if the composer send
  path needs it.
- **Contact-drawer identity fallback** (`src/web-browser.js:200-212`). A weak identity source
  (review M7); the store gives ids directly.
- **SQLite browser lock** (`withBrowserLock`). The watcher owning the browser replaces it.
- **`web-unread`, `web-list`, `web-approve`.** `doctor` keeps the masked diagnostics; a `chats`
  command comes in phase 1.5.
- **DOM bubble parsing** (`src/web-browser.js:134-330`). No DOM fallback in revision 2, so delete
  it. Keep the composer controls (including the English/Hebrew Send selector) only if the composer
  send path is used.

**Defer to phase 1.5 (spec §17)**
- **Group context from PR #14:** per-message sender resolution and mention/quote detection. Useful
  once group wake returns.

---

## Summary

- **Reuse** the store access, LID linking, dedupe, SQLite layer, send verification, CDP primitives,
  socket self-heal, background-tab protection, and most of PR #13's recovery code.
- **Rebuild** ingest, the CDP session model, delivery semantics (no expiry, no ordering), the
  read/reply commands, the watchdog, and status.
- **Add** the live probe, delayed decryption, overlapping reconciliation, coverage gaps, echo
  correlation, the single-instance lock.
- **Remove** the Cloud path, listed mode, the policy layer, the navigation machinery, the agent
  lock, and DOM parsing.
