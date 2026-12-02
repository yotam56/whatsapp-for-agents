# Contributing to WhatsApp for Agents

Use a [GitHub issue](https://github.com/yotam56/whatsapp-for-agents/issues) to report a bug or propose an integration. Include your platform, agent version, integration method, and the behavior you expected. Use synthetic messages and redact account identifiers, phone numbers, session data, and credentials. For security issues, follow the [security policy](SECURITY.md).

Keep incoming event detection deterministic. Use synthetic fixtures to reproduce issues with duplicate events, missed dispatches, or reconnects. When adding an integration, include its install steps, required permissions, and a way to verify delivery without exposing private conversations.
