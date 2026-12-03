# WhatsApp for Agents

Wake Grok Bot from a personal WhatsApp Web session and reply to the incoming chat. The bridge runs on the same machine as Chrome. It watches the rendered chat every 750 ms, sends a webhook for each new visible incoming message, and lets the agent read and reply by event ID. Watching and dispatch use zero LLM tokens.

> **Ask your agent:** Connect my personal WhatsApp Web to you. Find `yotam56/whatsapp-for-agents` and follow [the agent setup prompt](docs/agent-setup.md). Set it up yourself and hand me the screen for any device-link approval.

## Quick start

1. Install with Node.js 22.13 or later.

   ```sh
   npm install -g git+https://github.com/yotam56/whatsapp-for-agents.git
   ```

2. Start Chrome with a **dedicated browser profile** and a loopback-only debugging port. This Linux example uses Chrome; use your local Chrome or Chromium executable on other platforms.

   ```sh
   google-chrome --user-data-dir="$HOME/.local/share/whatsapp-agent-chrome" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 https://web.whatsapp.com/
   ```

   Link the account in WhatsApp’s official interface. Open the conversations the bot may handle, one per tab, and leave them at the latest messages. A dedicated personal number for the assistant keeps everyday conversations separate. Keep the debugging port private; it controls the whole browser profile.

3. Create a Grok Bot webhook routine using the [routine prompt](docs/agent-prompt.md). Prepare a private config file in your bridge working directory.

   ```sh
   whatsapp-for-agents web-init
   whatsapp-for-agents web-list --raw
   ```

   Set `GROKBOT_WEBHOOK_URL`, `GROKBOT_WEBHOOK_KEY`, and `WHATSAPP_WEB_CHATS` in `.env.web`. The last field is a comma-separated list of exact IDs from the open chats you approved. Set `WHATSAPP_WEB_PORT` if using a different port. Use the same environment file for the watcher and routine. A relative `WHATSAPP_WEB_DB` resolves from that file’s directory. When passing `--env-file`, set browser policy in that file.

4. Start the watcher.

   ```sh
   whatsapp-for-agents --env-file .env.web web-watch
   ```

   The first scan records the baseline. Send a new test message to an approved chat and confirm the reply in WhatsApp. Run the watcher under your host’s process supervisor for unattended use.

## What to expect

Browser detection targets under a second on a healthy local browser. Run `whatsapp-for-agents --env-file .env.web web-status` to see milliseconds from detection to webhook acceptance and to the verified reply. For the full measurement, also time from when a message is sent on the other device. Grok Bot startup and generation can add several seconds independently of the watcher.

The watcher asks Chrome to emulate focus and activate each watched tab before a scan. In both modes, `web-status` returns a JSON object with the event array under `events` and socket health in `socketState`, `socketStalled`, `socketReconnect`, `lastResumeAt`, and `resumeCount`. A known state other than `CONNECTED` is marked stalled after 10 seconds. In a logged-in tab that stays in a recoverable state for 10 seconds, the watcher can request WhatsApp’s own reconnect once per minute per tab when Chrome is online. The timestamp and counter track reconnect attempts. `CONNECTED` confirms recovery.

In listed mode, a new incoming message with visible text in an approved chat starts a Grok Bot run. Single-tab mode can also wake on supported attachments and expose their media type and caption. Idle scans, startup history, duplicates, and outgoing messages use zero model tokens. The durable queue dispatches up to four webhook requests in parallel across different chats. In each chat, a verified reply or `web-complete` normally releases the next event. A hold with `reply_block_reason: "composer"` also releases later events. Webhook retries and lease reminders reuse the event ID. A held webhook lets later events proceed. After checking the routine history, use `web-retry EVENT_ID` to requeue it. An accepted event gets one reminder after 10 minutes and releases the chat if the next lease also expires. Update an existing Grok Bot routine to the current prompt when upgrading.

