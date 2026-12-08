/**
 * Signed evidence transport (P83-F): Ed25519 signatures over NaFT node-delta events, verified by the
 * market against a registry of public keys. Standard library only (node:crypto).
 *
 * What a valid signature shows: the holder of a registered key signed these exact bytes, and
 * nobody changed them afterwards. What it does not show: that the observations are true, that the
 * method or the calculation is valid, that anyone holds rights to the asset, or that anything is
 * certified. A signature is transport integrity and origin, not a judgement on content.
 *
 * Keys: the market stores public keys only. Private keys stay with the signer (in tests and demos
 * they are generated at run time and never written to disk). Registration requires a proof of
 * possession, so a value that is not a working public key of the registrant is refused.
 *
 * Verification is pure and deterministic (no clock read, no randomness), so journal replay gives
 * the same outcome. It fails closed: an unknown key, a revoked key (whatever the claimed signing
 * time, because the time of a compromise is not known), a signature made after the key was
 * retired, a signature outside the key's validity window or from the future, a different purpose,
 * a changed body or a bad signature are all refused with their own code.
 */
import {sign, verify, createPublicKey, createHash} from 'node:crypto';
import {canonical} from '../shared/canonical.mjs';
import {fail} from '../shared/errors.mjs';

export const SIGNATURE_SCHEMA = 'nftm-evidence-signature/1';
export const REGISTRATION_SCHEMA = 'nftm-key-registration/1';
export const NODE_DELTA_PURPOSE = 'naft-node-delta';
export const PURPOSES = Object.freeze([NODE_DELTA_PURPOSE]);
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const SIGNATURE_BOUNDARY = 'A valid signature shows that the holder of a registered key signed these exact bytes. It does not show that the observations are true, that the method is valid, that anyone holds rights, or that anything is certified.';

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/, B64URL_64 = /^[A-Za-z0-9_-]{86}$/;
export const SIGNATURE_FIELD_SCHEMA = {type: 'object', required: ['schema', 'key_id', 'purpose', 'signed_at_ms', 'body_hash', 'signature'], properties: {
  schema: {type: 'string', enum: [SIGNATURE_SCHEMA]}, key_id: {type: 'string', pattern: '^ed25519-[0-9a-f]{24}$'}, purpose: {type: 'string', enum: PURPOSES},
  signed_at_ms: {type: 'integer', minimum: 0, maximum: 1e15}, body_hash: {type: 'string', pattern: '^[0-9a-f]{64}$'}, signature: {type: 'string', pattern: '^[A-Za-z0-9_-]{86}$'}}};

const sha256 = data => createHash('sha256').update(data).digest('hex');
/** Key id derived from the public key bytes (never chosen by the registrant). */
export const keyIdOf = publicKeyB64u => 'ed25519-' + sha256(Buffer.from(publicKeyB64u, 'base64url')).slice(0, 24);
export const publicKeyRaw = keyObject => keyObject.export({format: 'jwk'}).x;
function publicKeyObject(b64u) {
  if (typeof b64u !== 'string' || !B64URL_32.test(b64u)) return null;
  try { return createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: b64u}, format: 'jwk'}); } catch { return null; }
}
const bodyHashOf = body => sha256(canonical(body));
const headerOf = s => ({schema: s.schema, key_id: s.key_id, purpose: s.purpose, signed_at_ms: s.signed_at_ms, body_hash: s.body_hash});
const verifyBytes = (keyObject, bytes, sigB64u) => { try { return verify(null, Buffer.from(bytes), keyObject, Buffer.from(sigB64u, 'base64url')); } catch { return false; } };

/** Sign a body. `privateKey` is a node:crypto KeyObject held by the signer only. */
export function signBody(body, {privateKey, purpose = NODE_DELTA_PURPOSE, signedAtMs}) {
  const pub = publicKeyRaw(createPublicKey(privateKey));
  const header = {schema: SIGNATURE_SCHEMA, key_id: keyIdOf(pub), purpose, signed_at_ms: signedAtMs, body_hash: bodyHashOf(body)};
  return Object.assign(header, {signature: sign(null, Buffer.from(canonical(header)), privateKey).toString('base64url')});
}

/** A registration request with its proof of possession (the signed statement adds the fixed schema id). */
export function registrationProof({privateKey, purpose = NODE_DELTA_PURPOSE, validFromMs, validUntilMs = null}) {
  const public_key = publicKeyRaw(createPublicKey(privateKey));
  const statement = {schema: REGISTRATION_SCHEMA, public_key, purpose, valid_from_ms: validFromMs, valid_until_ms: validUntilMs};
  return {public_key, purpose, valid_from_ms: validFromMs, valid_until_ms: validUntilMs, proof: sign(null, Buffer.from(canonical(statement)), privateKey).toString('base64url')};
}

