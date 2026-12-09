/**
 * Canonical JSON and SHA-256 helpers.
 *
 * Independently written to match the canonical-JSON contract used by NaFT Core for
 * JSON-parsed data: object keys sorted, `undefined` members dropped, primitives encoded
 * with JSON.stringify. Non-finite numbers and non-plain objects are rejected instead of
 * being silently encoded as null, so two different inputs cannot share a hash that way.
 */
import {createHash, createHmac, timingSafeEqual} from 'node:crypto';
import {fail} from './errors.mjs';

export const HEX64 = /^[0-9a-f]{64}$/;

export function assertJsonSafe(value, depth = 0) {
  if (depth > 64) fail('NON_CANONICAL_INPUT', 400);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('NON_CANONICAL_INPUT', 400); return; }
  if (Array.isArray(value)) { for (const v of value) assertJsonSafe(v, depth + 1); return; }
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    for (const k of Object.keys(value)) if (value[k] !== undefined) assertJsonSafe(value[k], depth + 1);
    return;
  }
  fail('NON_CANONICAL_INPUT', 400);
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function sha256Hex(text) { return createHash('sha256').update(text).digest('hex'); }
export function hashObject(value) { return sha256Hex(canonical(value)); }

export function hmacHex(secret, text) { return createHmac('sha256', secret).update(text).digest('hex'); }
export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
export function deepFreeze(x) {
  if (x && typeof x === 'object' && !Object.isFrozen(x)) { Object.freeze(x); for (const v of Object.values(x)) deepFreeze(v); }
  return x;
}