The watcher covers approved chats that have an open tab and a visible live message history. Chats without a tab, history that is no longer rendered, and WhatsApp UI changes can prevent delivery. The agent uses visible text; check the official app for collapsed messages or attachments. An uncertain send is held for human review. Use `web-status` to inspect events. After reviewing a held reply in WhatsApp, run `web-resolve EVENT_ID` to release the chat without resending. Review WhatsApp’s terms for your account and use this browser workflow only where authorized. [WhatsApp Terms](https://www.whatsapp.com/legal/terms-of-service)

## Opt-in single-tab mode

Set `WHATSAPP_WEB_SCOPE=all`, keep exactly one WhatsApp Web tab open, and open a conversation to establish the starting view. The watcher checks the current conversation and uses changed sidebar rows as navigation hints. It verifies the open conversation from structured phone or chat-ID evidence, captures newly visible messages, and returns to the previous chat. Bare message IDs are deduplicated within their verified chat. A burst in one chat waits about two seconds for more messages, with a four-second cap. Other chats can dispatch independently.

This is a browser-based mode with limited coverage. It skips ambiguous sidebar rows and conversations whose identity cannot be verified. Groups require a stable group ID exposed by the browser. A group subject or participant number cannot identify the group. Opening a conversation may affect its read state. Verify the mode on your account before retiring a working watcher.

Run `whatsapp-for-agents --env-file .env.web web-doctor` to inspect login state, visible row counts, masked IDs, and the open chat’s bubble format. It reports the source that verified the chat, the source of stable message IDs, and the status of each lookup for the browser’s chat collection. A loaded collection can exist with no active chat. The watcher checks WhatsApp Web’s named `WAWebCollections` module when its page loader is available, as well as exposed collections and structured evidence in the page. The browser’s internal modules can change between WhatsApp Web updates.

The doctor’s `replyControls` reports whether the composer is present and empty and whether an enabled Send button is visible. An empty composer can show Voice message until text is entered. If a reply is blocked at the composer before any click, `web-status` shows it as held with `reply_block_reason: "composer"`. Later messages can still wake the agent. Check for any text left in the composer before replying again.

Leave a test message unread and run `whatsapp-for-agents --env-file .env.web web-unread` before switching watchers. Look for a masked chat ID in `chats`. The command reads the browser’s loaded chat collection and visible unread rows with structured IDs. When `unreadSource` is null, collection unread state is unavailable and results cover only visible rows with verified IDs. Both diagnostic commands leave the browser view untouched and do not enqueue events, invoke agents, or send replies.

The sidebar scan continues when the open chat is unverifiable. Candidates lacking identity or stable message IDs remain pending in SQLite. After six failed attempts, they pause until the sidebar shows new activity. They produce no message webhook and cannot receive a reply until verified. `web-status` in all-chats mode shows pending and paused candidates, coverage faults, heartbeat, reply settings, latest event per chat, and timings. In both modes, route `whatsapp.fault` and `whatsapp.recovered` separately from the reply routine. Watcher faults are reported after 60 seconds and repeat at most every 30 minutes once acknowledged. `web-status` includes the current fault, heartbeat age, last successful scan, and outstanding events, and exits nonzero when unhealthy. A listed-mode history gap is recorded as `chat_history_gap`, and the watcher catches up from the unread count or the incoming messages after the last visible outgoing message.

For a direct chat identified by `@lid`, the watcher uses the linked WhatsApp contact’s phone ID when available. Owner trust uses that phone ID, and ignore and no-reply rules match either linked ID. SQLite joins the chat’s earlier LID history to the phone ID so the identity change does not replay messages. An unresolved LID cannot grant owner trust. `web-doctor` and `web-status` report the link and the contact field that supplied it with both IDs masked.

| Setting | Effect |
| --- | --- |
| `WHATSAPP_WEB_CHROME_CMD` | Optional JSON argv array for relaunching a dedicated Chrome profile when CDP is unreachable. Include the loopback debugging address and configured port. |
| `WHATSAPP_WEB_SCOPE` | `listed` is the existing default. `all` uses one tab. |
| `WHATSAPP_WEB_OWNERS` | Comma-separated international owner numbers as digits. A direct chat with a verified matching number is trusted, including a LID chat with a verified phone link. Groups and unresolved LID chats are untrusted. |
| `WHATSAPP_WEB_REPLY_POLICY` | `owners` is the all-chats default. `all` permits replies to other captured chats. `none` disables replies. Listed mode preserves its existing reply behavior unless configured. |
| `WHATSAPP_WEB_REPLY_ALLOW` | Exact group chat IDs allowed to receive replies under the `owners` policy. Ignore and no-reply rules still apply. |
| `WHATSAPP_WEB_IGNORE` | Comma-separated exact chat IDs to skip. |
| `WHATSAPP_WEB_NO_REPLY` | Comma-separated exact chat IDs that can generate events but cannot receive replies. |
| `WHATSAPP_WEB_APPROVAL_HASH` | SHA-256 hex digest of a high-entropy token held by the owner. Enables explicit single-use approvals for the `owners` policy. |

`web-read` reports trust, message IDs, and visible content. In all-chats mode the queue retains enough visible message content to process a batch after navigation or restart. Keep the database private. Sender IDs, timestamps, and captions can be absent when WhatsApp does not expose them. Display names never confer trust. Group reads include available participant and mention or quote metadata per message. This context stays on the bridge host. Use `web-list --raw` when a group ID is needed for private configuration.

To approve one event, the owner runs `web-approve EVENT_ID` with the private token on standard input. The routine then uses `web-reply EVENT_ID --approved-by-owner` for that specific event. Approvals expire after ten minutes and are consumed before a send. Keep the token outside the agent’s environment and chat transcript.

Run `npm test` to verify the bridge with fixtures. [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE)

## Send a new message

`web-send CHAT_ID` reads text from stdin. Use it for an explicit owner request to send to a verified owner chat or an allowlisted group. For a group, supply the owner token in a private file with `--approval-file FILE`. Keep the token out of chat and shell arguments. The CLI verifies the chat before typing and before clicking Send.

The bridge records each send in SQLite. Repeating the same chat and text uses the same send record unless you give an explicit `--request-id ID`. Use a fresh request ID only for a separate, intentional message. Inspect `web-status` under `sends` and have the owner review held or uncertain sends before using `web-resolve ID`.

## Optional WhatsApp Cloud API receiver

The `serve` command handles signed Meta WhatsApp Cloud API callbacks separately from the personal browser bridge. Its webhook wakes your routine with an opaque ID. Browser commands work only with browser events, so configure a separate routine for Cloud API notifications. Use the variables in [the Cloud API example](.env.example). Inspect the Cloud queue with `status` and use `resolve ID retry` only after checking the routine history.

Cloud capture accepts text, image, video, audio, and document messages from configured senders. It does not download media. The receiver validates the streaming HMAC and enforces a 3 MiB request body limit. Successful delivery records preserve deduplication across restarts. Keep the Cloud database private.
