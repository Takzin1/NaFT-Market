/**
 * Registry reconciliation, version 2 (PROJECT VERITAS Gate B-2). Pure functions; the command that uses them is
 * RECONCILE_CREDIT_REGISTRY_V2 in packages/market-core/rights-service.mjs.
 *
 * Version 1 (RECONCILE_CREDIT_REGISTRY) is kept unchanged for the journals written with it. Version 2 adds:
 *
 * - statement quality: the registry's sequence number, when the statement was fetched, whether it is complete,
 *   and its age. A statement that is out of sequence or stale is recorded only. A partial statement may raise
 *   findings and holds for the entries it contains, but it never clears a finding or a hold and never concludes
 *   that an entry is missing.
 * - finding fingerprints: one fingerprint per (registry, credit, difference, registry reference). A difference
 *   seen again is CONTINUING, not a new finding; one that disappears in a complete, fresh statement is RESOLVED;
 *   one that comes back is RECURRED with a new episode. Nothing is deleted: episodes and runs accumulate.
 */
import {hashObject} from '../shared/canonical.mjs';
import {parseRational, cmp} from '../shared/rational.mjs';

export const RECONCILIATION_V2_SCHEMA = 'nftm-reconciliation/2';
export const FINGERPRINT_SCHEMA = 'nftm-finding-fingerprint/1';
export const EFFECTS = Object.freeze({FULL: 'FULL', NO_CLEARING: 'NO_CLEARING', RECORDED_ONLY: 'RECORDED_ONLY'});
export const TRANSITIONS = Object.freeze(['FIRST_DETECTED', 'CONTINUING', 'RESOLVED', 'RECURRED']);
export const DEFAULT_MAX_STATEMENT_AGE_MS = 24 * 3600 * 1000;
const decimalCmp = (a, b) => cmp(parseRational(a), parseRational(b));

/**
 * @param st        {statement_seq, as_of_ms, fetched_at_ms, complete, total_entries, entries}
 * @param previous  the last statement of this registry that was not RECORDED_ONLY: {statement_seq, as_of_ms, statement_hash}, or null
 */
export function assessStatement(st, previous, {nowMs, maxAgeMs = DEFAULT_MAX_STATEMENT_AGE_MS}) {
  const statementHash = hashObject(st), reasons = [];
  const duplicate = Boolean(previous && st.statement_seq === previous.statement_seq && statementHash === previous.statement_hash);
  const conflict = Boolean(previous && st.statement_seq === previous.statement_seq && statementHash !== previous.statement_hash);
  const inSequence = !previous || st.statement_seq > previous.statement_seq;
  if (!inSequence) reasons.push(conflict ? 'SEQUENCE_REUSED_WITH_DIFFERENT_CONTENT' : duplicate ? 'ALREADY_RECONCILED' : 'OLDER_THAN_LAST_STATEMENT');
  const gap = Boolean(previous && inSequence && st.statement_seq > previous.statement_seq + 1);
  const ageMs = nowMs - st.as_of_ms;
  const timesOrdered = st.as_of_ms <= st.fetched_at_ms && st.fetched_at_ms <= nowMs;
  if (!timesOrdered) reasons.push('FETCH_TIME_INCONSISTENT');
  if (ageMs > maxAgeMs) reasons.push('OLDER_THAN_MAX_AGE');
  if (previous && st.as_of_ms < previous.as_of_ms) reasons.push('AS_OF_BEFORE_LAST_STATEMENT');
  const fresh = timesOrdered && ageMs <= maxAgeMs && (!previous || st.as_of_ms >= previous.as_of_ms);
  const complete = st.complete === true && st.total_entries === st.entries.length;
  if (!complete) reasons.push(st.complete === true ? 'ENTRY_COUNT_DIFFERS_FROM_TOTAL' : 'STATEMENT_MARKED_PARTIAL');
  const effect = !inSequence || !fresh ? EFFECTS.RECORDED_ONLY : !complete ? EFFECTS.NO_CLEARING : EFFECTS.FULL;
  return {statement_hash: statementHash, in_sequence: inSequence, sequence_gap: gap, duplicate, conflict, fresh, complete, age_ms: ageMs, max_age_ms: maxAgeMs, effect, reasons};
}

/** One fingerprint per kind of difference on one entry; the detail of each sighting is kept on the record. */
export function fingerprintOf({registry_id, credit_id, code, subject}) {
  return hashObject({schema: FINGERPRINT_SCHEMA, registry_id, credit_id: credit_id ?? null, code, subject: subject ?? null});
}

/**
 * Differences between a statement and the internal records of one registry (the rules of version 1).
 * With a partial statement a credit without an entry is not covered, so MISSING_IN_REGISTRY is not concluded.
 */
