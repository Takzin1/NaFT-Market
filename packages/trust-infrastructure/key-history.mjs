/**
 * Trusted-key history (PROJECT VERITAS, Gate C): a hash-chained list of key events.
 *
 * Every registration, rotation, retirement and revocation becomes one entry linked to the previous
 * one by SHA-256. A verifier that pinned a head (seq and entry hash) earlier can tell whether a later
 * copy extends it, or whether an entry it saw was rewritten, removed or forked away.
 *
 * Acceptance of a signature by a key in the history follows the evidence transport rules:
 * - a revoked key verifies nothing, whatever the claimed signing time (the time of a compromise is not known);
 * - a retired key verifies only what it claims to have signed before its retirement;
 * - a signature outside the key's validity window is refused.
 * The signing time is the one the signer claims. Without a trusted external timestamp it is not
 * verified (time-assurance.mjs), so the retirement rule rests on a claimed time and the result says so.
 */
import {hashOf} from './trust-domains.mjs';

export const HISTORY_SCHEMA = 'nftm-key-history/1';
export const HISTORY_GENESIS = hashOf({schema: HISTORY_SCHEMA, genesis: true});
export const HISTORY_EVENTS = Object.freeze(['KEY_REGISTERED', 'KEY_RETIRED', 'KEY_REVOKED']);
const ENTRY_FIELDS = ['seq', 'previous_hash', 'event', 'key_id', 'public_key', 'domain', 'purpose', 'at_ms', 'valid_from_ms', 'valid_until_ms', 'authorization', 'replaces_key_id', 'reason', 'source'];

/** Chain a list of events (in order) into history entries. */
export function buildHistory(events) {
  let head = HISTORY_GENESIS;
  return events.map((e, i) => {
    const body = {seq: i + 1, previous_hash: head};
    for (const k of ENTRY_FIELDS.slice(2)) body[k] = e[k] ?? null;
    const entry = {...body, entry_hash: hashOf(body)};
    head = entry.entry_hash;
    return entry;
  });
}
export const historyHead = entries => entries.length ? {seq: entries.at(-1).seq, entry_hash: entries.at(-1).entry_hash} : {seq: 0, entry_hash: HISTORY_GENESIS};

/**
 * Verify the chain and the order of events. `pinned` is a head the verifier saw before, or null.
 * Returns {status: 'VALID' | 'BROKEN', head, extends_pinned: true | false | null, problems}.
 */
export function verifyHistory(entries, {pinned = null} = {}) {
  const problems = [], keys = new Map();
  let head = HISTORY_GENESIS, broken = false;
  if (!Array.isArray(entries)) return {status: 'BROKEN', head: null, extends_pinned: pinned ? false : null, problems: [{code: 'HISTORY_NOT_A_LIST', seq: null}]};
  entries.forEach((e, i) => {
    const seq = i + 1, {entry_hash, ...body} = e || {};
    if (!e || e.seq !== seq) { problems.push({code: 'HISTORY_SEQUENCE_BROKEN', seq}); broken = true; return; }
    if (e.previous_hash !== head) { problems.push({code: 'HISTORY_PREVIOUS_HASH_MISMATCH', seq}); broken = true; }
    if (hashOf(body) !== entry_hash) { problems.push({code: 'HISTORY_ENTRY_HASH_MISMATCH', seq}); broken = true; }
    head = entry_hash;
    const k = keys.get(e.key_id);
    if (!HISTORY_EVENTS.includes(e.event)) problems.push({code: 'HISTORY_EVENT_UNKNOWN', seq});
    else if (e.event === 'KEY_REGISTERED') {
      if (k) problems.push({code: 'HISTORY_KEY_REGISTERED_TWICE', seq});
      else keys.set(e.key_id, {status: 'ACTIVE', domain: e.domain});
      if (e.replaces_key_id !== null && !(keys.get(e.replaces_key_id)?.domain === e.domain)) problems.push({code: 'HISTORY_ROTATION_ACROSS_DOMAINS_OR_UNKNOWN', seq});
    } else if (!k) problems.push({code: 'HISTORY_EVENT_FOR_UNREGISTERED_KEY', seq});
    else if (k.status === 'REVOKED') problems.push({code: 'HISTORY_EVENT_AFTER_REVOCATION', seq});
    else if (e.event === 'KEY_RETIRED' && k.status === 'RETIRED') problems.push({code: 'HISTORY_KEY_RETIRED_TWICE', seq});
    else k.status = e.event === 'KEY_RETIRED' ? 'RETIRED' : 'REVOKED';
  });
  let extends_pinned = null;
  if (pinned) {
    const at = entries[pinned.seq - 1];
    extends_pinned = pinned.seq === 0 ? pinned.entry_hash === HISTORY_GENESIS : !!at && at.entry_hash === pinned.entry_hash;
    if (!extends_pinned) problems.push({code: entries.length < pinned.seq ? 'HISTORY_SHORTER_THAN_PINNED' : 'HISTORY_DIFFERS_FROM_PINNED', seq: pinned.seq});
  }
  const status = broken || problems.length ? 'BROKEN' : 'VALID';
  return {status, head: {seq: entries.length, entry_hash: head}, extends_pinned, problems};
}

/**
 * Whether the history lets `keyId` verify a signature claimed to be made at `signedAtMs`, judged at `nowMs`
 * (only entries recorded at or before `nowMs` count). Returns {ok, code, time_basis}.
 */
export function acceptsSignature(entries, keyId, {signedAtMs, nowMs, domain}) {
  const mine = entries.filter(e => e.key_id === keyId && e.at_ms <= nowMs);
  const reg = mine.find(e => e.event === 'KEY_REGISTERED');
  const out = (ok, code) => ({ok, code, time_basis: 'CLAIMED_SIGNING_TIME'});
  if (!reg) return out(false, 'KEY_NOT_IN_HISTORY');
  if (domain !== undefined && reg.domain !== domain) return out(false, 'KEY_DOMAIN_MISMATCH');
  if (mine.some(e => e.event === 'KEY_REVOKED')) return out(false, 'KEY_REVOKED');
  if (signedAtMs < reg.valid_from_ms) return out(false, 'SIGNED_BEFORE_KEY_VALID');
  if (reg.valid_until_ms !== null && signedAtMs > reg.valid_until_ms) return out(false, 'SIGNED_AFTER_KEY_EXPIRED');
  const retired = mine.find(e => e.event === 'KEY_RETIRED');
  if (retired && signedAtMs >= retired.at_ms) return out(false, 'SIGNED_AFTER_KEY_RETIRED');
  return out(true, retired ? 'ACCEPTED_RETIRED_KEY_ON_CLAIMED_TIME' : 'ACCEPTED');
}
/** The public key a registration entry recorded for `keyId`, or null. */
export const publicKeyInHistory = (entries, keyId) => entries.find(e => e.key_id === keyId && e.event === 'KEY_REGISTERED')?.public_key ?? null;
