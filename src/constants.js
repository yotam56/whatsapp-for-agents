// Every fixed timing and limit for 0.3. Times are milliseconds unless the name says otherwise.
const SECOND = 1000;
const MINUTE = 60 * SECOND;

export const RECONCILE_INTERVAL_MS = 30 * SECOND;
export const OVERLAP_MS = 15 * MINUTE;
export const SKEW_MS = 5 * MINUTE;
export const DECRYPT_TIMEOUT_MS = 10 * MINUTE;
export const HEARTBEAT_INTERVAL_MS = 1 * SECOND;
export const HEARTBEAT_ALIVE_MS = 10 * SECOND;
export const CONDITION_FAULT_AFTER_MS = 60 * SECOND;
export const CONDITION_REPOST_MS = 30 * MINUTE;
export const WEBHOOK_FAILING_AFTER_MS = 5 * MINUTE;
export const BACKOFF_BASE_MS = 2 * SECOND;
export const BACKOFF_MAX_MS = 5 * MINUTE;
export const BACKOFF_JITTER = 0.2;
export const PARALLEL_DELIVERIES = 4;
export const WEBHOOK_TIMEOUT_MS = 10 * SECOND;
export const SEND_WAIT_MS = 30 * SECOND;
export const BURST_CHAT_INTERVAL_MS = 1 * SECOND;
export const BURST_PER_MINUTE = 20;
export const BURST_WINDOW_MS = 1 * MINUTE;
export const TEXT_MAX_CODE_POINTS = 4096;
export const ECHO_WINDOW_MS = 2 * MINUTE;
export const WATCHDOG_MS = 90 * SECOND;
export const DRAIN_MS = 10 * SECOND;
export const RETENTION_MS = 30 * 24 * 60 * MINUTE;
export const SYNCING_FALLBACK_MS = 5 * MINUTE;
export const CHROME_RELAUNCH_MIN_MS = 5 * SECOND;
export const CHROME_RELAUNCH_MAX_MS = 5 * MINUTE;
export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 100;

// WhatsApp Web engine.
export const CDP_CONNECT_TIMEOUT_MS = 2500;
export const CDP_CALL_TIMEOUT_MS = 2 * SECOND;
export const CDP_LONG_CALL_TIMEOUT_MS = 30 * SECOND; // send phases and history loading
export const LOAD_EARLIER_MAX_CALLS = 10;
export const PROBE_LOAD_CHATS = 3; // doctor --probe load self-test: most recent non-active chats
export const LISTENER_HEARTBEAT_MS = 5 * SECOND;
export const LISTENER_STALE_MS = 15 * SECOND; // three missed heartbeats: re-install
export const CHAT_OPEN_WAIT_MS = 3 * SECOND; // opened chat must become active within this
export const COMPOSER_READY_MS = 1500; // typed draft must show and Send enable within this
export const SEND_CONFIRM_MS = 10 * SECOND; // own message must appear in the store within this
export const ENGINE_POLL_MS = 100;
export const SEND_CONFIRM_POLL_MS = 250;
