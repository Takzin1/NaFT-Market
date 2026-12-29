#!/usr/bin/env node
/**
 * Offline verifier for key histories and signed checkpoints (PROJECT VERITAS, Gate C).
 *
 *   node tools/trust-verifier/verify-trust.mjs --bundle <bundle.json> --anchors <anchors.json> [--pins <pins.json>] [--now <ms>] [--out <report.json>]
 *
 * bundle.json: {"artifact_channel": "...", "market_id": "...", "key_history": [entries], "certificates": [certificates], "checkpoints": [signed checkpoints]}
 * anchors.json: the verifier's own anchors [{schema, domain, anchor_key_id, public_key, obtained_via: {channel}}], pinned through a channel it names.
 * pins.json (optional): {"history_head": {"seq", "entry_hash"}, "checkpoint": {"seq", "checkpoint_hash"}} seen before.
 *
 * Self-contained: only Node built-ins, no code shared with the market. It re-implements canonical JSON,
 * SHA-256, Ed25519 checks, the history chain and the checkpoint chain from the rules in
 * docs/veritas/CRYPTOGRAPHIC_TRUST_MODEL.md, so a disagreement with the market library shows up in tests.
 *
 * Exit code: 0 when no check is FAIL and an anchor is independent, 1 otherwise, 2 for a usage or input error. There is no overall PASS:
 * each check reports its own status, and none of them is a decision to buy, a certification or a legal right.
 */
import {createHash, createPublicKey, verify as edVerify} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

export const VERIFIER_VERSION = 'nftm-trust-verifier/1.0.0';
export const BOUNDARY = 'Checks signatures, hash chains and sequence numbers against anchors the verifier pinned. It does not show that any statement is true, '
  + 'that the market state is correct, that a key holder acted honestly, or that a signing time is real: without a trusted external timestamp a signing time is the one the signer claims.';
const DEPENDENT = ['BUNDLED_WITH_ARTIFACT', 'SAME_RESPONSE', 'UNDECLARED'];

export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
const sha = s => createHash('sha256').update(s).digest('hex');
const h = v => sha(canonical(v));
const keyId = pub => 'ed25519-' + sha(Buffer.from(pub, 'base64url')).slice(0, 24);
function edOk(pub, msg, sig) {
  try { return /^[A-Za-z0-9_-]{43}$/.test(pub) && typeof sig === 'string' && edVerify(null, Buffer.from(msg), createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: pub}, format: 'jwk'}), Buffer.from(sig, 'base64url')); }
  catch { return false; }
}
const HISTORY_GENESIS = h({schema: 'nftm-key-history/1', genesis: true});
const CHECKPOINT_GENESIS = h({schema: 'nftm-market-checkpoint/1', genesis: true});
const CP_FIELDS = ['schema', 'market_id', 'seq', 'journal_seq', 'journal_line_hash', 'state_hash', 'previous_checkpoint_hash', 'issued_at_ms'];
const cpHash = cp => h(Object.fromEntries(CP_FIELDS.map(k => [k, cp[k]])));

export function checkAnchorIndependence(anchors, artifactChannel) {
  return anchors.map(a => {
    const channel = a?.obtained_via?.channel ?? 'UNDECLARED';
    const valid = a && a.anchor_key_id === keyId(String(a.public_key));
    const independent = valid && !DEPENDENT.includes(channel) && typeof artifactChannel === 'string' && artifactChannel !== '' && channel !== artifactChannel;
    return {domain: a?.domain ?? null, anchor_key_id: a?.anchor_key_id ?? null, channel, valid, independent};
  });
}

export function checkHistory(entries, pinned = null) {
  const problems = [], keys = new Map();
  let head = HISTORY_GENESIS;
  entries.forEach((e, i) => {
    const {entry_hash, ...body} = e || {};
    if (!e || e.seq !== i + 1) { problems.push('HISTORY_SEQUENCE_BROKEN@' + (i + 1)); return; }
    if (e.previous_hash !== head) problems.push('HISTORY_PREVIOUS_HASH_MISMATCH@' + e.seq);
    if (h(body) !== entry_hash) problems.push('HISTORY_ENTRY_HASH_MISMATCH@' + e.seq);
    head = entry_hash;
    const k = keys.get(e.key_id);
    if (e.event === 'KEY_REGISTERED') { if (k) problems.push('HISTORY_KEY_REGISTERED_TWICE@' + e.seq); else keys.set(e.key_id, 'ACTIVE'); }
    else if (!k) problems.push('HISTORY_EVENT_FOR_UNREGISTERED_KEY@' + e.seq);
    else if (k === 'REVOKED') problems.push('HISTORY_EVENT_AFTER_REVOCATION@' + e.seq);
    else keys.set(e.key_id, e.event === 'KEY_RETIRED' ? 'RETIRED' : 'REVOKED');
  });
  let extendsPinned = null;
  if (pinned) {
    extendsPinned = pinned.seq === 0 ? pinned.entry_hash === HISTORY_GENESIS : entries[pinned.seq - 1]?.entry_hash === pinned.entry_hash;
    if (!extendsPinned) problems.push(entries.length < pinned.seq ? 'HISTORY_SHORTER_THAN_PINNED' : 'HISTORY_DIFFERS_FROM_PINNED');
  }
  return {status: problems.length ? 'FAIL' : 'PASS', head: {seq: entries.length, entry_hash: head}, extends_pinned: extendsPinned, problems};
}

