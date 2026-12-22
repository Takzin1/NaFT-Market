/**
 * Exact rational arithmetic on BigInt for quantification and valuation. No floating point.
 *
 * A value is a frozen {n, d} pair with d > 0 and gcd(|n|, d) = 1, so equal values have equal
 * representations and hash the same. Rounding happens only in `toDecimal`, which names its mode.
 * Bit lengths are bounded so that a hostile formula or input cannot grow numbers without limit.
 */
import {fail} from './errors.mjs';

const MAX_BITS = 4096;
const DECIMAL = /^(-)?(0|[1-9][0-9]{0,39})(?:\.([0-9]{1,30}))?$/;
const FRACTION = /^(-)?(0|[1-9][0-9]{0,1200})\/([1-9][0-9]{0,1200})$/;
export const RATIONAL_ROUNDING = Object.freeze(['FLOOR', 'CEIL', 'DOWN', 'HALF_EVEN']);

const abs = x => x < 0n ? -x : x;
function gcd(a, b) { a = abs(a); b = abs(b); while (b) [a, b] = [b, a % b]; return a; }
function bits(x) { return abs(x).toString(2).length; }

export function rat(n, d = 1n) {
  if (typeof n !== 'bigint' || typeof d !== 'bigint') fail('INTERNAL_RATIONAL_TYPE', 500);
  if (d === 0n) fail('DIVISION_BY_ZERO', 422);
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d) || 1n;
  n /= g; d /= g;
  if (bits(n) > MAX_BITS || bits(d) > MAX_BITS) fail('RATIONAL_OUT_OF_RANGE', 422);
  return Object.freeze({n, d});
}
export const ZERO = rat(0n), ONE = rat(1n);
export const isRational = x => !!x && typeof x.n === 'bigint' && typeof x.d === 'bigint';

/** Parse a decimal string ("-12.5") or an exact fraction ("25/2"). Anything else is refused. */
export function parseRational(text, code = 'INVALID_NUMBER') {
  if (typeof text !== 'string') fail(code, 400);
  let m = DECIMAL.exec(text);
  if (m) {
    const frac = m[3] || '';
    const n = BigInt(m[2] + frac) * (m[1] ? -1n : 1n);
    return rat(n, 10n ** BigInt(frac.length));
  }
  m = FRACTION.exec(text);
  if (m) return rat(BigInt(m[2]) * (m[1] ? -1n : 1n), BigInt(m[3]));
  return fail(code, 400);
}
export const add = (a, b) => rat(a.n * b.d + b.n * a.d, a.d * b.d);
export const sub = (a, b) => rat(a.n * b.d - b.n * a.d, a.d * b.d);
export const mul = (a, b) => rat(a.n * b.n, a.d * b.d);
export const div = (a, b) => { if (b.n === 0n) fail('DIVISION_BY_ZERO', 422); return rat(a.n * b.d, a.d * b.n); };
export const neg = a => rat(-a.n, a.d);
export const cmp = (a, b) => { const x = a.n * b.d, y = b.n * a.d; return x < y ? -1 : x > y ? 1 : 0; };
export const min = (a, b) => cmp(a, b) <= 0 ? a : b;
export const max = (a, b) => cmp(a, b) >= 0 ? a : b;
export const isNegative = a => a.n < 0n;
export const isZero = a => a.n === 0n;

/** Exact text form, used in hashes and traces: "n/d", or "n" when d = 1. */
export function toFraction(a) { return a.d === 1n ? a.n.toString() : a.n.toString() + '/' + a.d.toString(); }

/** Integer m with m / 10^decimals the rounding of `a` by `mode`. */
export function toScaled(a, decimals, mode) {
  if (!RATIONAL_ROUNDING.includes(mode)) fail('INTERNAL_ROUNDING_MODE', 500);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) fail('INTERNAL_DECIMALS', 500);
  const num = a.n * 10n ** BigInt(decimals), q = num / a.d, r = num % a.d;  // q truncated toward zero
  if (r === 0n) return q;
  const negative = num < 0n;
  if (mode === 'DOWN') return q;
  if (mode === 'FLOOR') return negative ? q - 1n : q;
  if (mode === 'CEIL') return negative ? q : q + 1n;
  const twice = 2n * abs(r);
  const away = negative ? q - 1n : q + 1n;
  if (twice > a.d) return away;
  if (twice < a.d) return q;
  return q % 2n === 0n ? q : away;
}
export function scaledToText(m, decimals) {
  const negative = m < 0n, x = abs(m), s = 10n ** BigInt(decimals);
  const frac = decimals ? '.' + (x % s).toString().padStart(decimals, '0') : '';
  return (negative ? '-' : '') + (x / s).toString() + frac;
}
/** Decimal text with exactly `decimals` places, rounded once by `mode`. */
export function toDecimal(a, decimals, mode) { return scaledToText(toScaled(a, decimals, mode), decimals); }
