/**
 * Trust domains, trust anchors and key certificates (PROJECT VERITAS, Gate C).
 *
 * A trust domain is one kind of statement that a key may sign: NaFT evidence events, credit registry
 * statements, market verification packages, market checkpoints, timestamp tokens. A key belongs to
 * exactly one domain and one purpose, and a signature is only checked against keys of the domain the
 * verifier asked for. A key of one domain never verifies a statement of another.
 *
 * Each domain has its own anchors: public keys that the verifier pinned itself, through a channel it
 * names (`obtained_via`). Anchors only sign key certificates. Registering a key, or rotating one, widens
 * what the verifier accepts, so it needs a certificate signed by an anchor of the key's domain, and a
 * proof that the registrant holds the private key, bound to that certificate. Narrowing trust (retiring
 * or revoking a key) needs no anchor signature: refusing more is always allowed.
 *
 * An anchor that arrived through the same channel as the artifact it is meant to check is not an
 * independent anchor: whoever controls that channel can replace both. `anchorIndependence` reports
 * this, and no verifier in this repository reports trust as independent in that case.
 *
 * Pure and deterministic: no clock read, no randomness except in the issuing helpers that the caller
 * runs (an authorization id is chosen by the issuer). Private keys are node:crypto KeyObjects held by
 * the caller; nothing here writes a key anywhere.
 */
import {sign, verify, createPublicKey, createHash, randomBytes} from 'node:crypto';
import {canonical} from '../shared/canonical.mjs';

export const TRUST_DOMAINS = Object.freeze({
  NAFT_EVIDENCE: Object.freeze({purposes: Object.freeze(['naft-node-delta']), signs: 'NaFT node-delta events (evidence source)'}),
  REGISTRY_STATEMENT: Object.freeze({purposes: Object.freeze(['credit-registry-statement']), signs: 'credit registry statements (registry operator)'}),
  MARKET_PACKAGE: Object.freeze({purposes: Object.freeze(['credit-verification-package']), signs: 'credit verification packages (market)'}),
  MARKET_CHECKPOINT: Object.freeze({purposes: Object.freeze(['market-checkpoint']), signs: 'journal checkpoints (market)'}),
  TIMESTAMP: Object.freeze({purposes: Object.freeze(['timestamp-token']), signs: 'timestamp tokens (timestamp authority; only a simulated one exists in this sandbox)'})
});
export const DOMAIN_IDS = Object.freeze(Object.keys(TRUST_DOMAINS));
export const ANCHOR_SCHEMA = 'nftm-trust-anchor/1';
export const CERTIFICATE_SCHEMA = 'nftm-key-certificate/1';
export const POSSESSION_SCHEMA = 'nftm-key-possession/1';
export const CERTIFICATE_ACTIONS = Object.freeze(['REGISTER', 'ROTATE']);
/** Channels that are never independent of the artifact. */
export const DEPENDENT_CHANNELS = Object.freeze(['BUNDLED_WITH_ARTIFACT', 'SAME_RESPONSE', 'UNDECLARED']);
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/, B64URL_64 = /^[A-Za-z0-9_-]{86}$/, HEX32 = /^[0-9a-f]{32}$/;
const sha256 = data => createHash('sha256').update(data).digest('hex');
export const hashOf = value => sha256(canonical(value));
/** Same key id rule as the evidence transport: derived from the public key bytes, never chosen. */
export const keyIdOf = publicKeyB64u => 'ed25519-' + sha256(Buffer.from(publicKeyB64u, 'base64url')).slice(0, 24);
export const publicKeyOf = privateKey => createPublicKey(privateKey).export({format: 'jwk'}).x;
export function publicKeyObject(b64u) {
  if (typeof b64u !== 'string' || !B64URL_32.test(b64u)) return null;
  try { return createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: b64u}, format: 'jwk'}); } catch { return null; }
}
const verifyBytes = (b64u, bytes, sig) => {
  const key = publicKeyObject(b64u);
  if (!key || typeof sig !== 'string' || !B64URL_64.test(sig)) return false;
  try { return verify(null, Buffer.from(bytes), key, Buffer.from(sig, 'base64url')); } catch { return false; }
};
const signBytes = (privateKey, bytes) => sign(null, Buffer.from(bytes), privateKey).toString('base64url');