/** Why a key in the history would refuse a signature claimed at signedAt (null: accepted). Used by the v3 credit verifier. */
export function accepts(entries, id, signedAt, now, domain) {
  const mine = entries.filter(e => e.key_id === id && e.at_ms <= now), reg = mine.find(e => e.event === 'KEY_REGISTERED');
  if (!reg) return 'KEY_NOT_IN_HISTORY';
  if (reg.domain !== domain) return 'KEY_DOMAIN_MISMATCH';
  if (mine.some(e => e.event === 'KEY_REVOKED')) return 'KEY_REVOKED';
  if (signedAt < reg.valid_from_ms) return 'SIGNED_BEFORE_KEY_VALID';
  if (reg.valid_until_ms !== null && signedAt > reg.valid_until_ms) return 'SIGNED_AFTER_KEY_EXPIRED';
  const ret = mine.find(e => e.event === 'KEY_RETIRED');
  if (ret && signedAt >= ret.at_ms) return 'SIGNED_AFTER_KEY_RETIRED';
  return null;
}

export function checkCheckpoints(list, {history, now, marketId, pinned = null}) {
  const accepted = new Map(), problems = [], notes = [];
  let head = {seq: 0, checkpoint_hash: CHECKPOINT_GENESIS, journal_seq: 0}, gap = false;
  const k = cp => (cp && Number.isSafeInteger(cp.seq) ? cp.seq : Number.MAX_SAFE_INTEGER);
  const ordered = list.map((cp, i) => [cp, i]).sort((a, b) => k(a[0]) - k(b[0]) || a[1] - b[1]).map(x => x[0]);
  if (ordered.some((cp, i) => cp !== list[i])) notes.push('CHECKPOINTS_REORDERED_BY_SEQUENCE');
  for (const cp of ordered) {
    const seq = cp?.seq;
    if (!cp || cp.schema !== 'nftm-market-checkpoint/1' || !Number.isSafeInteger(seq) || seq < 1) { problems.push('CHECKPOINT_SCHEMA'); continue; }
    if (cp.market_id !== marketId) { problems.push('CHECKPOINT_FOR_OTHER_MARKET@' + seq); continue; }
    const s = cp.signature, hash = cpHash(cp);
    if (!s || s.schema !== 'nftm-checkpoint-signature/1' || s.purpose !== 'market-checkpoint') { problems.push('CHECKPOINT_SIGNATURE_MISSING@' + seq); continue; }
    if (s.body_hash !== hash) { problems.push('CHECKPOINT_BODY_CHANGED@' + seq); continue; }
    const pub = history.find(e => e.key_id === s.key_id && e.event === 'KEY_REGISTERED')?.public_key;
    if (!pub) { problems.push('CHECKPOINT_KEY_NOT_IN_HISTORY@' + seq); continue; }
    const {signature, ...header} = s;
    if (!edOk(pub, canonical(header), signature)) { problems.push('CHECKPOINT_SIGNATURE_INVALID@' + seq); continue; }
    const refused = accepts(history, s.key_id, s.signed_at_ms, now, 'MARKET_CHECKPOINT');
    if (refused) { problems.push('CHECKPOINT_' + refused + '@' + seq); continue; }
    if (accepted.has(seq)) { if (accepted.get(seq) === hash) notes.push('DUPLICATE_CHECKPOINT_IGNORED@' + seq); else problems.push('CHECKPOINT_FORK@' + seq); continue; }
    if (gap || seq !== head.seq + 1) { if (!gap) notes.push('CHECKPOINT_SEQUENCE_GAP@' + (head.seq + 1)); gap = true; continue; }
    if (cp.previous_checkpoint_hash !== head.checkpoint_hash) { problems.push('CHECKPOINT_PREVIOUS_HASH_MISMATCH@' + seq); gap = true; continue; }
    if (!(cp.journal_seq > head.journal_seq)) { problems.push('CHECKPOINT_JOURNAL_NOT_ADVANCING@' + seq); gap = true; continue; }
    accepted.set(seq, hash); head = {seq, checkpoint_hash: hash, journal_seq: cp.journal_seq};
  }
  if (pinned && pinned.seq > 0) {
    if (!accepted.has(pinned.seq)) problems.push(head.seq < pinned.seq && !gap ? 'CHECKPOINT_ROLLBACK_BELOW_PINNED' : 'CHECKPOINT_PINNED_NOT_CONFIRMED');
    else if (accepted.get(pinned.seq) !== pinned.checkpoint_hash) problems.push('CHECKPOINT_DIFFERS_FROM_PINNED');
  }
  return {status: problems.length ? 'FAIL' : gap ? 'INCOMPLETE' : 'PASS', head, accepted: accepted.size, problems, notes};
}

