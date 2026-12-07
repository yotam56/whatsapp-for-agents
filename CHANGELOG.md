# Changelog

## Unreleased

### Fixed
- `status` and `doctor` no longer report a watcher as alive for up to 10 s after it stopped cleanly.
- Loading older messages works on current WhatsApp Web builds, where `loadEarlierMsgs` takes `{ chat }` and returns the messages instead of adding them to the chat. Older builds' `(chat, msgs)` form is still used when the new one fails. An empty answer from the new form means the chat's history is exhausted, which counts as covered. Before this, every load failed, so any quiet chat raised a `coverage_gap`.
- No `coverage_gap` is raised for a chat whose older messages cannot be loaded while the message listener has run without a break since a time already covered: the listener saw every message in the window. A listener re-installed after a page reload, and every catch-up after a reconnect, still raise the gap.

### Added
- `coverage_gap` faults carry `detail.load`: per chat, the in-memory message count, the oldest time, the store's no-earlier flag, the number of load calls, and any loader error. There are no ids or message text.
- `doctor --probe` adds `load`, a self-test of loading older messages for up to 3 recent chats that are not open. It tries each call shape and repeats the one that works, to show whether a second call reaches further back. It never opens a chat, types or sends.
- The watcher logs `listener_reinstalled` when it re-injects the message listener after a page reload or a heartbeat stall.

## 0.3.0

A rewrite for reliable wake, read and reply. **Breaking.**

### Added
- One watcher listens to WhatsApp Web's in-memory message store over a loopback CDP session. One tab covers every chat, and nothing is clicked or marked read.
- One webhook per waking message, dispatched immediately, with a durable SQLite outbox: retries with backoff and no expiry, parking for other 4xx, receiver dedupe by `X-Event-Id`.
- Catch-up after every reconnect and overlapping reconciliation every 30 s. Unprovable coverage raises a `coverage_gap` fault.
- `read`, `history`, `reply` and `send`, with at-most-once sends, idempotency keys, a burst limit and echo correlation.
- `status` with session state, faults, latency percentiles and exit codes; `doctor` and `doctor --probe`; `retry`; `resolve`; `init`.
- Chrome relaunch from `WHATSAPP_WEB_CHROME_CMD`, a single-watcher lock, a watchdog thread, and launchd templates in `examples/launchd`.
- Trust checks in CI: no npm dependencies, and network APIs only in the webhook client and the engine.

### Breaking changes
- The webhook payload is a new envelope (`object`, `type`, `engine`, `account`, `event`). Events carry one message each, with official-Cloud-API-style field names.
- Env names are `WHATSAPP_WEB_*`. `GROKBOT_WEBHOOK_URL` and `GROKBOT_WEBHOOK_KEY` still work with a warning.
- Removed: the Cloud API receiver (`serve`, `preview`, `grokbot`), `src/service.js`, `src/whatsapp.js`, `src/inbox.js`; listed mode and DOM scanning (no DOM fallback); single-tab sidebar navigation; the policy layer (`WHATSAPP_WEB_OWNERS`, reply policy, no-reply, approval tokens, `trusted`, `replyAllowed`, `--approved-by-owner`); the per-chat agent lock and `held` state; `WHATSAPP_WEB_CHATS` and `WHATSAPP_WEB_SCOPE`.
- Removed commands: `web-init`, `web-list`, `web-doctor`, `web-unread`, `web-approve`. `web-complete` and `web-resolve` do nothing and warn.
- `web-watch`, `web-status`, `web-read` and `web-reply` remain as deprecated aliases for one minor version.
- Messages are no longer held for 2 s to batch; every message is its own event.
- `--quote` and sends to a number never chatted with fail (`quote_unsupported`, `invalid_target`) until `doctor --probe` confirms the needed WhatsApp Web APIs on a live account.

### Data and retention
- SQLite holds full message content and the send text. After 30 days a daily prune removes delivered events, recorded messages without an event, finished requests and cleared faults. Pending, parked and retrying events, queued or unknown sends and open faults are kept.
- Messages older than 30 days never wake the agent. History-loaded messages wake only if newer than `covered_until` minus the 15-minute overlap.
- A definite send failure is stored under its idempotency key; retry with a new key.

### Upgrading from 0.2
1. Stop the 0.2 watcher and any process supervising it. Back up the old database file.
2. Install 0.3.0: `npm install -g github:yotam56/whatsapp-for-agents`. Pin a release tag once one is published.
3. Update the env file: keep the webhook URL and key (renamed to `WHATSAPP_WEB_WEBHOOK_URL` and `WHATSAPP_WEB_WEBHOOK_KEY` or left as the old names for now), drop the removed variables, and point `WHATSAPP_WEB_DB` at the existing database. It migrates in place the first time any command opens it, with no replay: undelivered 0.2 events are imported as `parked`, and the first `watch` attach records every message already in WhatsApp Web as seen without waking (even if `status` or `doctor` ran first).
4. Update the agent routine to [docs/agent-prompt.md](docs/agent-prompt.md): the webhook type is `message`, the commands are `read` and `reply`, and there is no `web-complete`. Keep Chrome on the same profile; one WhatsApp tab only.
5. Start `whatsapp-for-agents --env-file .env.web watch` under launchd (see `examples/launchd`), run `doctor` and `status`, and send a test message. Run `retry --parked` only if you want the old undelivered events delivered.

## 0.2.0

The WhatsApp Web screen-polling bridge and Cloud API receiver.
