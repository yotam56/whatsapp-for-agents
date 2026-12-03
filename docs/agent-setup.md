# Agent setup prompt

When the owner asks you to connect their WhatsApp, install `whatsapp-for-agents` (`npm install -g github:yotam56/whatsapp-for-agents`; pin a release tag once one is published) on a machine that can run Chrome and stay online. Follow the [README quick start](../README.md#quick-start). Do the shell, Chrome launch, config and routine yourself. Hand the screen to the owner for the QR scan. Never ask for a code or copy a browser profile.

You need a shell on the bridge host, now and every time a message arrives, because `read` and `reply` are local commands.

1. Start Chrome with a dedicated `--user-data-dir`, `--remote-debugging-port=9222` and `--remote-debugging-address=127.0.0.1`, on `https://web.whatsapp.com/`. Keep exactly one WhatsApp tab. Ask the owner to scan the QR code.
2. Create your webhook routine from the [routine prompt](agent-prompt.md). Run `whatsapp-for-agents init`, then write the webhook URL and key into `.env.web` privately (never into chat, Git or process arguments). Use a fixed working directory or an absolute `WHATSAPP_WEB_DB`.
3. Run `whatsapp-for-agents --env-file .env.web doctor`. Fix any problem it lists. Start the watcher with `whatsapp-for-agents --env-file .env.web watch`, preferably under launchd using the templates in [`examples/launchd`](../examples/launchd).
4. Run `status`. Expect `session: "WORKING"`, no faults and exit code 0. Ask the owner to send one test message from another phone. Check that the routine ran, `status` shows the event delivered, and the reply arrived. State whether setup is installed, watching, or live verified.

Troubleshooting:
- `status` exits 1: read `faults` and `warnings`. A wrong webhook key parks events instead of retrying and raises `webhook_failing` after 5 minutes; fix the key, then `retry --parked`.
- `logged_out` or `SCAN_QR_CODE`: the owner must scan the QR code again.
- `coverage_gap` or `send_unknown`: review the chat on the phone, then `resolve ID`. Never resend after `send_unknown`.
- `doctor --probe` checks the WhatsApp Web internals the bridge depends on. Run it after a WhatsApp Web update breaks something. It attaches only when no watcher is running; with a watcher alive it reports the watcher's snapshot. Share its output freely: ids are masked.
- If `--env-file` gives a non-JSON error and exit 9, you ran plain `node bin/...`. Use the installed command, or `node -- bin/whatsapp-for-agents.js`.

Upgrading from 0.2: follow the [CHANGELOG](../CHANGELOG.md) upgrade steps and update the routine to the current prompt.
