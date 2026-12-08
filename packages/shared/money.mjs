/**
 * Exact fixed-point money and quantity arithmetic on BigInt. No floating point anywhere.
 *
 * Every amount is an integer count of minor units of a declared currency. Rates are
 * integers scaled by RATE_SCALE (1e8). Every division states its rounding mode.
 */
import {fail} from './errors.mjs';

export const RATE_DECIMALS = 8;
export const RATE_SCALE = 10n ** 8n;
export const ROUNDING = Object.freeze(['DOWN', 'UP', 'HALF_UP', 'HALF_EVEN']);

/**
 * Currencies known to the sandbox. SIM-* are simulated settlement units held only in the
 * internal ledger; they are not USDC or JPYC and are never transferred on any chain.
 * Decimals for SIM-* are choices of this simulation, not statements about real tokens.
 * SIM-JPY (P82) is yen held only in the internal ledger; it is not a bank deposit.
 */
export const CURRENCIES = Object.freeze({
  JPY: Object.freeze({code: 'JPY', decimals: 0, kind: 'FIAT_DISPLAY_ONLY', settlement: false, rounding: 'HALF_EVEN'}),
  USD: Object.freeze({code: 'USD', decimals: 2, kind: 'FIAT_DISPLAY_ONLY', settlement: false, rounding: 'HALF_EVEN'}),
  'SIM-USDC': Object.freeze({code: 'SIM-USDC', decimals: 6, kind: 'SIMULATED_STABLECOIN', settlement: true, peg_reference: 'USD', rounding: 'DOWN',
    label: 'Simulated USD-pegged settlement unit (not USDC)'}),
  'SIM-JPYC': Object.freeze({code: 'SIM-JPYC', decimals: 18, kind: 'SIMULATED_STABLECOIN', settlement: true, peg_reference: 'JPY', rounding: 'DOWN',
    label: 'Simulated JPY-pegged settlement unit (not JPYC)'}),
  // P82: yen kept in the internal ledger (rail SIM-JPY-LEDGER / SIM-ZENGIN-TRANSFER). Not bank deposits, not electronic money.
  'SIM-JPY': Object.freeze({code: 'SIM-JPY', decimals: 0, kind: 'SIMULATED_YEN_LEDGER', settlement: true, peg_reference: 'JPY', rounding: 'DOWN',
    label: 'Simulated yen in the internal ledger (not bank deposits)'})
});
export const SETTLEMENT_CURRENCIES = Object.freeze(Object.keys(CURRENCIES).filter(c => CURRENCIES[c].settlement));

export function currency(code) {
  const c = Object.prototype.hasOwnProperty.call(CURRENCIES, code) ? CURRENCIES[code] : null;
  if (!c) fail('UNKNOWN_CURRENCY', 400);
  return c;
}
export function settlementCurrency(code) {
  const c = currency(code);
  if (!c.settlement) fail('NOT_A_SETTLEMENT_CURRENCY', 400);
  return c;
}

const DECIMAL = /^(0|[1-9][0-9]{0,35})(?:\.([0-9]+))?$/;
/** Parse a non-negative decimal string into an integer scaled by 10^decimals. Excess precision is rejected. */
export function parseScaled(text, decimals, code = 'INVALID_DECIMAL') {
  if (typeof text !== 'string') fail(code, 400);
  const m = DECIMAL.exec(text);
  if (!m) fail(code, 400);
  const frac = m[2] || '';
  if (frac.length > decimals) fail(code + ':TOO_MANY_DECIMALS', 400);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}
export function formatScaled(value, decimals, {trim = true} = {}) {
  if (typeof value !== 'bigint') fail('INTERNAL_NOT_BIGINT', 500);
  const negative = value < 0n, abs = negative ? -value : value, scale = 10n ** BigInt(decimals);
  let frac = decimals ? (abs % scale).toString().padStart(decimals, '0') : '';
  if (trim) frac = frac.replace(/0+$/, '');
  return (negative ? '-' : '') + (abs / scale).toString() + (frac ? '.' + frac : '');
}
export function parseAmount(text, code) { const c = currency(code); return parseScaled(text, c.decimals, 'INVALID_AMOUNT'); }
export function formatAmount(minor, code, options) { return formatScaled(minor, currency(code).decimals, options); }
export function parseRate(text, code = 'INVALID_RATE') {
  const r = parseScaled(text, RATE_DECIMALS, code);
  if (r <= 0n) fail(code, 400);
  return r;
}

/** round(a * b / c) with an explicit mode. a, b >= 0, c > 0. */
export function mulDiv(a, b, c, mode) {
  if (typeof a !== 'bigint' || typeof b !== 'bigint' || typeof c !== 'bigint' || c <= 0n || a < 0n || b < 0n) fail('INTERNAL_MULDIV_DOMAIN', 500);
  if (!ROUNDING.includes(mode)) fail('INTERNAL_ROUNDING_MODE', 500);
  const n = a * b, q = n / c, r = n % c;
  if (r === 0n || mode === 'DOWN') return q;
  if (mode === 'UP') return q + 1n;
  const twice = 2n * r;
  if (twice > c) return q + 1n;
  if (twice < c) return q;
  return mode === 'HALF_UP' ? q + 1n : (q % 2n === 0n ? q : q + 1n);
}

/** Notional of `qtyBase` (scaled by 10^quantityDecimals) at a per-whole-unit price. Rounded DOWN. */
export function notional(priceMinor, qtyBase, quantityDecimals) {
  return mulDiv(priceMinor, qtyBase, 10n ** BigInt(quantityDecimals), 'DOWN');
}
/** Fee in basis points, rounded UP so the market never under-collects a declared fee. */
export function feeBps(amountMinor, bps) {
  if (!Number.isInteger(bps) || bps < 0 || bps > 1000) fail('INVALID_FEE_BPS', 400);
  return mulDiv(amountMinor, BigInt(bps), 10000n, 'UP');
}

/** value_minor(from) * rate -> minor(to). `rate` is "to per 1 whole from" scaled by RATE_SCALE. */
export function convertMinor(minor, fromDecimals, rateScaled, toDecimals, mode) {
  return mulDiv(minor * 10n ** BigInt(toDecimals), rateScaled, RATE_SCALE * 10n ** BigInt(fromDecimals), mode);
}
/** Inverse direction: divide by a rate expressed as "from per 1 whole to". */
export function convertMinorInverse(minor, fromDecimals, rateScaled, toDecimals, mode) {
  return mulDiv(minor * 10n ** BigInt(toDecimals), RATE_SCALE, rateScaled * 10n ** BigInt(fromDecimals), mode);
}
