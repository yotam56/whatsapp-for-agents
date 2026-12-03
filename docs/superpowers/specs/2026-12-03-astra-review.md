# Independent review of the phase 1 spec (revision 1)

Reviewer: GPT-6 Astra via Codex CLI, read-only · Date: 2026-12-03.
The owner chose to follow it in full; revision 2 of the spec applies it.

---

**1. Verdict**

The main intent survives, but phase 1 is over-engineered around deployment options and secondary commands, while under-specified where reliability actually depends on WhatsApp internals.

Keep the listener → durable inbox → webhook → read/reply architecture. Do not approve the current “never miss,” “never double,” or “no queue delay” promises.

**2. Over-engineering**

- **§3, §8, §12: four platforms, Docker, headless QR.** This multiplies deployment work before the capture mechanism is proven. Ship one documented desktop setup and supervisor first; move headless packaging and other platforms to 1.5.
- **§6.2, §6.3, §9: `BATCH`, `WEBHOOK_PAYLOAD`, dual authentication.** Ship immediate individual events, one payload, and the existing HTTPS/Bearer authentication. Defer batching, payload modes, and optional HMAC.
- **§6.5, §8: typing, reactions, automatic mark-read modes.** None is necessary for text conversation. Defer them; leave read state alone by default. Webhook acceptance does not mean the agent has read anything.
- **§6.4: reply guard and `REPLY_ALLOW`.** This is policy despite the stated intent. One historical incoming message is neither meaningful authorization nor necessary for correct targeting. Remove it; retain exact-ID targeting and technical destination validation.
- **§6.1, §10, §15: optional DOM fallback.** Maintaining two ingestion engines increases failure combinations and supplies misleading partial coverage. Fail visibly when the store adapter breaks.
- **§6.5, §9: three configurable send limits.** Keep a simple burst limiter. Defer the configuration grammar and arbitrary daily quota; 200 sends/day can interrupt ordinary conversation.
- **§4: “zero dependencies” as architectural justification.** Zero dependencies does not mean low maintenance. You are assuming ownership of an unofficial WhatsApp adapter. Treat that as a cost, not proof of simplicity.

**3. Essential and must stay**

- **§4–§6.1: persistent CDP, reload handling, reconciliation and catch-up.** A listener alone cannot cover disconnections or attachment gaps.
- **§6.1, §6.3: transactional message storage, dedupe and durable delivery retries.** These prevent restarts from losing accepted work. Existing SQLite primitives are reusable.
- **§5, §6.5: one browser owner, verified destinations, durable send states and idempotency.** These prevent competing actions, wrong-chat replies and blind resends after uncertain outcomes.
- **§6.6, §12: supervision, observable failures and live outage tests.** Fixture tests cannot establish that private WhatsApp APIs actually provide the promised coverage.
- **§7, §8: stable identities and persisted conversation context.** Replies must remain possible after navigation, reload or the original message leaving the rendered screen.

**4. Missing or wrong**

- **§6.1: reconciliation can permanently skip missed messages.** If timestamp 100 was recorded but timestamp 99 was missed, a chat whose latest timestamp remains 100 is never rescanned. Use overlapping reconciliation independent of timestamp advancement. The baseline-minus-five-minutes rule also permits recent startup history to wake; it does not guarantee “never wakes on old history.”
- **§2, §6.1, §6.3, §6.6: reliability promises contradict deliberate abandonment.** A 24-hour capture window and one-hour delivery expiry cannot provide “never miss.” Incomplete catch-up must affect health until resolved. Preserve pending work; explicitly report unrecoverable gaps. Do not promise an exact missing-message count when history is unavailable.
- **§6.1: `Msg.add` is insufficient.** Messages can initially be ciphertext and later change type; permanently deduping the placeholder would lose the eventual text. Reactions require separate handling in the current [whatsapp-web.js implementation](https://github.com/pedroslopez/whatsapp-web.js/blob/main/src/Client.js). Prove capture and history loading live before expanding the CLI.
- **§6.1, §6.5: own-send tagging has an unresolved race.** The current composer path discovers the ID after sending. It cannot persist that ID beforehand. Choose an explicit solution: preallocate and persist the outgoing key through a verified store action, or implement crash-safe echo correlation.
- **§2, §6.3: duplicates happen without crashes.** An accepted request whose response is lost will be retried. Require receiver dedupe and durable acceptance before 2xx. Also document how the agent obtains shell access to the bridge host; a webhook alone does not provide two-way integration.
- **§2, §5, §6.3: latency claims conflict with ordering.** A failed earlier event can block later messages for an hour. Durable commit must precede dispatch and counts toward latency. Measure local observation-to-dispatch; sender timestamps cannot validate a 300-ms bridge target.
- **§5, §6.6: ownership and health need enforcement.** Prevent two watchers. Keep slow actions from blocking ingestion. Persistent database failure must become unhealthy. A watchdog on a blocked event loop cannot rescue itself; external supervision is necessary. A dead webhook cannot report its own failure through that webhook.

**5. Smallest viable phase 1**

1. One account, one tab, one supervised watcher.
2. Verified direct-message capture, including delayed decryption.
3. SQLite message storage and stable-ID dedupe.
4. Reload recovery and overlapping catch-up with explicit coverage failures.
5. Immediate durable webhook delivery and receiver dedupe contract.
6. `read`, `history`, and exact-ID text `reply`/`send`.
7. Idempotent sends, echo suppression and visible uncertain outcomes.
8. `init`, `status`, minimal diagnostics, preserved upgrade state, and live restart/outage verification.

**Phase 1.5:** group wake routing, reactions, typing, read receipts, batching, additional authentication/payload options, headless login, Docker and broader platform packaging.