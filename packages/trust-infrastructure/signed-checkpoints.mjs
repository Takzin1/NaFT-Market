/**
 * Signed, sequenced checkpoints of the market journal (PROJECT VERITAS, Gate C).
 *
 * The market journal already records RECORD_CHECKPOINT lines (the state hash after a given command).
 * A checkpoint statement numbers them 1, 2, 3, ..., names the journal line it covers and links to the
 * previous statement by hash. A key of the MARKET_CHECKPOINT domain signs each statement.
 *
 * A verifier that keeps the last statement it accepted (or pins one) can detect:
 * - a statement changed after signing (body hash, signature);
 * - two different statements signed for one sequence number (a fork: the signer told two stories);
 * - a copy that ends before, or differs from, the statement it pinned (a rollback or a rewrite);
 * - a missing statement (a gap: what follows stays unchecked, it is not rejected or accepted);
 * - statements that arrive out of order are applied in sequence order, with a note;
 * - the same statement sent again (a duplicate: noted and ignored, it changes nothing).
 *
 * What a valid chain does not show: that the journal holds true statements, that the state it hashes
 * is correct, or that the signer did not keep a second, unseen chain. Only comparing heads with other
 * verifiers (or a public log) could show the last one; this sandbox has neither.
 */
import {sign, verify, createHash} from 'node:crypto';
import {canonical} from '../shared/canonical.mjs';
import {keyIdOf, publicKeyOf, publicKeyObject, hashOf} from './trust-domains.mjs';
import {acceptsSignature, publicKeyInHistory} from './key-history.mjs';

export const CHECKPOINT_SCHEMA = 'nftm-market-checkpoint/1';
export const CHECKPOINT_SIGNATURE_SCHEMA = 'nftm-checkpoint-signature/1';
export const CHECKPOINT_PURPOSE = 'market-checkpoint';
export const CHECKPOINT_GENESIS = hashOf({schema: CHECKPOINT_SCHEMA, genesis: true});
const BODY_FIELDS = ['schema', 'market_id', 'seq', 'journal_seq', 'journal_line_hash', 'state_hash', 'previous_checkpoint_hash', 'issued_at_ms'];

const bodyOf = cp => Object.fromEntries(BODY_FIELDS.map(k => [k, cp[k]]));
export const checkpointHash = cp => hashOf(bodyOf(cp));

/** Unsigned checkpoint statements for every accepted RECORD_CHECKPOINT line of a journal. */
export function checkpointsFromJournal(records, {marketId}) {
  const out = [];
  let previous = CHECKPOINT_GENESIS;
  for (const r of records) {
    if (r.rejected || r.command?.type !== 'RECORD_CHECKPOINT') continue;
    const body = {schema: CHECKPOINT_SCHEMA, market_id: marketId, seq: out.length + 1, journal_seq: r.seq, journal_line_hash: r.line_hash,
      state_hash: r.command.payload.state_hash, previous_checkpoint_hash: previous, issued_at_ms: r.at};
    out.push(body);
    previous = checkpointHash(body);
  }
  return out;
}

export function signCheckpoint(body, {privateKey, signedAtMs}) {
  const header = {schema: CHECKPOINT_SIGNATURE_SCHEMA, key_id: keyIdOf(publicKeyOf(privateKey)), purpose: CHECKPOINT_PURPOSE, signed_at_ms: signedAtMs, body_hash: checkpointHash(body)};
  return {...bodyOf(body), signature: {...header, signature: sign(null, Buffer.from(canonical(header)), privateKey).toString('base64url')}};
}

function checkSignature(cp, history, nowMs) {
  const s = cp.signature;
  if (!s || s.schema !== CHECKPOINT_SIGNATURE_SCHEMA || s.purpose !== CHECKPOINT_PURPOSE) return 'CHECKPOINT_SIGNATURE_MISSING';
  if (s.body_hash !== checkpointHash(cp)) return 'CHECKPOINT_BODY_CHANGED';
  const pub = publicKeyObject(publicKeyInHistory(history, s.key_id));
  if (!pub) return 'CHECKPOINT_KEY_NOT_IN_HISTORY';
  const {signature, ...header} = s;
  let ok = false;
  try { ok = verify(null, Buffer.from(canonical(header)), pub, Buffer.from(String(signature), 'base64url')); } catch { ok = false; }
  if (!ok) return 'CHECKPOINT_SIGNATURE_INVALID';
  const acc = acceptsSignature(history, s.key_id, {signedAtMs: s.signed_at_ms, nowMs, domain: 'MARKET_CHECKPOINT'});
  return acc.ok ? null : 'CHECKPOINT_' + acc.code;
}

