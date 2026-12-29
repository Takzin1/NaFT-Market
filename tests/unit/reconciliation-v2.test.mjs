// PROJECT VERITAS Gate B-2: statement quality and finding fingerprints (pure functions).
import test from 'node:test';
import assert from 'node:assert/strict';
import {assessStatement, advanceFingerprints, fingerprintOf, EFFECTS} from '../../packages/rights-engine/reconciliation-v2.mjs';
import {LAYERS, LAYER_IDS, NO_INFERENCE, assuranceLayers} from '../../packages/rights-engine/assurance-layers.mjs';

const H = 3600 * 1000, NOW = Date.parse('2026-12-29T12:00:00.000Z');
const st = (over = {}) => ({registry_id: 'R', source: 'MOCK_API', statement_seq: 5, as_of_ms: NOW - H, fetched_at_ms: NOW - H / 2, complete: true, total_entries: 1,
  entries: [{registry_reference: 'REF-1', credit_id: 'CRL-000001', status: 'ISSUED', holder_tenant: 'T-FARM', quantity: '60'}], ...over});
const prev = (over = {}) => ({statement_seq: 4, as_of_ms: NOW - 2 * H, statement_hash: 'x', ...over});
const at = (s, p = prev()) => assessStatement(s, p, {nowMs: NOW});

test('statement quality: only a complete, fresh, in-sequence statement has the full effect', () => {
  assert.equal(at(st()).effect, EFFECTS.FULL);
  assert.equal(assessStatement(st(), null, {nowMs: NOW}).effect, EFFECTS.FULL);
  // Partial: marked partial, or fewer entries than its total.
  assert.deepEqual([at(st({complete: false})).effect, at(st({complete: false})).reasons], [EFFECTS.NO_CLEARING, ['STATEMENT_MARKED_PARTIAL']]);
  assert.deepEqual(at(st({total_entries: 2})).reasons, ['ENTRY_COUNT_DIFFERS_FROM_TOTAL']);
  // Stale: too old, older than the last statement, fetched before its own as-of time or in the future.
  assert.deepEqual(at(st({as_of_ms: NOW - 25 * H, fetched_at_ms: NOW - 24 * H})).reasons, ['OLDER_THAN_MAX_AGE', 'AS_OF_BEFORE_LAST_STATEMENT']);
  assert.deepEqual(assessStatement(st({as_of_ms: NOW - 25 * H, fetched_at_ms: NOW - 24 * H}), null, {nowMs: NOW}).reasons, ['OLDER_THAN_MAX_AGE']);
  assert.equal(at(st({as_of_ms: NOW - 3 * H, fetched_at_ms: NOW - 3 * H})).effect, EFFECTS.RECORDED_ONLY);
  assert.deepEqual(at(st({fetched_at_ms: NOW - 2 * H})).reasons, ['FETCH_TIME_INCONSISTENT']);
  assert.deepEqual(at(st({fetched_at_ms: NOW + 1})).reasons, ['FETCH_TIME_INCONSISTENT']);
  // Sequence: older, the same again, the same number with other content, a gap.
  assert.deepEqual(at(st({statement_seq: 3})).reasons, ['OLDER_THAN_LAST_STATEMENT']);
  const s5 = st(), first = assessStatement(s5, null, {nowMs: NOW});
  const again = at(s5, prev({statement_seq: 5, statement_hash: first.statement_hash}));
  assert.deepEqual([again.duplicate, again.effect, again.reasons], [true, EFFECTS.RECORDED_ONLY, ['ALREADY_RECONCILED']]);
  const conflict = at(st({entries: []}), prev({statement_seq: 5, statement_hash: first.statement_hash}));
  assert.equal(conflict.conflict, true);
  assert.ok(conflict.reasons.includes('SEQUENCE_REUSED_WITH_DIFFERENT_CONTENT'));
  const gap = at(st({statement_seq: 9}));
  assert.deepEqual([gap.sequence_gap, gap.effect], [true, EFFECTS.FULL]);
  // A custom maximum age is honoured.
  assert.equal(assessStatement(st(), prev(), {nowMs: NOW, maxAgeMs: H / 2}).effect, EFFECTS.RECORDED_ONLY);
});