export function compareStatement(credits, st, {registry_id, complete}) {
  const byRef = new Map(), dupes = new Set();
  for (const e of st.entries) { if (byRef.has(e.registry_reference)) dupes.add(e.registry_reference); byRef.set(e.registry_reference, e); }
  const seenRefs = new Set(), results = [], covered = [];
  const mine = credits.filter(c => (c.registry && c.registry.registry_id === registry_id) || (c.pending_registry_request && c.pending_registry_request.registry_id === registry_id))
    .sort((a, b) => a.credit_id < b.credit_id ? -1 : 1);
  for (const c of mine) {
    const ref = c.registry ? c.registry.registry_reference : null, e = ref ? byRef.get(ref) : [...byRef.values()].find(x => x.credit_id === c.credit_id);
    if (e) seenRefs.add(e.registry_reference);
    if (c.state === 'INVALIDATED') continue;
    if (!e && !complete) continue; // not covered by a partial statement
    covered.push(c.credit_id);
    const pend = c.pending_registry_request, diffs = [], subject = e ? e.registry_reference : ref;
    const diff = (code, detail, disputing = true) => diffs.push({code, detail, disputing, subject});
    if (!c.registry) {
      if (e) {
        if (e.status !== 'ISSUED') diff('STATUS_MISMATCH', {internal: c.state, registry: e.status});
        if (e.holder_tenant !== c.holder_tenant) diff('HOLDER_MISMATCH', {internal: c.holder_tenant, registry: e.holder_tenant});
        if (decimalCmp(e.quantity, pend.requested_quantity) !== 0) diff('QUANTITY_MISMATCH', {requested: pend.requested_quantity, registry: e.quantity});
        if (!diffs.length) diff('AWAITING_EVENT', e.registry_reference, false);
      }
    } else if (!e) diff('MISSING_IN_REGISTRY', ref);
    else {
      const base = c.state === 'DISPUTED' ? c.disputed_from : c.state;
      if (dupes.has(e.registry_reference)) diff('DUPLICATE_REFERENCE', e.registry_reference);
      if (e.status !== (base === 'RETIRED' ? 'RETIRED' : 'ISSUED')) {
        if (pend && pend.kind === 'RETIREMENT' && e.status === 'RETIRED') diff('AWAITING_EVENT', {pending: 'RETIREMENT'}, false);
        else diff('STATUS_MISMATCH', {internal: c.state, registry: e.status});
      }
      if (e.holder_tenant !== c.holder_tenant) {
        if (pend && pend.kind === 'TRANSFER' && e.holder_tenant === pend.to_tenant) diff('AWAITING_EVENT', {pending: 'TRANSFER'}, false);
        else diff('HOLDER_MISMATCH', {internal: c.holder_tenant, registry: e.holder_tenant});
      }
      if (decimalCmp(e.quantity, c.registry.issued_quantity) !== 0) diff('QUANTITY_MISMATCH', {internal: c.registry.issued_quantity, registry: e.quantity});
      if (e.credit_id !== c.credit_id) diff('CREDIT_ID_MISMATCH', {internal: c.credit_id, registry: e.credit_id});
    }
    results.push({credit_id: c.credit_id, state: c.state, diffs});
  }
  const unexpected = [];
  for (const e of byRef.values()) if (!seenRefs.has(e.registry_reference)) {
    const known = credits.find(c => c.credit_id === e.credit_id), live = Boolean(known && !['RETIRED', 'INVALIDATED'].includes(known.state));
    unexpected.push({credit_id: known ? known.credit_id : null, code: known ? 'DOUBLE_ISSUANCE_SUSPECTED' : 'UNKNOWN_IN_REGISTRY', detail: {registry_reference: e.registry_reference}, disputing: live, subject: e.registry_reference});
  }
  return {credits_checked: mine.length, covered, results, unexpected};
}

/**
 * Moves fingerprints of one registry forward by one run. `existing` are this registry's fingerprint records; `observed`
 * the differences of this run with their fingerprint. Returns the records to write and one transition per change.
 * RECORDED_ONLY changes nothing. Only FULL resolves.
 */
export function advanceFingerprints(existing, observed, {effect, run_id, at}) {
  if (effect === EFFECTS.RECORDED_ONLY) return {records: [], transitions: []};
  const byFp = new Map(existing.map(r => [r.fingerprint, r])), records = [], transitions = [], seen = new Set();
  for (const o of observed) {
    if (seen.has(o.fingerprint)) continue;
    seen.add(o.fingerprint);
    // The detail is copied: the finding keeps its own object (snapshots refuse shared references).
    const r = byFp.get(o.fingerprint), sighting = {run_id, at, detail: structuredClone(o.detail ?? null)};
    if (!r) {
      records.push({schema: FINGERPRINT_SCHEMA, fingerprint: o.fingerprint, registry_id: o.registry_id, credit_id: o.credit_id ?? null, code: o.code, subject: o.subject ?? null, disputing: o.disputing,
        status: 'OPEN', first_detected: {run_id, at}, last_seen: sighting, occurrences: 1, episodes: [{opened_run: run_id, opened_at: at, resolved_run: null, resolved_at: null}], finding_ids: []});
      transitions.push({fingerprint: o.fingerprint, transition: 'FIRST_DETECTED', credit_id: o.credit_id ?? null, code: o.code});
    } else if (r.status === 'OPEN') {
      records.push({...r, disputing: r.disputing || o.disputing, last_seen: sighting, occurrences: r.occurrences + 1});
      transitions.push({fingerprint: o.fingerprint, transition: 'CONTINUING', credit_id: r.credit_id, code: r.code});
    } else {
      records.push({...r, status: 'OPEN', disputing: o.disputing, last_seen: sighting, occurrences: r.occurrences + 1,
        episodes: r.episodes.concat([{opened_run: run_id, opened_at: at, resolved_run: null, resolved_at: null}])});
      transitions.push({fingerprint: o.fingerprint, transition: 'RECURRED', credit_id: r.credit_id, code: r.code});
    }
  }
  if (effect === EFFECTS.FULL) for (const r of existing) {
    if (r.status !== 'OPEN' || seen.has(r.fingerprint)) continue;
    const episodes = r.episodes.slice(0, -1).concat([{...r.episodes.at(-1), resolved_run: run_id, resolved_at: at}]);
    records.push({...r, status: 'RESOLVED', episodes});
    transitions.push({fingerprint: r.fingerprint, transition: 'RESOLVED', credit_id: r.credit_id, code: r.code});
  }
  return {records, transitions};
}
