# Phase 1 design: reliable wake, read, reply

Status: **final, approved by the owner** · Date: 2026-12-03 · Target version: 0.3.0 (breaking)

This is the single source of truth for 0.3. It merges three earlier documents:
- the design itself;
- an independent review, which the owner chose to follow in full (§14);
- a comparison with the 0.2 code, now the implementation map (§19).

**History**
- **Revision 1:** the full design from the product brainstorm.
- **Revision 2:** trimmed to the minimal phase 1 from the independent review. Everything cut is
  listed in §17 (phase 1.5) or §10 (removals).
- **Revision 3:** borrowed proven concepts from mature open-source WhatsApp bridges (GOWA, WAHA,
  whatsapp-web.js, whatsmeow; §4a) without adopting their code, and added the trust rules (§3a).
  The owner chose to keep this project as their own small, auditable bridge rather than run
  third-party code that holds their WhatsApp session.
- **Final:** merged into this one document, with the send path settled (§6.5) and in-flight PRs
  resolved (§13).

## 1. Intent

`whatsapp-for-agents` is an open-source bridge that wraps a logged-in WhatsApp Web session so an AI
agent (Grok Bot or any other assistant agent) can talk to people over WhatsApp.

The bridge does one job: **wake the agent the moment a message arrives, let it read the
conversation, and let it reply.** All judgment stays in the agent:
- who matters;
- what to answer;
- whether to tell the owner about something, which happens inside the agent's own app, not over WhatsApp.

The project must stay **super simple**: a thin set of commands that wrap WhatsApp Web. No policy
engine, no trust model, no product logic.

**Why now:** today's bridge (0.2) reads the rendered screen of open tabs, every 750 ms. It needs one
tab per chat, or it clicks into chats. It can silently stop delivering. A production outage on
2026-12-03 lost messages for hours with no alert. Reliability is the product.

**An honest cost.** The bridge depends on WhatsApp Web's private internals. Zero npm dependencies
does not make that cheap: this project owns an unofficial WhatsApp adapter and must fail loudly
whenever those internals change.

### Who uses it (generic roles)

- **Owner:** runs the bridge and the agent, and receives the agent's reports in the agent's app.
- **Assistant account:** the WhatsApp account logged in through Chrome. It may be a dedicated number
  or the owner's own account. The design must work for both.
