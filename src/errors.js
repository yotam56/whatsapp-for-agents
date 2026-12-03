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
    return { error: { code: err.code, message: err.message, retryable: err.retryable } };
  }
  return { error: { code: 'internal_error', message: err?.message || String(err), retryable: false } };
}
