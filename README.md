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
   whatsapp-for-agents web-list
   ```

   Set `GROKBOT_WEBHOOK_URL`, `GROKBOT_WEBHOOK_KEY`, and `WHATSAPP_WEB_CHATS` in `.env.web`. The last field is a comma-separated list of exact IDs from the open chats you approved. Set `WHATSAPP_WEB_PORT` if using a different port. Use the same working directory for the watcher and routine, or set an absolute `WHATSAPP_WEB_DB`.

4. Start the watcher.

   ```sh
   whatsapp-for-agents --env-file .env.web web-watch
   ```

   The first scan records the baseline. Send a new test message to an approved chat and confirm the reply in WhatsApp. Run the watcher under your host’s process supervisor for unattended use.

## What to expect

Browser detection targets under a second on a healthy local browser. Run `whatsapp-for-agents --env-file .env.web web-status` to see milliseconds from detection to webhook acceptance and to the verified reply. For the full measurement, also time from when a message is sent on the other device. Grok Bot startup and generation can add several seconds independently of the watcher.

Only a new incoming message with visible text in an approved chat starts a Grok Bot run. Idle scans, startup history, duplicates, and outgoing messages use zero model tokens. The durable queue dispatches up to four webhook requests in parallel across different chats. Each chat waits for a verified reply or `web-complete` before its next event starts. Update an existing Grok Bot routine to the current prompt when upgrading.

The watcher covers approved chats that have an open tab and a visible live message history. Chats without a tab, history that is no longer rendered, and WhatsApp UI changes can prevent delivery. The agent uses visible text; check the official app for collapsed messages or attachments. An uncertain send is held for human review. Use `web-status` to inspect events. After reviewing a held reply in WhatsApp, run `web-resolve EVENT_ID` to release the chat without resending. Review WhatsApp’s terms for your account and use this browser workflow only where authorized. [WhatsApp Terms](https://www.whatsapp.com/legal/terms-of-service)

Run `npm test` to verify the bridge with fixtures. [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE)
