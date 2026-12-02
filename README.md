# WhatsApp for Agents

WhatsApp for Agents wakes your AI agent when a new WhatsApp message arrives. The first integration connects the WhatsApp Business Platform’s Cloud API to a Grok Bot webhook routine.

WhatsApp pushes events to the bridge. Detection, dispatch, and idle time use zero LLM tokens. Once woken, your agent uses its usual usage and billing settings.

## Quickstart

With Node.js 22.13 or later installed, clone the project, install the CLI, and preview a sample event.

```sh
git clone https://github.com/yotam56/whatsapp-for-agents.git
cd whatsapp-for-agents
npm install --global .
node -p "JSON.stringify({id:'example-001',receivedAt:new Date().toISOString()})" | whatsapp-for-agents preview
```

The preview prints the JSON that would be sent to Grok Bot. It works without a WhatsApp account, webhook key, or network request after installation.

## Connect WhatsApp to Grok Bot

Use a **dedicated WhatsApp Business number** and allowlist a small set of trusted senders. Keeping the number separate from your personal WhatsApp keeps personal chats outside the integration. Tell participants that their messages can trigger an agent and explain any additional data access you grant it.

Live setup requires an eligible Cloud API account, a public HTTPS callback, and a Grok Bot routine. Check Meta’s terms for your market and use case before connecting a general-purpose assistant. The live integration reads signed Cloud API webhooks. Consumer WhatsApp Web automation and unofficial linked-device clients are outside the supported setup. [WhatsApp Business Platform terms](https://www.whatsapp.com/legal/WhatsApp-Terms-for-WhatsApp-Business-Platform) · [Meta’s guidance for AI providers](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers)

1. Create a Grok Bot routine with a webhook trigger. Use the [agent prompt](docs/agent-prompt.md) as the routine’s instructions. The setup and usage details are in the [Grok Bot webhook documentation](https://docs.x.ai/grok-bot/skills-routines-and-automations#webhooks).
2. Set up a Meta app with WhatsApp Cloud API and record the **App secret** and **Phone number ID**. Use Meta’s test number or a dedicated production number. [Meta Cloud API setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started)
3. Copy `.env.example` to `.env` and fill in the values. Set `WHATSAPP_VERIFY_TOKEN` to a private random string you choose. Enter sender phone numbers as digits including the country code, or use exact business-scoped user IDs. Separate multiple senders with commas. Keep the environment file private.

```sh
whatsapp-for-agents --env-file .env serve
```

4. Route a public HTTPS URL’s `/webhook` path to `http://127.0.0.1:8787/webhook` with your HTTPS reverse proxy or tunnel. Configure Meta’s webhook callback URL with that public path and the same verification token. Subscribe the app to the `messages` webhook field and connect it to the WhatsApp Business account. Keep the raw request body and signature header intact. [Meta webhook configuration](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint)
5. Send one WhatsApp message from an allowlisted sender to the dedicated number. Check the Grok Bot routine’s run history and the bridge’s local delivery status.

```sh
whatsapp-for-agents --env-file .env status
```

To test only the Grok Bot connection, post a synthetic notification from the CLI. This starts a real routine run.

```sh
node -p "JSON.stringify({id:'example-001',receivedAt:new Date().toISOString()})" | whatsapp-for-agents --env-file .env grokbot
```

## Event and delivery

The event carries a stable, opaque ID and the message’s UTC timestamp. Message bodies, media, and sender identifiers stay out of the Grok Bot payload and the local inbox. If your routine needs message content, it needs separately authorized access.

```json
{
  "type": "whatsapp.message.received",
  "id": "example-001",
  "receivedAt": "2026-12-02T10:30:00.000Z"
}
```

The bridge checks each webhook signature, filters by recipient and sender, then commits new notifications to SQLite before acknowledging Meta. It keeps opaque event IDs to deduplicate provider retries. Preserve the database across restarts, and run `serve` under a process supervisor for unattended use. The default database is `.whatsapp-for-agents/events.sqlite` in the working directory. Use an absolute `WHATSAPP_BRIDGE_DB` for deployments or commands run from different directories.

Grok Bot’s HTTP 200 means the routine accepted the event. Check Grok Bot for execution results. If delivery fails or the bridge stops during delivery, the event moves to **held**. Check the routine’s run history before retrying a held event. Use `dismiss` if it already ran or no longer needs delivery.

```sh
whatsapp-for-agents --env-file .env resolve EVENT_ID retry
```

An authorized event source can also use the `grokbot` command directly. Supply one JSON object with a stable `id` and UTC `receivedAt` per new message. That command sends once, so direct integrations handle their own persistence and deduplication.

## Contributing

Run `npm test` to check the webhook adapter with synthetic events. See the [contribution guide](CONTRIBUTING.md) and [security policy](SECURITY.md).

Released under the [MIT License](LICENSE).