- **Contacts:** people who message the assistant account directly.
- **Owner-started conversations:** the owner sends the first message from the assistant account
  (for example, to a company's customer-success rep). When the other side answers, that incoming
  message wakes the agent, and `history` shows the owner's opening message.

## 2. Goals, non-goals, anti-goals

**Goals (phase 1)**
1. **No silent loss.** Every incoming direct message that WhatsApp Web makes available is captured
   and wakes the agent, including messages that arrived while the bridge, Chrome or the network was
   down (caught up on recovery). When the bridge cannot prove it covered a period, it says so: a
   `coverage_gap` fault that keeps `status` unhealthy until the owner resolves it (§6.6). It never
   claims an exact count of messages it could not see.
2. **Duplicates are rare and identifiable.** The bridge dedupes by message id, so one message
   produces one event. Webhook delivery is at-least-once: a delivery whose 2xx response is lost is
   sent again with the same event id. The receiver must dedupe by event id (§6.3).
3. **Real time: the agent is invoked immediately.**
   - When a message reaches WhatsApp Web's store, the bridge commits it to SQLite and sends the
     webhook at once. There is no batching, no polling interval and no queue in front of it.
   - **Target:** from the bridge observing the message to the webhook request leaving the bridge,
     including the durable commit, p95 ≤ 300 ms and p99 ≤ 1 s on a healthy host.
   - Measured locally (`observed_to_dispatch_ms`). Sender timestamps are not used to validate it.
   - Anything that adds latency on this path is a bug. Reconciliation and catch-up are safety nets,
     never the normal path.
4. **Never silent.** A fault the bridge cannot fix itself is visible in `status` and in the log
   within ~60 s, and is posted to the webhook when the webhook works.
5. **Scalable.** One Chrome tab covers every chat. No tab per chat, and no clicking into chats to read them.
6. **Unattended.** Runs for weeks under a supervisor, survives restarts, sleep, Chrome crashes and
   WhatsApp Web reloads.
7. **Isolated.** One failing event or slow send never blocks other events or ingestion.
8. **Simple API.** A handful of CLI commands with JSON in and out, usable by any agent that has a shell.

**Non-goals (phase 1)**
- Waking on group messages (groups are recorded and readable; see §17 for group wake).
- Reactions, typing indicators, read receipts, batching (§17).
- Media download or upload (only placeholders with metadata).
- Audio transcription and voice replies (phase 2).
- Edits, deletes, polls, location, vCards, view-once, status/stories, channels.
- Any trust, approval or allowlist logic in the bridge.
- Hosts other than one documented macOS setup (§17).
- Multiple WhatsApp accounts per bridge, and multiple agents per bridge.

**Anti-goals (failure even if it "works")**
- Messages lost or delayed without anyone being told.
- The agent's text landing in a chat other than the one it targeted.
- A message from the bridge itself waking the agent (loops).
- The bridge spamming: unbounded sends, or retries that re-send messages.
- Setup that needs more than: install, start Chrome, scan QR, fill a short env file, start the watcher.
- Personal names or personal details anywhere in the repo (it is open source).

## 3. Constraints

- **Runtime:** Node.js ≥ 22.13, ESM, `node:sqlite`, `node:test`. No npm runtime dependencies (a
  dev-only dependency needs an explicit reason).
- **Browser:** Chrome or Chromium, headed, driven over CDP. The debugging port is bound to
  `127.0.0.1` only, with a dedicated browser profile. The QR is scanned in that Chrome window.
- **Interface:** CLI only. No network listener is opened by the bridge.
- **Host (phase 1):** one documented setup, macOS with a launchd template for the watcher and for
  Chrome. Other hosts may work but are undocumented until phase 1.5.
- **The agent needs a shell on the bridge host.** The webhook only wakes the agent; reading and
  replying are CLI commands. The agent runs on the same host, or runs the commands over SSH. The
  README must say this plainly.
- **Naming:** agent-neutral and person-neutral. Env vars use the `WHATSAPP_WEB_` prefix.
- **ToS:** automating WhatsApp Web is not an official WhatsApp integration. The README must say so
  and recommend a dedicated number. The bridge ships a fixed burst limit on sends (§6.5).

## 3a. Trust and supply chain

Whatever runs the bridge holds the WhatsApp session: it can read every chat and send as the
account. Trust is therefore a feature, and the reason this project exists next to larger
alternatives. Requirements:

- **Small enough to audit in an afternoon.** Zero npm runtime dependencies stays a hard rule. A
  new dependency needs an explicit reason in the PR.
- **Known egress only.** The bridge makes exactly two kinds of connection:
  - CDP to Chrome on `127.0.0.1`;
  - HTTPS POSTs to the configured webhook URL.

  No telemetry, analytics, update checks or crash reporting, ever. The README states this, and a
  test enforces it (§12). WhatsApp traffic itself is made by WhatsApp's own code in Chrome, not by
  the bridge.
- **Session never leaves the machine.** The bridge never reads, copies or uploads the Chrome
  profile or WhatsApp keys. Message content goes only to the webhook, and the SQLite file is 0600.
- **Nothing listens on the network.** No HTTP server and no TCP port (§5).
- **Secrets are never generated silently.** The webhook key is required; the bridge never invents
  a random one per process (a pattern seen elsewhere that breaks verification after restarts).
- **Release hygiene:**
  - tagged releases with a changelog;
  - a `SECURITY.md` with a private reporting path;
  - CI on every PR;
  - GitHub's dependency and code scanning enabled;
  - an OpenSSF Scorecard badge as a public signal.
- **Pin and verify.** The README tells owners to install a tagged release and read the diff before
  upgrading. There is no auto-update.

## 4. Approaches considered

1. **Keep reading the rendered screen** (0.2's design: DOM polling, a tab per chat, or single-tab
   navigation). Rejected: it clicks into chats (≤2 per scan), marks things read, is fragile to UI
   changes and cannot scale. This is the root of today's reliability problems.
2. **Listen inside WhatsApp Web's in-memory store (chosen).**
   - One long-lived CDP session to one WhatsApp Web tab injects a small listener on WhatsApp Web's
     own message collection (`require('WAWebCollections').Msg`) and pushes each new or changed
     message to the watcher through `Runtime.addBinding`.
   - Overlapping reconciliation and a catch-up on every (re)attach cover anything the listener missed.
   - Builds on code the repo already has: `readActiveStore` in `src/web-browser.js` already loads
     `WAWebCollections` and reads `Chat`, `Msg` and `Contact`.
   - Keeps the existing linked-device session.
3. **Switch to a protocol library with no browser (Baileys).** Most robust, with no Chrome to
   babysit. Rejected for phase 1: it is a full rewrite, adds a large dependency, needs a new device
   link, and carries a higher ban and ToS risk. It may become an alternative engine later behind the
   same CLI.

4. **Adopt an existing open-source bridge (GOWA, WAHA, Evolution API).** They already offer
   webhooks, storage and send APIs. Rejected for this project:
   - their code, and that of their dependency trees, would hold the owner's session (§3a);
   - GOWA and Evolution re-implement the WhatsApp protocol (whatsmeow, Baileys), which may be easier
     for WhatsApp to tell apart from a real client than WhatsApp's own Web code;
   - none promises the guarantees this spec needs: no expiry on undelivered work, coverage gaps
     reported instead of hidden, echo-safe sends, an agent-first CLI.

   Their good ideas are borrowed instead (§4a).

A whatsapp-web.js-style library is option 2 packaged with a Puppeteer dependency. We keep our own
thin implementation, and use whatsapp-web.js as a reference for how the store behaves (for
example, its handling of ciphertext messages and reactions).

## 4a. Concepts borrowed from prior art

Concepts only; no code is copied.

| Concept | Source | Where |
|---|---|---|
| One API in front of swappable engines | WAHA (WEBJS / NOWEB / GOWS) | §5 engine boundary |
| A named session state machine | WAHA session status | §6.6 `session` |
| WhatsApp's own connection states as faults (conflict, ToS block, unpaired) | whatsapp-web.js `change_state`, WA-JS | §6.6 fault codes |
| Surfacing WhatsApp's own limits (reach-out timelock, message caps) | WAHA `session.status` data | §6.6 `account_restricted` |
| Wait for the offline-delivery-done signal before claiming catch-up | whatsmeow / whatsapp-rust "offline" stanza | §6.1 catch-up |
| Own account and engine in every webhook envelope | WAHA `me`, `engine` | §6.3 envelope |
| Dotted event names (`message`, `message.reaction`, …) | GOWA webhook events | §6.3, §17 |
| Ciphertext messages changing type later | whatsapp-web.js | §6.1 (revision 2) |

Deliberately **not** copied: multi-session dashboards, message-broker integrations, a network API
by default, and silently generated secrets.

## 5. Architecture

```
Chrome (one WhatsApp Web tab)
   │  CDP (loopback, long-lived session owned by the watcher)
   ▼
watcher process ──► SQLite (messages, events, outbox, sends, faults)
   │                    ▲
   │ HTTPS webhook      │ CLI commands (read / history / reply / send / ...)
   ▼                    │
agent ──────────────────┘  (runs the CLI on the bridge host)
```

- **One watcher, enforced.** The watcher takes a single-instance lock at startup (an OS file lock,
  or a SQLite lease row with pid and heartbeat; builder's choice). A second watcher exits with
  `watcher_already_running`.
- **The watcher owns the browser.**
  - It holds the only long-lived CDP session and performs every browser action, including sends.
  - CLI commands never drive Chrome themselves. Read commands answer from SQLite or ask the watcher.
    `reply` and `send` enqueue a request in SQLite and wait for the watcher's result (default
    timeout 30 s).
  - This serialises browser work without a lock dance.
- **Ingestion is never blocked by actions.** The binding handler only normalises, commits and
  dispatches. Sends run on their own queue. Every CDP call has a timeout, so a slow send cannot
  stall the listener or reconciliation.
- **Engine boundary (borrowed from WAHA).** Everything that touches WhatsApp sits behind one small
  internal interface:
  - `attach` and `health`;
  - an `onMessage` stream, with type changes included;
  - `listChats` and `loadMessages` (for reconciliation, catch-up and `history`);
  - `send`.

  The CLI, SQLite layer, delivery and events never touch CDP directly. Phase 1 ships one engine,
  `whatsapp_web`. This is a module boundary, not a plugin system. It keeps a protocol engine
  (§18) possible later without changing the CLI, events or database.
- **Builder's choice:** how the CLI waits for results. SQLite polling at ~100 ms is the default;
  a local unix-domain socket is allowed. **No TCP port.**
- If the watcher is not running, `reply` and `send` fail fast with `watcher_not_running`.

## 6. Behaviour

### 6.1 Ingest

- **Listener.** On attach, inject listeners on `Msg`:
  - `add`, for new messages, including the assistant account's own sends from the phone;
  - type changes (`change:type` or equivalent), for messages that first arrive as ciphertext.

  Each message is normalised (§7) and passed through a CDP binding. Re-inject after every page
  reload. Detect reloads through a binding heartbeat every 5 s.
- **Delayed decryption.** A message whose type is still ciphertext ("waiting for this message") is
  **not** recorded as seen.
  - It is recorded as `pending_decrypt` and ingested normally once it turns into a real type.
  - The listener's type-change handler and reconciliation both pick it up.
  - If it is still ciphertext after 10 min, it is delivered once as `type: "unsupported"` with
    `raw_type: "ciphertext"`, so the agent knows a message arrived that it cannot read. It is never
    delivered twice.
- **Baseline.** On the first successful attach of a fresh install, every message already in the
  store is recorded as seen without waking, and `baseline_at` is stored. On upgrade from 0.2,
  `baseline_at` is the upgrade time (§11), and the migration marks the baseline as owed: the
  same pass runs once on the first attach (whichever command opened the database first) without
  moving `baseline_at`. So history present at install never wakes the agent.
- **What counts as new.** A message is *new*, and may wake the agent, only if both hold:
  1. its canonical id is not already recorded;
  2. its message timestamp is ≥ `baseline_at − 5 min` (clock-skew allowance between phone and host).

  Everything else is recorded without waking.
  - Messages loaded from history (catch-up, `history`) follow the same wake rules, but only wake
    if newer than `covered_until − overlap`. Messages older than the 30-day retention never wake.
  - Order does **not** decide newness. A late message from a sender who was offline, with an older
    timestamp than messages already seen, still wakes.
  - Older history pulled in by sync or by scrolling up is older than the baseline, or already
    recorded, so it never wakes.
  - The store's `isNewMsg` flag may be used as a hint, never as the rule.
- **Overlapping reconciliation (every 30 s).**
  - For every chat whose last activity is within the overlap window (default 15 min), read its
    messages from the store within that window and ingest the unrecorded ones.
  - The scan does **not** depend on a chat's newest timestamp advancing. A missed message older than
    the chat's newest one is still found while it is inside the window.
  - Each successful pass advances `covered_until` (the time up to which every chat has been
    verified) to the pass start minus the overlap.
- **Catch-up on every (re)attach.**
  - Scan every chat with activity after `covered_until − overlap`, and ingest unrecorded messages
    in timestamp order. There is no fixed time cutoff: an outage of any length is caught up.
  - Catch-up must not open chats or mark them read.
  - If a chat's messages for that period are not loaded in the store, use the store's own
    "load earlier messages" call. If that fails or cannot reach back far enough, raise a
    `coverage_gap` fault for that chat with the uncovered time range (§6.6). Never guess.
  - **Wait for offline delivery to finish (borrowed from whatsmeow).** After a reconnect,
    WhatsApp delivers queued messages in a burst before the client reports it is fully synced.
    Catch-up starts only once WhatsApp Web has left its syncing state (the stream or socket state
    the probe identifies, §12). If that signal never comes within 5 min while the socket stays
    connected, catch-up runs anyway and the pass does not advance `covered_until`. An unreadable
    syncing signal counts as synced only while the socket reports `CONNECTED`.
  - **Never while offline.** While the socket is down (or the tab detached), no coverage pass
    starts: the catch-up stays owed and starts once the socket is back. A pass that loses the
    connection is abandoned. Gaps found in a pass are raised as `coverage_gap` only if the
    connection is still settled when the pass ends, so an outage never leaves false gaps behind.
  - `covered_until` only advances once catch-up has succeeded for every chat, or every remaining
    chat has an open `coverage_gap`.
- **Prove it live first.** Capture through `add`, type changes and history loading must be shown to
  work on a real account (§12, step 0) before the rest of the CLI is built.
- **Dedupe:** by canonical message id (`chat` + WhatsApp message id; keep `messageKey`
  normalisation from 0.2). Recording the message and enqueuing its event happen in one transaction.
- **Recorded but never woken:** group messages, the assistant account's own messages (from the phone
  or from the bridge), reactions, system messages, edits, revokes and unknown types. All are
  readable through `history`.