export function domainOfPurpose(purpose) {
  return DOMAIN_IDS.find(d => TRUST_DOMAINS[d].purposes.includes(purpose)) ?? null;
}

/** An anchor as the verifier pins it. `obtained_via.channel` names how the verifier got it. */
export function makeAnchor({domain, publicKey, channel, reference = null, pinnedAtMs}) {
  return {schema: ANCHOR_SCHEMA, domain, anchor_key_id: keyIdOf(publicKey), public_key: publicKey, obtained_via: {channel, reference}, pinned_at_ms: pinnedAtMs};
}

/** Shape check of an anchor list. Throws nothing: returns the problems found. */
export function checkAnchors(anchors) {
  const problems = [], seen = new Map();
  if (!Array.isArray(anchors)) return ['ANCHORS_NOT_A_LIST'];
  for (const a of anchors) {
    if (!a || a.schema !== ANCHOR_SCHEMA) { problems.push('ANCHOR_SCHEMA'); continue; }
    if (!DOMAIN_IDS.includes(a.domain)) problems.push('ANCHOR_DOMAIN_UNKNOWN:' + a.domain);
    if (!publicKeyObject(a.public_key) || a.anchor_key_id !== keyIdOf(a.public_key)) problems.push('ANCHOR_KEY_INVALID:' + a.anchor_key_id);
    const other = seen.get(a.anchor_key_id);
    if (other && other !== a.domain) problems.push('ANCHOR_KEY_IN_TWO_DOMAINS:' + a.anchor_key_id);
    seen.set(a.anchor_key_id, a.domain);
  }
  return problems;
}

/**
 * Whether an anchor is independent of an artifact. `artifactChannel` is the channel the artifact came
 * through. Independent only when the anchor names a channel, that channel is not one of the dependent
 * channels, and it differs from the artifact's channel.
 */
export function anchorIndependence(anchor, artifactChannel) {
  const channel = anchor?.obtained_via?.channel ?? 'UNDECLARED';
  if (DEPENDENT_CHANNELS.includes(channel)) return {independent: false, status: channel === 'UNDECLARED' ? 'CHANNEL_UNDECLARED' : 'SAME_CHANNEL_AS_ARTIFACT', channel};
  if (typeof artifactChannel !== 'string' || !artifactChannel) return {independent: false, status: 'ARTIFACT_CHANNEL_UNDECLARED', channel};
  if (channel === artifactChannel) return {independent: false, status: 'SAME_CHANNEL_AS_ARTIFACT', channel};
  return {independent: true, status: 'PINNED_THROUGH_OTHER_CHANNEL', channel};
}

/** Issue a key certificate (run by the anchor holder). `authorizationId` is single-use; random when omitted. */
export function issueCertificate({anchorPrivateKey, domain, purpose, action = 'REGISTER', subjectPublicKey, validFromMs, validUntilMs = null, replacesKeyId = null,
  issuedAtMs, notAfterMs, authorizationId = randomBytes(16).toString('hex')}) {
  const issuerPub = publicKeyOf(anchorPrivateKey);
  const body = {schema: CERTIFICATE_SCHEMA, domain, purpose, action, subject_key_id: keyIdOf(subjectPublicKey), subject_public_key: subjectPublicKey,
    valid_from_ms: validFromMs, valid_until_ms: validUntilMs, replaces_key_id: replacesKeyId, authorization_id: authorizationId,
    issued_at_ms: issuedAtMs, not_after_ms: notAfterMs, issuer_key_id: keyIdOf(issuerPub)};
  return {...body, signature: signBytes(anchorPrivateKey, canonical(body))};
}
const certificateBody = c => { const {signature, ...body} = c; return body; };
export const certificateHash = c => hashOf(certificateBody(c));

/** Proof of possession by the subject key, bound to one certificate (so a proof cannot be reused for another). */
export function possessionProof(subjectPrivateKey, certificate) {
  return signBytes(subjectPrivateKey, canonical({schema: POSSESSION_SCHEMA, certificate_hash: certificateHash(certificate)}));
}

