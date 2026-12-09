/**
 * Phase IV — signed settlement evidence bundle and its independent verifier.
 *
 * The bundle carries one DvP settlement's record (MarketService.dvpEvidenceBody): trade, settlement history, asset and
 * synthetic registry reference, payment references, verification context and its hash, contract version, provider
 * receipts (notices), ledger entries, journal line references and reconciliation results. It is canonical JSON, hashed
 * with SHA-256 and signed with Ed25519 (node:crypto). The verifier needs only the bundle, the trusted public keys and,
 * optionally, the journal file; it uses no market code beyond canonical JSON and the journal hash rule.
 *
 * What a PASS shows: the bundle bytes were signed by a trusted key, nobody changed them, the ledger entries balance,
 * the legs match the recorded amounts, the context hash matches, and (with the journal) the referenced lines exist in
 * an unbroken chain. What it does not show: that any observation is true, that the methodology is valid, that anyone
 * holds a right on any registry, that a real payment happened, or that anything is certified.
 */
import {sign, verify, createPublicKey, createHash} from 'node:crypto';
import {canonical} from '../shared/canonical.mjs';
import {fail} from '../shared/errors.mjs';

export const BUNDLE_SCHEMA = 'nftm-settlement-evidence-bundle/1';
export const REPORT_SCHEMA = 'nftm-settlement-bundle-verification/1';
export const BUNDLE_BOUNDARY = 'A PASS shows byte integrity, a signature by a trusted key and internal consistency of the record. It does not show that observations are true, that a methodology is valid, that a right exists on any registry, that a real payment happened, or that anything is certified.';
const JOURNAL_GENESIS_BODY = {schema: 'nftm-command-journal/1', genesis: true};

const sha256 = data => createHash('sha256').update(data).digest('hex');
export const bodyHash = body => sha256(canonical(body));
export const keyIdOf = publicKeyB64u => 'ed25519-' + sha256(Buffer.from(publicKeyB64u, 'base64url')).slice(0, 24);
export const publicKeyOf = privateKey => createPublicKey(privateKey).export({format: 'jwk'}).x;

/** Sign a bundle body. The private key is a node:crypto KeyObject held by the caller only; it is never written anywhere. */
export function signSettlementBundle(body, {privateKey, signedAtMs}) {
  if (!body || body.schema !== 'nftm-settlement-evidence/1') fail('BUNDLE_BODY_INVALID', 400);
  if (!Number.isSafeInteger(signedAtMs)) fail('BUNDLE_TIME_INVALID', 400);
  const publicKey = publicKeyOf(privateKey), header = {schema: BUNDLE_SCHEMA, key_id: keyIdOf(publicKey), signed_at_ms: signedAtMs, body_hash: bodyHash(body)};
  return {...header, public_key: publicKey, signature: sign(null, Buffer.from(canonical(header)), privateKey).toString('base64url'), boundary: BUNDLE_BOUNDARY, body};
}

const check = (name, ok, detail = null) => ({check: name, status: ok === null ? 'SKIPPED' : ok ? 'PASS' : 'FAIL', detail});

/**
 * Verify a bundle. `trustedKeys` maps key_id -> base64url Ed25519 public key (the verifier's own list, never taken from the
 * bundle). `journal` is an optional array of journal records (parsed JSON lines). Returns a machine-readable report.
 */
