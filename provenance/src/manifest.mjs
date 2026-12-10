import {createPrivateKey, createPublicKey, sign, verify as verifySignature} from 'node:crypto';
import {sha} from '../../buyer/src/verify.mjs';

export const SCHEMA = 'naft-evidence-manifest/2';
export const HEX = /^[0-9a-f]{64}$/;
export const LOT = /^SYN-[A-Z0-9-]{1,72}$/;
export const ARTIFACTS = Object.freeze(['raw_csv', 'source', 'mapping', 'repairs', 'normalized', 'methodology', 'buyer_pack', 'valuation']);
export const ensure = (predicate, code) => { if (!predicate) throw new Error(code); };
export const exact = (obj, keys) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));

/** Canonical JSON subset: Unicode scalar strings, safe integers, sorted UTF-16 keys. */
export function canonical(x) {
  if (x === null || typeof x === 'boolean') return JSON.stringify(x);
  if (typeof x === 'string') {
    ensure(!/[\uD800-\uDFFF]/u.test(x), 'CANONICAL_UNPAIRED_SURROGATE');
    return JSON.stringify(x);
  }
  if (typeof x === 'number') {
    ensure(Number.isSafeInteger(x) && !Object.is(x, -0), 'CANONICAL_INTEGER_REQUIRED');
    return String(x);
  }
  if (Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']';
  ensure(x && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null), 'CANONICAL_OBJECT_REQUIRED');
  return '{' + Object.keys(x).sort().map(k => canonical(k) + ':' + canonical(x[k])).join(',') + '}';
}
export const bytesOf = value => Buffer.from(canonical(value));
export const hashValue = value => sha(bytesOf(value));

const ident = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const date = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && Number.isFinite(Date.parse(x))
  && new Date(x).toISOString().slice(0, 10) === x;
const binary = /^[A-Za-z0-9+/]+={0,2}$/;
function base64(value) {
  ensure(typeof value === 'string' && binary.test(value), 'BASE64_INVALID');
  const decoded = Buffer.from(value, 'base64');
  ensure(decoded.toString('base64') === value, 'BASE64_INVALID');
  return decoded;
}

export function validateManifest(m) {
  ensure(exact(m, ['schema', 'issuer_id', 'issued_on', 'lot_id', 'version', 'previous_manifest_sha256', 'row', 'source_kind',
    'price_kind', 'result_kind', 'artifacts']) && m.schema === SCHEMA && typeof m.issuer_id === 'string' && ident.test(m.issuer_id) && date(m.issued_on)
    && typeof m.lot_id === 'string' && LOT.test(m.lot_id) && Number.isSafeInteger(m.version) && m.version >= 1 && Number.isSafeInteger(m.row) && m.row >= 2
    && (m.version === 1 ? m.previous_manifest_sha256 === null : HEX.test(m.previous_manifest_sha256))
    && m.source_kind === 'SYNTHETIC_INPUT' && m.price_kind === 'RESEARCH_ASSUMPTION'
    && m.result_kind === 'HYPOTHETICAL_ESTIMATE' && exact(m.artifacts, ARTIFACTS)
    && ARTIFACTS.every(kind => kind === 'repairs' && m.artifacts[kind] === null || typeof m.artifacts[kind] === 'string' && HEX.test(m.artifacts[kind])),
  'MANIFEST_SCHEMA');
}

export function issuerKey(issuerId, privateKey) {
  const key = createPublicKey(privateKey);
  ensure(key.asymmetricKeyType === 'ed25519', 'ED25519_KEY_REQUIRED');
  const spki = key.export({type: 'spki', format: 'der'});
  return {issuer_id: issuerId, key_sha256: sha(spki), spki_base64: spki.toString('base64')};
}

export function signManifest(manifest, privateKey) {
  validateManifest(manifest);
  const key = typeof privateKey?.export === 'function' ? privateKey : createPrivateKey(privateKey);
  const issuer = issuerKey(manifest.issuer_id, key);
  return {manifest, signature: {algorithm: 'Ed25519', key_sha256: issuer.key_sha256, value: sign(null, bytesOf(manifest), key).toString('base64')}};
}

export function authenticate(envelope, anchor) {
  ensure(exact(envelope, ['manifest', 'signature']), 'ENVELOPE_SCHEMA');
  const {manifest, signature} = envelope;
  validateManifest(manifest);
  ensure(exact(signature, ['algorithm', 'key_sha256', 'value']) && signature.algorithm === 'Ed25519' && HEX.test(signature.key_sha256), 'SIGNATURE_SCHEMA');
  ensure(exact(anchor, ['schema', 'issuer_id', 'key_sha256', 'spki_base64', 'manifest_sha256'])
    && anchor.schema === 'naft-evidence-trust-anchor/1' && anchor.issuer_id === manifest.issuer_id
    && anchor.key_sha256 === signature.key_sha256 && HEX.test(anchor.manifest_sha256), 'TRUST_ANCHOR_REQUIRED');
  ensure(hashValue(manifest) === anchor.manifest_sha256, 'MANIFEST_PIN_MISMATCH');
  const spki = base64(anchor.spki_base64);
  ensure(sha(spki) === anchor.key_sha256, 'KEY_PIN_MISMATCH');
  const key = createPublicKey({key: spki, type: 'spki', format: 'der'});
  const sig = base64(signature.value);
  ensure(key.asymmetricKeyType === 'ed25519' && sig.length === 64 && verifySignature(null, bytesOf(manifest), key, sig), 'SIGNATURE_MISMATCH');
  return manifest;
}

export function trustAnchor(envelope, trustedIssuer) {
  validateManifest(envelope.manifest);
  return {schema: 'naft-evidence-trust-anchor/1', ...trustedIssuer, manifest_sha256: hashValue(envelope.manifest)};
}