/**
 * Verify a certificate and its possession proof against the verifier's anchors.
 * Returns {ok: true, domain, anchor_key_id, certificate_hash} or {ok: false, code}.
 * `usedAuthorizations` is a Set of authorization ids already consumed (replay prevention).
 */
export function verifyCertificate(cert, proof, anchors, {now, action, purpose = null, usedAuthorizations = new Set()}) {
  const known = ['schema', 'domain', 'purpose', 'action', 'subject_key_id', 'subject_public_key', 'valid_from_ms', 'valid_until_ms', 'replaces_key_id', 'authorization_id',
    'issued_at_ms', 'not_after_ms', 'issuer_key_id', 'signature'];
  if (!cert || typeof cert !== 'object' || cert.schema !== CERTIFICATE_SCHEMA || Object.keys(cert).some(k => !known.includes(k))) return {ok: false, code: 'KEY_CERTIFICATE_SCHEMA'};
  if (!CERTIFICATE_ACTIONS.includes(cert.action) || cert.action !== action) return {ok: false, code: 'KEY_CERTIFICATE_ACTION_MISMATCH'};
  if (!DOMAIN_IDS.includes(cert.domain) || domainOfPurpose(cert.purpose) !== cert.domain) return {ok: false, code: 'KEY_CERTIFICATE_DOMAIN_MISMATCH'};
  if (purpose !== null && cert.purpose !== purpose) return {ok: false, code: 'KEY_CERTIFICATE_DOMAIN_MISMATCH'};
  if (typeof cert.authorization_id !== 'string' || !HEX32.test(cert.authorization_id)) return {ok: false, code: 'KEY_CERTIFICATE_SCHEMA'};
  if (![cert.valid_from_ms, cert.issued_at_ms, cert.not_after_ms].every(Number.isSafeInteger)) return {ok: false, code: 'KEY_CERTIFICATE_SCHEMA'};
  if (cert.valid_until_ms !== null && !(Number.isSafeInteger(cert.valid_until_ms) && cert.valid_until_ms > cert.valid_from_ms)) return {ok: false, code: 'KEY_CERTIFICATE_WINDOW_INVALID'};
  if ((cert.action === 'ROTATE') !== (typeof cert.replaces_key_id === 'string')) return {ok: false, code: 'KEY_CERTIFICATE_ACTION_MISMATCH'};
  if (!publicKeyObject(cert.subject_public_key) || cert.subject_key_id !== keyIdOf(cert.subject_public_key)) return {ok: false, code: 'KEY_CERTIFICATE_SUBJECT_INVALID'};
  const anchor = (anchors || []).find(a => a.anchor_key_id === cert.issuer_key_id);
  if (!anchor) return {ok: false, code: 'KEY_CERTIFICATE_UNKNOWN_ANCHOR'};
  if (anchor.domain !== cert.domain) return {ok: false, code: 'KEY_CERTIFICATE_DOMAIN_MISMATCH'};
  if ((anchors || []).some(a => a.anchor_key_id === cert.subject_key_id)) return {ok: false, code: 'KEY_CERTIFICATE_SUBJECT_IS_ANCHOR'};
  if (!verifyBytes(anchor.public_key, canonical(certificateBody(cert)), cert.signature)) return {ok: false, code: 'KEY_CERTIFICATE_SIGNATURE_INVALID'};
  if (cert.issued_at_ms > now + MAX_FUTURE_SKEW_MS) return {ok: false, code: 'KEY_CERTIFICATE_FROM_FUTURE'};
  if (now > cert.not_after_ms) return {ok: false, code: 'KEY_CERTIFICATE_EXPIRED'};
  if (usedAuthorizations.has(cert.authorization_id)) return {ok: false, code: 'KEY_AUTHORIZATION_REUSED'};
  const hash = certificateHash(cert);
  if (!verifyBytes(cert.subject_public_key, canonical({schema: POSSESSION_SCHEMA, certificate_hash: hash}), proof)) return {ok: false, code: 'KEY_POSSESSION_PROOF_INVALID'};
  return {ok: true, domain: cert.domain, anchor_key_id: anchor.anchor_key_id, certificate_hash: hash};
}
