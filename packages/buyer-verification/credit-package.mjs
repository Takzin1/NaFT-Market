/**
 * Credit verification package, version 2 (research): everything a buyer needs to re-check one credit record
 * without access to the market, in one canonical JSON document.
 *
 * Sections (each hashed with SHA-256 over canonical JSON and listed in the manifest):
 *   credit          the record: state, methodology reference, registry entry, verification, holder, review flags
 *   methodology     the frozen methodology pack (formulas, parameters, conditions), its hash and the versions the
 *                   market's registry knew when the package was made
 *   activity        declared inputs and the monitoring period
 *   evidence        the current version of every synthetic document, the Merkle leaves, the root, an inclusion
 *                   proof per document and the version history of each document (hashes and times)
 *   quantification  the full quantification result recomputed from the sections above, and what the record holds
 *   uncertainty     the range, the relative half-width and how it was applied
 *   lineage         the record's backward closure in the evidence DAG (nodes with value hashes, typed edges)
 *   history         the hash-chained rights history
 *   reconciliation  the registry reconciliation state, the runs of that registry and the record's findings
 *   trades          trades of the linked market asset (sandbox units, mock settlement)
 *
 * The manifest is signed with Ed25519 (node:crypto). The private key is held by the caller only (the API server
 * makes a new one when it starts); nothing here writes a key. The verifier needs the package and its own list of
 * trusted public keys; it never trusts the key inside the package on its own (tools/credit-verifier).
 */
import {sign, createPublicKey, createHash} from 'node:crypto';
import {canonical} from '../shared/canonical.mjs';
import {fail} from '../shared/errors.mjs';

export const CREDIT_PACKAGE_SCHEMA = 'nftm-credit-verification-package/2';
export const CREDIT_PACKAGE_SIGNATURE_SCHEMA = 'nftm-credit-package-signature/2';
export const CREDIT_PACKAGE_SECTIONS = Object.freeze(['credit', 'methodology', 'activity', 'evidence', 'quantification', 'uncertainty', 'lineage', 'history', 'reconciliation', 'trades']);
export const CREDIT_PACKAGE_BOUNDARY = 'A PASS shows that the package bytes were signed by a key you trust, that the evidence documents hash to the recorded root, '
  + 'that an independent recomputation of the declared methodology on the declared inputs gives the recorded result, and that the record history, lineage and '
  + 'registry reconciliation are internally consistent. It does not show that any observation is true, that the methodology is scientifically valid, that '
  + 'anyone holds a right on a registry, or that the credit is certified. The documents and assets are synthetic.';

const sha256 = text => createHash('sha256').update(text).digest('hex');
export const sectionHash = value => sha256(canonical(value));
export const keyIdOf = publicKeyB64u => 'ed25519-' + sha256(Buffer.from(publicKeyB64u, 'base64url')).slice(0, 24);
export const publicKeyOf = privateKey => createPublicKey(privateKey).export({format: 'jwk'}).x;

/** Assembles sections into an unsigned package with its manifest. */
export function assembleCreditPackage(sections, {creditId, createdAtMs, asOfJournalSeq = null, generator = 'naft-market'}) {
  for (const name of CREDIT_PACKAGE_SECTIONS) if (!Object.hasOwn(sections, name)) fail('CREDIT_PACKAGE_SECTION_MISSING:' + name, 500);
  if (!Number.isSafeInteger(createdAtMs)) fail('CREDIT_PACKAGE_TIME_INVALID', 500);
  const list = CREDIT_PACKAGE_SECTIONS.map(name => ({name, sha256: sectionHash(sections[name]), bytes: Buffer.byteLength(canonical(sections[name]))}));
  const manifest = {schema: CREDIT_PACKAGE_SCHEMA, credit_id: creditId, created_at: new Date(createdAtMs).toISOString(), as_of_journal_seq: asOfJournalSeq, generator, sections: list};
  manifest.package_id = 'CVP-' + sectionHash(manifest).slice(0, 20).toUpperCase();
  return {schema: CREDIT_PACKAGE_SCHEMA, manifest, sections, boundary: CREDIT_PACKAGE_BOUNDARY};
}

/** Signs the manifest hash. Returns the package with a signature block. */
export function signCreditPackage(pkg, {privateKey, signedAtMs}) {
  if (!pkg || pkg.schema !== CREDIT_PACKAGE_SCHEMA || !pkg.manifest) fail('CREDIT_PACKAGE_INVALID', 500);
  if (!Number.isSafeInteger(signedAtMs)) fail('CREDIT_PACKAGE_TIME_INVALID', 500);
  const publicKey = publicKeyOf(privateKey);
  const header = {schema: CREDIT_PACKAGE_SIGNATURE_SCHEMA, package_id: pkg.manifest.package_id, manifest_hash: sectionHash(pkg.manifest), key_id: keyIdOf(publicKey), signed_at_ms: signedAtMs};
  return {...pkg, signature: {...header, alg: 'Ed25519', public_key: publicKey, signature: sign(null, Buffer.from(canonical(header)), privateKey).toString('base64url')}};
}