/** Check a registration request. Returns the key record to store, or throws a coded error. */
export function prepareKeyRecord(p, {now, registeredBy}) {
  const key = publicKeyObject(p.public_key);
  if (!key) fail('SIGNING_KEY_INVALID', 400);
  if (!PURPOSES.includes(p.purpose)) fail('SIGNING_KEY_PURPOSE_UNKNOWN', 400);
  if (p.valid_until_ms !== null && p.valid_until_ms !== undefined && !(p.valid_until_ms > p.valid_from_ms)) fail('SIGNING_KEY_WINDOW_INVALID', 400);
  const statement = {schema: REGISTRATION_SCHEMA, public_key: p.public_key, purpose: p.purpose, valid_from_ms: p.valid_from_ms, valid_until_ms: p.valid_until_ms ?? null};
  if (typeof p.proof !== 'string' || !B64URL_64.test(p.proof) || !verifyBytes(key, canonical(statement), p.proof)) fail('SIGNING_KEY_PROOF_INVALID', 400);
  return Object.freeze({key_id: keyIdOf(p.public_key), public_key: p.public_key, purpose: p.purpose, status: 'ACTIVE', valid_from_ms: p.valid_from_ms, valid_until_ms: p.valid_until_ms ?? null,
    registered_at_ms: now, registered_by: registeredBy, retired_at_ms: null, revoked_at_ms: null, status_reason: null});
}

/**
 * Verify a signature over `body` (the event without its signature field) against the key records.
 * Returns {ok: true, key_id, body_hash} or {ok: false, code}. `now` is the command time (replayed).
 */
export function verifySignedBody(sig, body, keys, {purpose, now}) {
  if (!sig || sig.schema !== SIGNATURE_SCHEMA) return {ok: false, code: 'EVIDENCE_SIGNATURE_MISSING'};
  if (sig.purpose !== purpose) return {ok: false, code: 'EVIDENCE_SIGNATURE_PURPOSE_MISMATCH'};
  const rec = keys.find(k => k.key_id === sig.key_id);
  if (!rec) return {ok: false, code: 'EVIDENCE_SIGNATURE_UNKNOWN_KEY'};
  if (rec.purpose !== purpose) return {ok: false, code: 'EVIDENCE_SIGNATURE_PURPOSE_MISMATCH'};
  if (rec.status === 'REVOKED') return {ok: false, code: 'EVIDENCE_SIGNATURE_KEY_REVOKED'};
  if (sig.signed_at_ms > now + MAX_FUTURE_SKEW_MS) return {ok: false, code: 'EVIDENCE_SIGNATURE_FROM_FUTURE'};
  if (sig.signed_at_ms < rec.valid_from_ms) return {ok: false, code: 'EVIDENCE_SIGNATURE_BEFORE_KEY_VALID'};
  if (rec.valid_until_ms !== null && (sig.signed_at_ms > rec.valid_until_ms || now > rec.valid_until_ms)) return {ok: false, code: 'EVIDENCE_SIGNATURE_KEY_EXPIRED'};
  if (rec.status === 'RETIRED' && sig.signed_at_ms >= rec.retired_at_ms) return {ok: false, code: 'EVIDENCE_SIGNATURE_AFTER_KEY_RETIRED'};
  const bodyHash = bodyHashOf(body);
  if (sig.body_hash !== bodyHash) return {ok: false, code: 'EVIDENCE_SIGNATURE_BODY_MISMATCH'};
  const key = publicKeyObject(rec.public_key);
  if (!key || !verifyBytes(key, canonical(headerOf(sig)), sig.signature)) return {ok: false, code: 'EVIDENCE_SIGNATURE_INVALID'};
  return {ok: true, key_id: rec.key_id, body_hash: bodyHash};
}

/** Public view of a key record (it holds no secret, but the view is explicit about what is shown). */
export const keyView = k => ({key_id: k.key_id, public_key: k.public_key, purpose: k.purpose, status: k.status, valid_from_ms: k.valid_from_ms, valid_until_ms: k.valid_until_ms,
  registered_at_ms: k.registered_at_ms, registered_by: k.registered_by, retired_at_ms: k.retired_at_ms, revoked_at_ms: k.revoked_at_ms, status_reason: k.status_reason});