export function verifySettlementBundle(bundle, {trustedKeys = {}, journal = null} = {}) {
  const checks = [];
  const b = bundle && typeof bundle === 'object' ? bundle : {};
  const body = b.body;
  const shapeOk = b.schema === BUNDLE_SCHEMA && typeof b.key_id === 'string' && typeof b.signature === 'string' && body && body.schema === 'nftm-settlement-evidence/1'
    && body.settlement && body.verification && Array.isArray(body.ledger_entries) && body.journal && Array.isArray(body.journal.refs);
  checks.push(check('SCHEMA', shapeOk));
  if (!shapeOk) return report(checks, b);
  const hash = bodyHash(body);
  checks.push(check('BODY_HASH', hash === b.body_hash, hash === b.body_hash ? null : {expected: b.body_hash, computed: hash}));
  const trusted = trustedKeys[b.key_id];
  checks.push(check('TRUSTED_KEY', typeof trusted === 'string' && keyIdOf(trusted) === b.key_id, trusted ? null : 'KEY_NOT_IN_TRUSTED_LIST'));
  let sigOk = false;
  if (typeof trusted === 'string') {
    try {
      const key = createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: trusted}, format: 'jwk'});
      sigOk = verify(null, Buffer.from(canonical({schema: b.schema, key_id: b.key_id, signed_at_ms: b.signed_at_ms, body_hash: b.body_hash})), key, Buffer.from(b.signature, 'base64url'));
    } catch { sigOk = false; }
  }
  checks.push(check('SIGNATURE', typeof trusted === 'string' ? sigOk : false));
  // Ledger: every entry balances per instrument.
  const unbalanced = body.ledger_entries.filter(e => {
    const sums = new Map();
    for (const p of e.postings) sums.set(p.instrument, (sums.get(p.instrument) || 0n) + BigInt(p.amount));
    return [...sums.values()].some(v => v !== 0n);
  }).map(e => e.id);
  checks.push(check('LEDGER_ENTRIES_BALANCED', unbalanced.length === 0, unbalanced.length ? {entries: unbalanced} : null));
  // Amounts and legs.
  const s = body.settlement, pays = BigInt(s.buyer_pays_minor), receives = BigInt(s.seller_receives_minor), fees = BigInt(s.fees_minor);
  checks.push(check('AMOUNTS', pays === receives + fees));
  const settlementEntries = body.ledger_entries.filter(e => e.kind === 'SETTLEMENT');
  if (s.status === 'SETTLED') {
    const payment = settlementEntries.filter(e => e.postings.some(p => p.instrument === s.currency));
    const paid = payment.flatMap(e => e.postings).filter(p => p.instrument === s.currency && BigInt(p.amount) < 0n).reduce((t, p) => t - BigInt(p.amount), 0n);
    const delivered = settlementEntries.flatMap(e => e.postings).filter(p => p.instrument.startsWith('ASSET:') && BigInt(p.amount) > 0n).reduce((t, p) => t + BigInt(p.amount), 0n);
    checks.push(check('SETTLEMENT_LEGS', payment.length === 1 && paid === pays && delivered === BigInt(s.quantity_atoms), {payment_entries: payment.length, paid: paid.toString(), delivered: delivered.toString()}));
  } else checks.push(check('SETTLEMENT_LEGS', settlementEntries.length === 0, {status: s.status, settlement_entries: settlementEntries.length}));
  // Verification context.
  const v = body.verification;
  checks.push(check('CONTEXT_HASH', v.context ? bodyHash(v.context) === v.context_hash : null));
  // Journal references (optional).
  if (Array.isArray(journal)) {
    const problems = [];
    let previous = sha256(canonical(JOURNAL_GENESIS_BODY));
    for (const [i, r] of journal.entries()) {
      const {line_hash, ...rest} = r;
      if (r.seq !== i + 1 || r.previous_hash !== previous || sha256(canonical(rest)) !== line_hash) { problems.push('CHAIN_BROKEN_AT:' + (i + 1)); break; }
      previous = line_hash;
    }
    for (const ref of body.journal.refs) {
      const r = journal[ref.seq - 1];
      if (!r || r.line_hash !== ref.line_hash) problems.push('REF_MISMATCH:' + ref.seq);
    }
    checks.push(check('JOURNAL_REFERENCES', problems.length === 0, problems.length ? problems : {refs: body.journal.refs.length, lines: journal.length}));
  } else checks.push(check('JOURNAL_REFERENCES', null, 'NO_JOURNAL_GIVEN'));
  return report(checks, b);
}

function report(checks, b) {
  const failed = checks.filter(c => c.status === 'FAIL').map(c => c.check);
  return {schema: REPORT_SCHEMA, verdict: failed.length ? 'FAIL' : 'PASS', failed, checks, dvp_id: b.body?.settlement?.dvp_id ?? null, key_id: b.key_id ?? null, body_hash: b.body_hash ?? null,
    boundary: BUNDLE_BOUNDARY};
}
