export class BridgeError extends Error {
  constructor(code, message, { retryable = false, exitCode = 1, detail } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.retryable = retryable;
    this.exitCode = exitCode;
    this.detail = detail;
  }
}

export function toErrorJson(err) {
  if (err instanceof BridgeError) {
    const error = { code: err.code, message: err.message, retryable: err.retryable };
    // Optional machine-readable extras a caller can act on.
    if (err.detail?.retry_after_ms !== undefined) error.retry_after_ms = err.detail.retry_after_ms;
    if (err.detail?.request_id !== undefined) error.request_id = err.detail.request_id;
    return { error };
  }
  return { error: { code: 'internal_error', message: err?.message || String(err), retryable: false } };
}