/** Certificates in the bundle against the verifier's anchors, and against the history entries that cite them. */
export function checkCertificates(certs, anchors, history) {
  return certs.map(c => {
    const {signature, ...body} = c || {}, anchor = anchors.find(a => a.anchor_key_id === c?.issuer_key_id);
    const problems = [];
    if (!anchor) problems.push('ISSUER_NOT_A_PINNED_ANCHOR');
    else {
      if (anchor.domain !== c.domain) problems.push('ANCHOR_OF_OTHER_DOMAIN');
      if (!edOk(anchor.public_key, canonical(body), signature)) problems.push('CERTIFICATE_SIGNATURE_INVALID');
    }
    if (c?.subject_key_id !== keyId(String(c?.subject_public_key))) problems.push('SUBJECT_KEY_ID_MISMATCH');
    const entry = history.find(e => e.event === 'KEY_REGISTERED' && e.key_id === c?.subject_key_id);
    if (!entry) problems.push('NOT_IN_HISTORY');
    else if (entry.authorization?.certificate_hash !== h(body) || entry.public_key !== c.subject_public_key) problems.push('HISTORY_CITES_OTHER_CERTIFICATE');
    return {subject_key_id: c?.subject_key_id ?? null, authorization_id: c?.authorization_id ?? null, status: problems.length ? 'FAIL' : 'PASS', problems};
  });
}

export function verifyTrustBundle(bundle, anchors, {pins = {}, now}) {
  const history = Array.isArray(bundle.key_history) ? bundle.key_history : [];
  const independence = checkAnchorIndependence(anchors, bundle.artifact_channel);
  const certified = history.filter(e => e.event === 'KEY_REGISTERED' && e.authorization?.kind === 'ANCHOR_CERTIFIED').map(e => e.key_id);
  const certs = checkCertificates(Array.isArray(bundle.certificates) ? bundle.certificates : [], anchors, history);
  const uncited = certified.filter(id => !certs.some(c => c.subject_key_id === id && c.status === 'PASS'));
  const report = {schema: 'nftm-trust-verification/1', verifier: VERIFIER_VERSION,
    anchors: {status: independence.length && independence.every(a => a.valid) ? (independence.some(a => a.independent) ? 'PASS' : 'NOT_INDEPENDENT') : 'FAIL', detail: independence},
    key_history: checkHistory(history, pins.history_head ?? null),
    certificates: {status: certs.some(c => c.status === 'FAIL') ? 'FAIL' : uncited.length ? 'UNKNOWN' : 'PASS', detail: certs, certified_keys_without_checked_certificate: uncited},
    checkpoints: checkCheckpoints(Array.isArray(bundle.checkpoints) ? bundle.checkpoints : [], {history, now, marketId: bundle.market_id, pinned: pins.checkpoint ?? null}),
    time: {signed_time: 'CLAIMED_BY_SIGNER', status: 'UNVERIFIED', reason: 'no trusted external timestamp is available to this verifier'},
    boundary: BOUNDARY};
  return report;
}

function main(argv) {
  const arg = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const read = p => JSON.parse(readFileSync(p, 'utf8'));
  if (!arg('--bundle') || !arg('--anchors')) { process.stderr.write('usage: verify-trust.mjs --bundle <file> --anchors <file> [--pins <file>] [--now <ms>] [--out <file>]\n'); return 2; }
  let bundle, anchors, pins = {};
  try { bundle = read(arg('--bundle')); anchors = read(arg('--anchors')); if (arg('--pins')) pins = read(arg('--pins')); }
  catch (e) { process.stderr.write('input error: ' + e.message + '\n'); return 2; }
  if (!Array.isArray(anchors)) { process.stderr.write('input error: anchors must be a list\n'); return 2; }
  const now = arg('--now') !== undefined ? Number(arg('--now')) : Date.now();
  const report = verifyTrustBundle(bundle, anchors, {pins, now});
  const text = JSON.stringify(report, null, 2) + '\n';
  if (arg('--out')) writeFileSync(arg('--out'), text); else process.stdout.write(text);
  // No success exit without an anchor pinned through a channel other than the artifact's.
  return ['anchors', 'key_history', 'certificates', 'checkpoints'].some(k => report[k].status === 'FAIL') || report.anchors.status !== 'PASS' ? 1 : 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