const seqKey = cp => (cp && Number.isSafeInteger(cp.seq) ? cp.seq : Number.MAX_SAFE_INTEGER);
const orderBySeq = list => list.map((cp, i) => [cp, i]).sort((a, b) => seqKey(a[0]) - seqKey(b[0]) || a[1] - b[1]).map(x => x[0]);

/**
 * Verify a list of signed checkpoints (in the order received) against a key history.
 * `pinned`: {seq, checkpoint_hash} seen before, or null. Returns
 * {status: 'VALID' | 'INVALID' | 'INCOMPLETE', head, accepted, problems, notes}.
 */
export function verifyCheckpoints(list, {history, nowMs, marketId, pinned = null}) {
  const accepted = new Map(), problems = [], notes = [];
  let head = {seq: 0, checkpoint_hash: CHECKPOINT_GENESIS, journal_seq: 0}, gap = false;
  // Statements are applied in sequence order, whatever the arrival order (a stable sort keeps duplicates in place).
  const ordered = orderBySeq(list);
  if (ordered.some((cp, i) => cp !== list[i])) notes.push({code: 'CHECKPOINTS_REORDERED_BY_SEQUENCE', seq: null});
  for (const cp of ordered) {
    const seq = cp?.seq;
    if (!cp || cp.schema !== CHECKPOINT_SCHEMA || !Number.isSafeInteger(seq) || seq < 1) { problems.push({code: 'CHECKPOINT_SCHEMA', seq: seq ?? null}); continue; }
    if (cp.market_id !== marketId) { problems.push({code: 'CHECKPOINT_FOR_OTHER_MARKET', seq}); continue; }
    const sigProblem = checkSignature(cp, history, nowMs);
    if (sigProblem) { problems.push({code: sigProblem, seq}); continue; }
    const h = checkpointHash(cp);
    if (accepted.has(seq)) {
      if (accepted.get(seq) === h) notes.push({code: 'DUPLICATE_CHECKPOINT_IGNORED', seq});
      else problems.push({code: 'CHECKPOINT_FORK', seq});
      continue;
    }
    if (gap || seq !== head.seq + 1) { if (!gap) notes.push({code: 'CHECKPOINT_SEQUENCE_GAP', seq: head.seq + 1}); gap = true; continue; }
    if (cp.previous_checkpoint_hash !== head.checkpoint_hash) { problems.push({code: 'CHECKPOINT_PREVIOUS_HASH_MISMATCH', seq}); gap = true; continue; }
    if (!(cp.journal_seq > head.journal_seq)) { problems.push({code: 'CHECKPOINT_JOURNAL_NOT_ADVANCING', seq}); gap = true; continue; }
    accepted.set(seq, h);
    head = {seq, checkpoint_hash: h, journal_seq: cp.journal_seq};
  }
  if (pinned && pinned.seq > 0) {
    if (!accepted.has(pinned.seq)) problems.push({code: head.seq < pinned.seq && !gap ? 'CHECKPOINT_ROLLBACK_BELOW_PINNED' : 'CHECKPOINT_PINNED_NOT_CONFIRMED', seq: pinned.seq});
    else if (accepted.get(pinned.seq) !== pinned.checkpoint_hash) problems.push({code: 'CHECKPOINT_DIFFERS_FROM_PINNED', seq: pinned.seq});
  }
  const status = problems.length ? 'INVALID' : gap ? 'INCOMPLETE' : 'VALID';
  return {status, head, accepted: accepted.size, problems, notes};
}

/**
 * Admission rule for any sequenced, signed stream (checkpoints, statements): the cursor keeps the last
 * accepted sequence and the hash seen for each sequence. Returns {decision, cursor}.
 * decision: ACCEPT | DUPLICATE (same content again, no effect) | CONFLICT (other content, same sequence)
 * | STALE (older than the last accepted, not seen before) | GAP (a sequence is missing in between).
 */
export function admitSequenced(cursor, {seq, hash}) {
  const c = cursor ?? {last_seq: 0, seen: {}};
  const seen = c.seen[seq];
  if (seen !== undefined) return {decision: seen === hash ? 'DUPLICATE' : 'CONFLICT', cursor: c};
  if (seq <= c.last_seq) return {decision: 'STALE', cursor: c};
  if (seq !== c.last_seq + 1) return {decision: 'GAP', cursor: c};
  return {decision: 'ACCEPT', cursor: {last_seq: seq, seen: {...c.seen, [seq]: hash}}};
}
export const sha256Hex = data => createHash('sha256').update(data).digest('hex');
