/**
 * Signed time and received time (PROJECT VERITAS, Gate C).
 *
 * Three times are kept apart and never merged:
 * - signed_at_ms: the time the signer wrote into the signature. The signer chooses it; nothing checks it.
 * - received_at_ms: the time the receiver's clock read when the statement arrived (the market clock, or the
 *   verifier's own clock). It bounds the signing time from above only if that clock is trusted.
 * - a timestamp token: a third party's statement that a hash existed at a time. Only a token from a trusted
 *   external timestamp authority could verify the signing time. This sandbox has none. It can issue tokens
 *   from a simulated authority, and those are reported as SIMULATED, never as verified.
 *
 * So the time status is UNVERIFIED (no token), SIMULATED_ONLY (a valid token from the simulated authority)
 * or INVALID (a token that does not check). A token that claims to come from a real authority is reported
 * as UNSUPPORTED: verifying RFC 3161 tokens is not implemented, and claiming it would be false.
 */
import {sign, verify, createHash} from 'node:crypto';
import {canonical} from '../shared/canonical.mjs';
import {keyIdOf, publicKeyOf, publicKeyObject} from './trust-domains.mjs';

export const TIMESTAMP_SCHEMA = 'nftm-timestamp-token/1';
export const SIMULATED_AUTHORITY = 'SIMULATED-TSA';
export const TIME_STATUSES = Object.freeze(['UNVERIFIED', 'SIMULATED_ONLY', 'INVALID']);
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const DEFAULT_LATE_DELIVERY_MS = 24 * 60 * 60 * 1000;

/** A token from the simulated authority (tests and demos). It is marked simulated in its signed body. */
export function issueSimulatedTimestamp({privateKey, messageHash, timeMs}) {
  const body = {schema: TIMESTAMP_SCHEMA, authority: SIMULATED_AUTHORITY, simulated: true, message_hash: messageHash, time_ms: timeMs, key_id: keyIdOf(publicKeyOf(privateKey))};
  return {...body, signature: sign(null, Buffer.from(canonical(body)), privateKey).toString('base64url')};
}

/**
 * Assess the time of one signed statement.
 * `timestampKeys`: anchors or key records of the TIMESTAMP domain ({key_id or anchor_key_id, public_key, simulated}).
 */
export function assessTime({signedAtMs, receivedAtMs, messageHash, token = null}, {timestampKeys = [], lateDeliveryMs = DEFAULT_LATE_DELIVERY_MS} = {}) {
  const notes = [];
  if (Number.isSafeInteger(signedAtMs) && Number.isSafeInteger(receivedAtMs)) {
    if (signedAtMs > receivedAtMs + MAX_FUTURE_SKEW_MS) notes.push('SIGNED_TIME_AFTER_RECEIVED_TIME');
    else if (receivedAtMs - signedAtMs > lateDeliveryMs) notes.push('DELIVERED_LONG_AFTER_SIGNED_TIME');
  }
  let status = 'UNVERIFIED', external = 'NONE', tokenTime = null;
  if (token) {
    const {signature, ...body} = token;
    const key = timestampKeys.find(k => (k.key_id ?? k.anchor_key_id) === token.key_id);
    const pub = key && publicKeyObject(key.public_key);
    let sigOk = false;
    try { sigOk = !!pub && typeof signature === 'string' && verify(null, Buffer.from(canonical(body)), pub, Buffer.from(signature, 'base64url')); } catch { sigOk = false; }
    if (token.schema !== TIMESTAMP_SCHEMA) { status = 'INVALID'; external = 'TOKEN_SCHEMA_UNKNOWN'; }
    else if (token.simulated !== true || token.authority !== SIMULATED_AUTHORITY) { status = 'UNVERIFIED'; external = 'UNSUPPORTED_EXTERNAL_TIMESTAMP'; }
    else if (!key) { status = 'INVALID'; external = 'TIMESTAMP_KEY_UNKNOWN'; }
    else if (!sigOk) { status = 'INVALID'; external = 'TIMESTAMP_SIGNATURE_INVALID'; }
    else if (token.message_hash !== messageHash) { status = 'INVALID'; external = 'TIMESTAMP_FOR_OTHER_MESSAGE'; }
    else {
      status = 'SIMULATED_ONLY'; external = 'SIMULATED_TIMESTAMP'; tokenTime = token.time_ms;
      if (Number.isSafeInteger(signedAtMs) && signedAtMs > token.time_ms + MAX_FUTURE_SKEW_MS) notes.push('SIGNED_TIME_AFTER_TIMESTAMP');
    }
  }
  return {signed_at_ms: signedAtMs ?? null, signed_time: 'CLAIMED_BY_SIGNER', received_at_ms: receivedAtMs ?? null, received_time: 'RECEIVER_CLOCK',
    external_timestamp: external, timestamp_time_ms: tokenTime, status, verified_by_trusted_external_timestamp: false, notes};
}
export const messageHashOf = value => createHash('sha256').update(canonical(value)).digest('hex');