test('fingerprints: first detected, continuing, resolved only by a full statement, recurred with a new episode', () => {
  const fp = fingerprintOf({registry_id: 'R', credit_id: 'CRL-000001', code: 'HOLDER_MISMATCH', subject: 'REF-1'});
  assert.equal(fp, fingerprintOf({registry_id: 'R', credit_id: 'CRL-000001', code: 'HOLDER_MISMATCH', subject: 'REF-1'}));
  assert.notEqual(fp, fingerprintOf({registry_id: 'R', credit_id: 'CRL-000001', code: 'QUANTITY_MISMATCH', subject: 'REF-1'}));
  const obs = [{fingerprint: fp, registry_id: 'R', credit_id: 'CRL-000001', code: 'HOLDER_MISMATCH', subject: 'REF-1', disputing: true, detail: {registry: 'T-TRADE'}}];
  let records = [];
  const step = (observed, effect, run) => {
    const out = advanceFingerprints(records, observed, {effect, run_id: run, at: 'T' + run});
    const by = new Map(records.map(r => [r.fingerprint, r]));
    for (const r of out.records) by.set(r.fingerprint, r);
    records = [...by.values()];
    return out.transitions.map(t => t.transition);
  };
  assert.deepEqual(step(obs, EFFECTS.FULL, 1), ['FIRST_DETECTED']);
  assert.deepEqual(step(obs, EFFECTS.NO_CLEARING, 2), ['CONTINUING']);
  assert.deepEqual(step([], EFFECTS.NO_CLEARING, 3), [], 'a partial statement clears nothing');
  assert.deepEqual(step([], EFFECTS.RECORDED_ONLY, 4), [], 'a stale statement changes nothing');
  assert.deepEqual(step(obs, EFFECTS.RECORDED_ONLY, 5), [], 'nor does it add sightings');
  assert.equal(records[0].occurrences, 2);
  assert.deepEqual(step([], EFFECTS.FULL, 6), ['RESOLVED']);
  assert.equal(records[0].status, 'RESOLVED');
  assert.deepEqual(step([], EFFECTS.FULL, 7), [], 'resolved once');
  assert.deepEqual(step(obs, EFFECTS.NO_CLEARING, 8), ['RECURRED'], 'a partial statement may raise a difference again');
  assert.deepEqual(records[0].episodes.map(e => [e.opened_run, e.resolved_run]), [[1, 6], [8, null]]);
  assert.equal(records.length, 1, 'one record per fingerprint; history is in episodes, nothing deleted');
  // The same difference twice in one statement is one sighting.
  records = [];
  assert.deepEqual(step(obs.concat(obs), EFFECTS.FULL, 1), ['FIRST_DETECTED']);
});

test('assurance layers: ten statuses from ten separate fact sets; the legal basis is never established here', () => {
  assert.equal(LAYER_IDS.length, 10);
  assert.deepEqual(LAYER_IDS, ['RESEARCH_CLAIM', 'EVIDENCE_PACKAGE', 'QUANTIFICATION_RESULT', 'VERIFICATION_ATTESTATION', 'REGISTRY_RECORD', 'LEGAL_RIGHTS_BASIS', 'MARKET_ASSET', 'TOKEN_REPRESENTATION', 'RETIREMENT_RECORD', 'DISPUTE_RECORD']);
  assert.deepEqual(LAYERS.LEGAL_RIGHTS_BASIS.statuses, ['NOT_ESTABLISHED']);
  const out = assuranceLayers('CRL-000001', {});
  assert.equal(out.layers.length, 10);
  assert.equal(out.layers.find(l => l.layer === 'VERIFICATION_ATTESTATION').certification, 'NOT_CERTIFIED');
  assert.equal(out.layers.find(l => l.layer === 'EVIDENCE_PACKAGE').content_check, 'NOT_PERFORMED_BY_MARKET');
  assert.match(out.purchase_decision, /^NOT_MADE/);
  for (const [a, b] of NO_INFERENCE) assert.ok(LAYER_IDS.includes(a) && LAYER_IDS.includes(b));
});

// Random facts per layer: changing the facts of one layer changes the status of that layer only (no inference).
function prng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const pick = (rand, xs) => xs[Math.floor(rand() * xs.length)];
function facts(rand) {
  const h = () => pick(rand, [null, 'a'.repeat(64), 'b'.repeat(64)]);
  return {
    RESEARCH_CLAIM: {activity_id: 'ACT-1'},
    EVIDENCE_PACKAGE: {hashes_match: rand() < 0.8, changed_after_verification: rand() < 0.3},
    QUANTIFICATION_RESULT: {recorded_hash: h(), current_hash: h(), current_status: pick(rand, ['COMPUTED', 'INPUT_MISSING'])},
    VERIFICATION_ATTESTATION: {attested_hash: h(), current_hash: h()},
    REGISTRY_RECORD: {confirmed: rand() < 0.5, reconciled: rand() < 0.5, requested: rand() < 0.5, retired: rand() < 0.2, open_findings: pick(rand, [0, 0, 1])},
    LEGAL_RIGHTS_BASIS: {claimed_by_registrant: rand() < 0.5, registry_holder: 'T-FARM'},
    MARKET_ASSET: {asset_id: pick(rand, [null, 'AST-000004']), active: rand() < 0.7, market_status: pick(rand, ['LISTABLE', 'SUSPENDED', 'DELISTED'])},
    TOKEN_REPRESENTATION: {asset_active: rand() < 0.7, accounts_outside_holder: pick(rand, [0, 0, 2])},
    RETIREMENT_RECORD: {retired: rand() < 0.2, retirement_requested: rand() < 0.2},
    DISPUTE_RECORD: {open: rand() < 0.3, invalidated: rand() < 0.1, resolved: rand() < 0.3}
  };
}
test('property: no layer reads another layer (500 random pairs differ in one layer only)', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const rand = prng(seed), a = facts(rand), other = facts(rand), layer = pick(rand, LAYER_IDS);
    const b = {...a, [layer]: other[layer]};
    const sa = assuranceLayers('C', a).layers, sb = assuranceLayers('C', b).layers;
    for (let i = 0; i < LAYER_IDS.length; i++) if (LAYER_IDS[i] !== layer) assert.deepEqual(sb[i], sa[i], 'seed ' + seed + ' layer ' + LAYER_IDS[i]);
    assert.equal(sa.find(l => l.layer === 'LEGAL_RIGHTS_BASIS').status, 'NOT_ESTABLISHED');
    for (const l of sa) assert.ok(LAYERS[l.layer].statuses.includes(l.status), l.layer + ':' + l.status);
  }
});