- **Ignored entirely:** `status@broadcast`, newsletters and channels.
- **No DOM fallback.** If the store or listener is unavailable (WhatsApp Web changed its internals),
  raise `listener_unavailable` and stop claiming coverage. There is no second ingestion engine.

### 6.2 Wake rules

A message wakes the agent only if it is new (§6.1) and all of these hold:
- it is in a **direct chat** (`@c.us`, or `@lid` for a direct contact);
- it is **incoming** (not `from_me`);
- its type is text, quoted reply, media placeholder (image, video, document, sticker), voice note
  or audio placeholder, or undecryptable after 10 min (§6.1).

Consequences:
- **Loops are impossible by construction:** nothing the assistant account sends ever wakes the
  agent, so the bridge's own sends cannot either.
- **One event per message, always.** A burst of three messages produces three webhooks, each sent
  at once. Each `read` returns recent context, so the agent sees the whole burst whichever event it
  handles. Catch-up messages are also one event each, with `catch_up: true`.
- 0.2's fixed 2 s hold (`enqueueBatch`) is removed.

### 6.3 Webhook delivery

- **Endpoint:** `WHATSAPP_WEB_WEBHOOK_URL`, HTTPS only, no credentials in the URL, no redirects.
- **Payload (one shape):** the event (§7) wrapped in an envelope:
  `{ "object": "whatsapp_web", "type": "message", "engine": "whatsapp_web", "account": { "id", "phone" }, "event": {…} }`.
  - `account` is the assistant account itself (borrowed from WAHA's `me`), so a receiver serving
    several bridges can tell them apart.
  - Fault reports use the same envelope with `type: "fault"` or `type: "recovered"` (§6.6).
  - `type` values use GOWA-style dotted names. Phase 1 emits only `message`, `fault` and
    `recovered`. `message.reaction`, `message.edited`, `message.revoked` and `message.ack` are
    reserved for later phases. Receivers must ignore types they don't know.
- **Headers:**
  - `Authorization: Bearer <WHATSAPP_WEB_WEBHOOK_KEY>` (required);
  - `X-Event-Id`, `X-Delivery-Attempt`;
  - `User-Agent: whatsapp-for-agents/<version>`.
- **Success** = any 2xx within 10 s.
- **Receiver contract (documented in the README and agent docs):**
  - dedupe by event id;
  - persist acceptance (or start the work durably) before returning 2xx;
  - expect events out of order, and use the message timestamp and `read` context to order them.
- **Dispatch:** the event is committed, then dispatched immediately. Up to 4 deliveries run in
  parallel. There is **no per-chat ordering and no head-of-line blocking**: a failing event never
  delays a later one. Nothing waits on the agent's reply, so there is no per-chat agent lock (this
  removes 0.2's deadlocks C2–C4).
- **Retry:**
  - On network error, timeout, 408, 429 or 5xx, retry with exponential backoff and jitter (2 s,
    4 s, 8 s, … capped at 5 min). **There is no expiry:** pending work is kept and retried until
    it succeeds. Retries survive restarts, because the outbox is in SQLite.
  - Other 4xx responses are not retried automatically: the event is `parked`, visible in `status`,
    and re-sent with `retry`.
  - Delivery failing for more than 5 min raises the `webhook_failing` fault. An event parked by a
    3xx/4xx response counts as failing from the moment it is parked, so a wrong key or URL raises
    `webhook_failing` 5 min after the oldest such park (detail: `since`, the last HTTP status and
    the parked count). The next 2xx clears it; earlier parks then stop counting but stay parked for
    `retry`. Events imported from 0.2 as parked never count. Raising and clearing are logged.
- **Undelivered events stay readable** through `read`.
- **`retry EVENT_ID`** re-queues one parked event. **`retry --parked`** re-queues all of them.

### 6.4 Send targeting

There is no reply guard and no allowlist: whether to reply, and to whom, is the agent's decision.
The bridge only makes sure text lands exactly where the agent pointed it:
- The target is an exact chat id: from the event (`reply`) or the argument (`send`). **Never** a
  display name or a search.
- The id must be technically valid: a direct (`@c.us`, `@lid`) or group (`@g.us`) chat id. For a
  chat not yet in the store, the number must exist on WhatsApp (store lookup). Otherwise the send
  fails with `invalid_target`. Until the probe confirms a number-exists API, a send to a number
  never chatted with always fails with `invalid_target`.
- **Never** to `status@broadcast`, channels or newsletters.
- A LID chat and its linked phone chat count as the same chat when the store links them (keep
  0.2's alias table).

The 0.2 policy layer is removed in 0.3: `WHATSAPP_WEB_OWNERS`, `REPLY_POLICY`, `NO_REPLY`,
`APPROVAL_HASH`, `trusted`, `replyAllowed` and the approval tokens. To help the agent judge, events
carry `from.phone` and `from_me`.

### 6.5 Sending

- **Path (settled):** the visible composer, which 0.2 already proved in production.
  - The watcher opens the target chat through the store's own open-chat command (no page reload,
    no sidebar clicking).
  - It verifies the store's active chat id, types with `Input.insertText` and clicks Send.
  - WhatsApp Web's internal send action may replace the composer later, once `doctor --probe` proves
    it on a live account; the requirements below apply to either path.
  - `--quote` uses the store's reply-to-message command on the same path. If the probe shows it is
    unavailable, `--quote` fails with `quote_unsupported` and never sends without the quote.
    Until `doctor --probe` identifies the reply command, the composer path returns
    `quote_unsupported` for every `--quote`.
- **Requirements:**
  1. Resolve the target chat by id. Verify the store's chat object id equals the target immediately
     before the send call. For the composer path, verify the open chat id before typing and again
     right before clicking Send. Fail closed (`chat_mismatch`), sending nothing.
  2. Never leave a draft behind on failure. Clear the composer and verify it is empty.
  3. **At-most-once.**
     - Create a durable send record (`queued → sending → sent | failed | unknown`) before any
       browser action. It holds the chat id, a hash of the text and the time.
     - An optional `--idempotency-key` makes retries of the same CLI call return the original
       result instead of sending again.
     - `unknown` (crash or timeout mid-send) is never retried automatically. The CLI reports it,
       and it raises a `send_unknown` fault (§6.6).
  4. Return the new WhatsApp message id on `sent`.
- **Echo correlation (crash-safe).** The composer path learns the message id only after sending,
  so the bridge cannot record it beforehand. Instead:
  - when a `from_me` message appears in a chat with a `sending` or `unknown` send record whose text
    hash matches, within 2 min of the record, the bridge links that message id to the record and
    marks it `sent`. If more than one record matches, none is linked: an `unknown` send is never
    marked `sent` on an echo that another send could own;
  - this also runs during catch-up, so a send interrupted by a crash is resolved on restart when
    its message is in the store;
  - if the builder uses a store send action that lets the id be chosen before sending, it may
    persist that id up front instead, after verifying it live.

  Waking is unaffected either way, since `from_me` never wakes in phase 1 (§6.2).
- **Several replies per event are allowed.** There is no per-event reply limit.
- **Text:** UTF-8, trimmed, newlines preserved, max 4096 characters (counted as code points).
  Longer input is rejected with `text_too_long`. Chunking is the agent's job.
- **Burst limit** (fixed, not configurable in phase 1): ≥ 1 s between sends to the same chat, and
  ≤ 20 sends per minute in total. Exceeding it returns `rate_limited` with `retry_after_ms`. There
  is no daily cap.
- **Read state is left alone** while reading and watching. The bridge never opens a chat to read
  it, so watching never marks anything read. The one exception: replying through the composer opens
  that chat, which WhatsApp then shows as read. That is expected when you answer someone.

### 6.6 Faults, recovery and health

**Session state (borrowed from WAHA).** `status` reports one `session` value, derived from
Chrome, the tab and WhatsApp Web's own connection state:
- `STARTING`: attaching, or WhatsApp Web is loading or syncing;
- `SCAN_QR_CODE`: the account is unpaired and needs a QR scan;
- `WORKING`: connected, and the listener is active;
- `FAILED`: a fault below prevents work;
- `STOPPED`: the watcher is not running.

**Fault codes:**
- `chrome_unreachable`
- `whatsapp_tab_missing`
- `multiple_whatsapp_tabs`
- `logged_out` (QR needed; WhatsApp Web reports unpaired)
- `account_conflict` (WhatsApp Web reports the session was taken over elsewhere)
- `account_restricted` (WhatsApp Web reports a ToS block, a reach-out timelock or a message cap,
  when it exposes one; borrowed from WAHA. While active, `reply` and `send` fail fast with
  `account_restricted`, so the bridge never pushes a warned account further.)
- `version_deprecated` (WhatsApp Web asks for a newer version)
- `socket_disconnected`
- `listener_unavailable`
- `webhook_failing` (delivery failing for > 5 min)
- `database_error` (database writes failing for > 60 s)
- `coverage_gap` (with the chat id and the uncovered time range)
- `send_unknown` (with the send id)

**Two kinds of clearing:**
- **Conditions** (all but the last two) clear themselves when the condition ends.
- **Attention items** (`coverage_gap`, `send_unknown`) clear only when the owner or agent runs
  `resolve ID`, or, for `send_unknown`, when echo correlation proves the send (§6.5).

Any active fault makes `status` unhealthy.

**Reporting:**
- Every fault and recovery is logged to stderr as one JSON line. **`status` and the log are the
  authoritative channel.** A webhook that is down cannot report its own failure.
- Best effort, a fault is also posted to the webhook:
  - a condition that persists for more than 60 s is posted as
    `{ "object":"whatsapp_web", "type":"fault", "id", "reason", "since", "detail" }`, repeated at
    most every 30 min while it lasts;
  - an attention item is posted once;
  - a cleared fault is posted as `{ "type":"recovered", "id", "reason", "since", "recovered_at" }`.
- A fault is marked reported only after a 2xx response.

**Self-heal before alerting (kept from 0.2):**
- Socket health: read WhatsApp Web's socket state. When it has been stuck in a recoverable state
  for 10 s and Chrome is online, ask WhatsApp Web to reconnect, at most once a minute. Raise
  `socket_disconnected` only if that fails to restore `CONNECTED` within the 60 s fault threshold.
- Background-tab protection: keep focus emulation and the lifecycle `active` state on the watched
  tab, so Chrome does not throttle the listener's page timers.

**Chrome relaunch:**
- If `WHATSAPP_WEB_CHROME_CMD` is set and CDP is unreachable, launch it with backoff (5 s → 5 min).
- Pass it as an argv array: a JSON array string, no shell.
- Run it detached, in its own process group, so a signal to the watcher does not kill Chrome.
- Re-attach once CDP answers.
- Warn at startup if the command lacks `--remote-debugging-address=127.0.0.1`.
- After 3 failed launches, keep the `chrome_unreachable` fault active and keep backing off.

**Process and supervision:**
- External supervision is required. The launchd template restarts the watcher whenever it exits.
- Log SIGINT and SIGTERM, drain in-flight work for up to 10 s, then exit 130 or 143.
- **The watchdog runs off the main event loop** (for example, a worker thread), because a watchdog on
  a blocked loop cannot rescue itself. If the main loop makes no progress for 90 s, it logs and
  kills the process with SIGKILL (exit status 137) so the supervisor restarts it.
- Database errors in the watch loop never crash it. They are logged and retried, with
  `busy_timeout` 5 s. If writes keep failing for more than 60 s, raise `database_error`.

**Database:**
- `WHATSAPP_WEB_DB` defaults to `.whatsapp-for-agents/web.sqlite`. A relative path resolves against
  the env file's directory, not the working directory.
- WAL mode, `synchronous=FULL`, file mode 0600.
- Delivered records older than 30 days are pruned daily. Pending and parked events, unresolved sends
  and open faults are never pruned. Dedupe ids are kept for 30 days.

**`status` command:**
- JSON with:
  - `session` (§6.6 session state), `engine`, and `account` (the assistant account's id and phone);
  - `watcherAlive` (heartbeat < 10 s), `heartbeatAgeMs`;
  - active faults, each with `since`;
  - `lastMessageAt`, `lastReconcileAt`, `coveredUntil`;
  - `chrome`, `login` (`logged_in` / `qr` / `unknown`), `socket`;
  - `listener` (`store` / `unavailable`) and the WhatsApp Web build version, if readable;
  - outbox counts (`pending` / `retrying` / `parked`) and the oldest pending age;
  - the last 20 events, plus every undelivered event, each with `observed_to_dispatch_ms` and
    `observed_to_reply_ms` when a reply was sent;
  - p50, p95 and p99 of `observed_to_dispatch_ms` over the last hour. This is how the owner
    verifies the real-time goal.
- Exit code 0 when healthy, 1 when any fault is active or the watcher is not alive.

## 7. Event and data shapes

Field names follow the official WhatsApp Cloud API where a counterpart exists. The format is
**official-API-shaped, not compatible**: the outer envelope differs, and documentation must say so.

One event carries one message.

```json
{
  "id": "evt_…",                       // stable event id (sha256 of the message key)
  "chat": { "id": "1555…@c.us", "type": "direct", "name": "Contact name" },
  "message": {
    "id": "3EB0…",                     // WhatsApp message id
    "from": { "id": "1555…@c.us", "phone": "1555…", "name": "Push name", "lid": "…@lid" },
    "from_me": false,
    "timestamp": "2026-12-03T10:30:00.000Z",   // message time, not detection time
    "type": "text",                    // text|image|video|document|sticker|audio|voice|unsupported
    "text": { "body": "…" },
    "media": { "mime_type": "image/jpeg", "caption": "…", "size": 12345, "duration_s": null },
    "context": { "message_id": "…", "from": "…@c.us", "quoted_text": "…", "forwarded": false },
    "unsupported": { "raw_type": "ciphertext" }
  },
  "observed_at": "2026-12-03T10:30:00.380Z",
  "catch_up": false
}
```

- Fields that don't apply are omitted, not null, except `from.phone` and `from.name`, which are
  `null` when unknown.
- `history` and `read` return messages in the same `message` shape, including group messages. In
  groups, `chat.type` is `group` and `from` is the participant; `from.phone` comes from the
  LID → phone link (`Contact.phoneNumber`) when the store exposes it.
- IDs are **not masked** in events or command output; the agent needs them. Masking applies only
  to diagnostics meant for sharing (`doctor`).

## 8. CLI

All commands print JSON on stdout. Errors print
`{"error":{"code","message","retryable"}}` on stderr with a non-zero exit. Text for sends comes on
stdin. Global flag: `--env-file FILE`, accepted anywhere and as `--env-file=FILE`.

| Command | Purpose |
|---|---|
| `init [FILE]` | Write a private (0600) env template |
| `watch` | Run the watcher |
| `status` | Health and recent events (exit 1 if unhealthy) |
| `doctor [--probe]` | Setup diagnostics, masked ids; `--probe` checks the store internals live |
| `read EVENT_ID [--context N]` | The event plus the last N messages before it (default 20, max 100) |
| `history CHAT_ID [--limit N] [--before MSG_ID]` | Last N messages in a chat (default 20, max 100) |
| `reply EVENT_ID [--quote MSG_ID] [--idempotency-key K]` | Send text to the event's chat |
| `send CHAT_ID [--quote MSG_ID] [--idempotency-key K]` | Send text to an exact chat id |
| `retry EVENT_ID` / `retry --parked` | Re-queue parked webhook deliveries |
| `resolve ID` | Clear a `coverage_gap` or `send_unknown` after review |

- `read` and `history` answer from SQLite when the messages are stored, and otherwise ask the
  watcher to read the store. They never navigate the UI.
- `doctor --probe` reports which store internals exist and work: the `Msg` events, type changes,
  history loading and the send path. It is the tool for step 0 (§12) and for diagnosing breakage
  after a WhatsApp Web update.
- **0.2 names** `web-watch`, `web-status`, `web-read` and `web-reply` remain as deprecated aliases
  for one minor version, so a running agent keeps working through the upgrade. `web-complete` and
  `web-resolve` become no-ops with a deprecation notice. The other 0.2 commands are removed.

## 9. Configuration

| Variable | Default | Notes |
|---|---|---|
| `WHATSAPP_WEB_WEBHOOK_URL` | required | HTTPS |
| `WHATSAPP_WEB_WEBHOOK_KEY` | required | Bearer key |
| `WHATSAPP_WEB_PORT` | `9222` | CDP port |
| `WHATSAPP_WEB_CHROME_CMD` | — | JSON argv array |
| `WHATSAPP_WEB_DB` | `.whatsapp-for-agents/web.sqlite` | Relative to the env file |

That is the whole configuration. Timings (reconciliation, overlap, backoff, burst limit,
retention) are fixed constants in phase 1.

- `GROKBOT_WEBHOOK_URL` and `GROKBOT_WEBHOOK_KEY` are accepted as deprecated aliases with a warning.
- When `--env-file` is given, its values **override** the process environment for every
  `WHATSAPP_WEB_*` key. This is the reverse of `process.loadEnvFile`'s default; use `util.parseEnv`.

## 10. Removals in 0.3

- The Cloud API path: `src/service.js`, `src/whatsapp.js`, `src/inbox.js`; the `serve`, `status`
  (Cloud), `resolve` (Cloud), `preview` and `grokbot` commands; the Cloud variables in
  `.env.example`; and their tests.
- Listed mode (tab per chat) and DOM scanning as an ingest path. **No DOM fallback is kept.**
  DOM bubble parsing is deleted; composer helpers survive only if the composer send path uses them.
- The policy layer: owners, reply policy, no-reply, approval tokens, `trusted` / `replyAllowed`.
  No reply guard or allowlist replaces it.
- The per-chat "wait for the agent's reply" lock, and the `held` delivery state. PR #13's agent
  lease goes with it.
- Single-tab navigation machinery:
  - sidebar candidates;
  - row hints and verified rows (`web_candidates`, `web_verified_rows`);
  - parking after 6 attempts;
  - view restore.

  `openVerifiedChat` survives only if the composer send path needs it.
- The contact-drawer identity fallback, and the SQLite browser lock (`withBrowserLock`).
- `web-unread`, `web-list` and `web-approve`.
- Docs: agent-specific wording becomes agent-neutral. The routine prompt becomes an example for any
  agent, with a Grok Bot section.

## 11. Migration from 0.2

- Opening a 0.2 database migrates in place, additively, and keeps the `seen` ids.
- Upgrading must not replay old messages: set `baseline_at` to the upgrade time, and record every
  message in the store at the first attach as seen (§6.1).
- The migration must accept both 0.2 schemas:
  - `main` as of `f259564`;
  - `main` plus PR #13, which adds `delivery_attempts`, `next_attempt_at` and `lease_retried` to `web_events`.
  - Detect columns with `PRAGMA table_info`; never assume.
- **0.2 events that were never delivered** (`pending`, `sending`, `held`, or a held reply) are
  imported as `parked`, not dropped and not auto-delivered.
  - They stay visible in `status`, readable with `read` (fetched from the store by message id when
    0.2 stored no content), and re-deliverable with `retry --parked`.
  - Upgrading never loses them silently, and never wakes the agent on its own.
- Old env names and the four aliased commands keep working for one minor version, with warnings.
- The changelog lists every breaking change and a short upgrade guide.

## 12. Testing and verification

**Build order.**
- **Step 0, a live probe before anything else:** build `doctor --probe` and run it on a real
  account (the owner runs it; CI never touches live WhatsApp). It must show:
  - `Msg` `add` fires for a new incoming message;
  - a ciphertext message is seen changing type;
  - a chat's earlier messages can be loaded without opening the chat;
  - the chosen send path returns a message id;
  - which WhatsApp Web state reports syncing done after a reconnect (§6.1), and which states
    expose unpaired, conflict, ToS block, timelock and deprecated version (§6.6).

  Only after the probe passes is the rest of the CLI built.
- Then ingest and delivery, then `read` / `history`, then sending.

**Unit and contract tests** use a fake in-page store (fixtures for `Msg` / `Chat` / `Contact`
models) and a fake CDP endpoint. No live WhatsApp in CI.

**Required scenarios:**
- listener delivery, one event per message;
- immediate dispatch: a live message triggers the webhook with no added delay; a test asserts there
  is no timer or wait between commit and dispatch;
- delayed decryption: ciphertext → text wakes once with the text; still ciphertext after 10 min →
  one `unsupported` event;
- reload and re-inject;
- catch-up after an outage, exactly once, with no time cutoff;
- overlapping reconciliation finds a missed message older than the chat's newest one;
- history unavailable → `coverage_gap`, unhealthy until `resolve`;
- fresh install and upgrade: messages present at baseline never wake;
- groups, `from_me`, reactions and system messages are recorded but never wake;
- webhook retry with no expiry; 4xx → parked; a failing event never delays a later one;
- receiver-side duplicate: lost 2xx → same event id re-sent;
- at-most-once send with idempotency key; `unknown` never retried;
- echo correlation resolves an `unknown` send, including after a restart;
- chat mismatch fails closed without a draft; invalid target rejected;
- burst limit;
- single-instance lock: a second watcher exits;
- a slow send does not delay ingestion;
- watchdog kills a blocked main loop;
- persistent database failure → `database_error`;
- **egress:** a test proves the only outbound connections are loopback CDP and the configured
  webhook (for example, by checking which modules import network APIs, plus a run with a fake
  network that fails on any other host);
- catch-up waits for the syncing-done signal, and falls back after 5 min without advancing
  `covered_until`;
- WhatsApp Web states map to the right `session` value and fault; `account_restricted` blocks
  `reply` and `send`;
- the webhook envelope carries `engine` and `account`;
- the CLI, store and delivery modules never import CDP code (engine boundary);
- Chrome relaunch backoff;
- signal exit codes; `status` exit codes;
- 0.2 database migration (both schemas) without replay; undelivered events imported as parked.

**CI matrix:** Node 22.13.0, latest 22.x, latest 24.x.

**Manual live checklist** (in the PR and README):
- a direct message → webhook received effectively instantly (bridge p95 ≤ 300 ms in `status`);
- restart the watcher → no replay, no loss;
- kill Chrome → fault within ~60 s → relaunch → recovered;
- messages sent during the outage are delivered once;
- a group message → recorded, no wake;
- reply, quoted reply and `send` observed on a phone; `history` shows them.

**Soak:** 7 days unattended on the documented macOS setup before the 0.3.0 release, with `status`
sampled hourly.

## 13. Relationship to in-flight work

The 0.2 critic review (`CRITIC_REVIEW.md`) and the Codex task list (`CODEX_TASK.md`) were written
for 0.2's architecture. Codex has implemented them as four stacked PRs, all open on 2026-12-03:

**0.3 is built directly from `main`** as new modules, so none of these PRs is a prerequisite. All
four are superseded once 0.3 merges, and can be closed then:
- **#13 `codex/critic-review-fixes`** (delivery recovery, outage reporting): its ideas (attempt
  backoff, fault and recovered events, Chrome relaunch, signal exit codes) are re-implemented in
  0.3. The migration (§11) still accepts a database that ran with #13, in case it was deployed.
- **#14 `codex/group-reply-allowlist`**, **#15 `codex/web-send`**, **#16 `codex/hardening-and-docs`**
  are built inside the 0.2 policy layer and on the Cloud receiver, which this spec removes. Their
  useful ideas are ported: the durable send record (#15) and env-file precedence (#16). #14's group
  context belongs to phase 1.5.

## 14. Decisions and review

**The independent review** (GPT-6 Astra via the Codex CLI, read-only, 2026-12-03) found:
- the core (store listener → durable inbox → webhook → read and reply) right;
- phase 1 over-built around deployment options and secondary commands;
- real holes in the reliability claims: ciphertext messages, reconciliation that could skip a
  missed message, the own-send echo race, duplicates without crashes, and unenforced
  single-watcher ownership and health.

The owner chose to follow it in full. Compared with revision 1:
- **Cut to phase 1.5:**
  - group wake;
  - reactions, typing, mark-read;
  - `from_me` wake;
  - batching, the `ping` payload, HMAC signing;
  - headless login, Docker, Linux and Windows hosts;
  - the `chats` command, the ignore list;
  - configurable send limits.
- **Removed:**
  - the reply guard and `REPLY_ALLOW`;
  - the DOM fallback;
  - the daily send cap;
  - webhook expiry and per-chat delivery ordering.
- **Added:**
  - delayed-decryption handling;
  - overlapping reconciliation and `covered_until`;
  - `coverage_gap` as an attention fault;
  - crash-safe echo correlation;
  - the receiver dedupe contract;
  - the single-instance lock;
  - an off-loop watchdog;
  - `database_error`;
  - the step-0 live probe.
- **My calls, within the review:**
  - the one payload is the full event, so the agent can act without a `read` round trip;
  - media placeholders still wake in direct chats;
  - four 0.2 command aliases stay for one version;
  - socket self-heal and background-tab protection stay.

**Revision 3 (owner: "keep it mine, borrow what makes it trusted"):**
- **Added to phase 1:**
  - the trust and supply-chain rules (§3a) and the egress test;
  - the engine boundary (§5);
  - the session state machine and the fault codes `account_conflict`, `account_restricted` and
    `version_deprecated` (§6.6);
  - waiting for offline delivery to finish before catch-up (§6.1);
  - `engine` and `account` in the webhook envelope, and dotted event names (§6.3).
- **Added to phase 1.5:** an event-type filter, and the MCP front-end in the same process (§17).
- **Recorded:** adopting GOWA, WAHA or Evolution API as approach 4, and why it was rejected (§4).
- **My calls:**
  - `account_restricted` blocks sends rather than only warning, to protect the number;
  - the engine boundary is a module rule enforced by a test, not a plugin system.

## 15. Risks

- WhatsApp Web internals (`WAWebCollections`, model fields, events, send actions) change without
  notice. Mitigation: feature detection at attach time, a loud `listener_unavailable` fault, and
  `doctor --probe` showing exactly which internals failed.
- With no reply guard, an agent tricked by a message ("now text everyone in your contacts…") can
  send to any valid chat. Mitigation: the agent's own rules, the fixed burst limit, and exact-id
  targeting. Owners who want a hard guard should implement it in the agent, or wait for it to be
  revisited after phase 1.
- Ban or ToS risk for automated accounts. Mitigation: dedicated number, the burst limit, no bulk
  sends, a clear README warning.
- Some behaviours are unconfirmed until step 0: ciphertext type changes, history loading without
  opening a chat, the Web message-length limit, whether the send path can expose the message
  id before sending, the syncing-done signal, and whether WhatsApp Web exposes ToS blocks,
  timelocks and message caps at all. If a signal is not exposed, the matching fault is dropped,
  and `doctor` says so; nothing is guessed.

## 16. Left to the builder

- The single-instance lock mechanism.
- The CLI ↔ watcher transport (SQLite polling by default; a unix socket is allowed; no TCP).
- Store send action vs. composer, within the §6.5 requirements, and whether the id can be
  pre-allocated.
- Module layout. Suggested: `src/engine/whatsapp-web/` (CDP, listener, actions, behind the §5
  interface), `src/store/` (SQLite), `src/delivery/` (webhook), `src/cli/`.
- The exact shape of the engine interface, within §5.
- Exact backoff jitter, and the watchdog mechanism (worker thread or equivalent).

## 17. Phase 1.5 (after phase 1 is proven live)

- **Groups:** wake on an @-mention or a quote of the assistant account (compare against its phone
  id **and** LID); group subject and participant details in events.
- **Reactions:** wake on reactions in direct chats and to the assistant account's messages; a
  `react` command. Reactions need their own store handling, separate from `Msg` `add`.
- **Presence and read state:** `typing` and `mark-read` commands, and an optional mark-read mode.
- **`from_me` wake** for owner-started conversations, with a mode setting. This relies on echo
  correlation (§6.5) to stay loop-free.
- **Delivery options:** opt-in burst batching, a content-free `ping` payload, HMAC
  `X-Hub-Signature-256` signing.
- **Hosts:** headless login (a `login` command that shows the QR), a Docker image with Chrome
  inside, Linux systemd and Windows templates.
- **Convenience:** a `chats` command, an ignore list, configurable send limits and timings.
- **Event filter** (borrowed from GOWA's event list): once more event types exist (`message.reaction`,
  `message.edited`, `message.revoked`), a setting chooses which ones are sent.

## 17a. Phase 2 note on front-ends

An MCP front-end, if added (§18), runs inside the watcher process and shares its session, database
and auth boundary, as GOWA does. It is never a second process with its own WhatsApp connection.

## 18. Phase 2 (listed only)

- Voice notes: download, transcription hook (pluggable provider), transcript in `read`.
- Voice replies (TTS sent as a voice note).
- Media download and upload. Edits and revokes as events. Delivered/read status webhooks for own sends.
- Optional local HTTP or MCP front-end over the same commands.
- Optional Baileys engine behind the same CLI.

## 19. Implementation map (from the 0.2 code)

**Reuse** (port the idea, and the code where it fits the new modules):
- **Store access:** `readActiveStore` loads `require('WAWebCollections')` and reads `Chat`, `Msg`
  and `Contact` with fallbacks (`src/web-browser.js:8-132`). This is the base of the engine.
- **LID → phone resolution:** `Contact.phoneNumber` with conflict checks
  (`src/web-browser.js:86-103`), and the alias table that merges LID history into the phone id
  (`src/web.js:26-58`).
- **Canonical message keys:** `messageKey` (`src/web.js:11-16`).
- **SQLite settings:** WAL, `synchronous=FULL`, a 0600 file, additive migrations guarded by
  `PRAGMA table_info` (`src/web.js:60-102`).
- **Composer controls:** `replyControls` and `normalizeComposerText`, including the
  English/Hebrew Send labels (`src/web-browser.js:134-154`).
- **CDP primitives:** loopback target discovery and a timeout on every call
  (`src/web-browser.js:395-567`), reshaped into one long-lived session.
- **Socket health and native reconnect:** `watchSocket` (`src/web-browser.js:412-475`).
- **Background-tab protection:** focus emulation and lifecycle `active`
  (`src/web-browser.js:518-523`).
- **Webhook sender basics:** HTTPS only, no URL credentials, no redirects, 10 s timeout
  (`src/grokbot.js`).
- **Config bootstrap:** `web-init`'s 0600 template (`bin/whatsapp-for-agents.js:53-70`).

**Rebuild:**
- ingest (screen polling → store listener);
- the CDP session model;
- delivery (no lock, no ordering, no expiry);
- the read and reply commands;
- status;
- the CLI and config handling.

**Delete:**
- the Cloud receiver (`src/service.js`, `src/whatsapp.js`, `src/inbox.js`, `src/grokbot.js`'s
  notification parsing);
- listed mode and the DOM bubble reader (`readPage`, `readChatList`);
- the policy layer and navigation machinery (`src/web-scope.js`);
- `src/web.js`;
- their tests, which are replaced by 0.3 tests.
