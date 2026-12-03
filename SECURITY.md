# Security policy

Use [GitHub private vulnerability reporting](https://github.com/yotam56/whatsapp-for-agents/security/advisories/new) to report a suspected vulnerability. Include the affected version, reproduction steps with synthetic messages, and the impact. Keep live credentials, phone numbers, browser profiles, and chat contents out of the report.

If a credential has been exposed, revoke or rotate it through the service that issued it.

## What the bridge can access

The process that runs `whatsapp-for-agents` holds a logged-in WhatsApp session: it can read every chat and send as the account. To keep that auditable:

- There are no npm dependencies.
- The only connections are CDP to Chrome on `127.0.0.1` and HTTPS POSTs to your configured webhook. No telemetry, analytics, update checks or crash reporting. A test enforces which modules may use network APIs.
- It never reads, copies or uploads the Chrome profile or WhatsApp keys. Message content goes only to your webhook. The SQLite file is mode 0600 on macOS and Linux; Windows ignores POSIX modes, so keep the file inside your user profile, where its ACLs apply.
- It opens no listening port. Keep Chrome's debugging port bound to `127.0.0.1`: it controls the whole browser profile.
- The webhook key is required and never generated for you. Treat it and the env file as secrets.
