/** Fail-closed error type. `code` is a stable machine-readable reason; `status` an HTTP hint. */
export class MarketError extends Error {
  constructor(code, status = 422, detail = undefined) {
    super(code);
    this.name = 'MarketError';
    this.code = code;
    this.status = status;
    if (detail !== undefined) this.detail = detail;
  }
}
export function fail(code, status = 422, detail = undefined) { throw new MarketError(code, status, detail); }
export function ensure(condition, code, status = 422) { if (!condition) fail(code, status); }
