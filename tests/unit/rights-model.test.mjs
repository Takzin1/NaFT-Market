// Phase IV environmental value: the rights state model as data (transitions, history chain, conflict detection).
import test from 'node:test';
import assert from 'node:assert/strict';
import {RIGHTS_STATES, TERMINAL_STATES, TRANSITIONS, TRANSITION_NAMES, CONDITIONS, PARTY_TRANSITIONS, OPERATOR_TRANSITIONS, REGISTRY_TRANSITIONS, DISPUTE_CODES,
  targetState, allowedFrom, checkConditions, historyEntry, verifyHistory, detectRightsConflicts, GENESIS} from '../../packages/rights-engine/rights-model.mjs';

test('the transition table is closed over the twelve states and every state is reachable', () => {
  assert.equal(RIGHTS_STATES.length, 12);
  assert.deepEqual([...RIGHTS_STATES].sort(), ['DISPUTED', 'EVIDENCE_SUBMITTED', 'INVALIDATED', 'ISSUANCE_PENDING', 'ISSUED', 'LISTED', 'QUANTIFIED', 'RETIRED',
    'TRANSFERRED', 'TRANSFER_PENDING', 'VERIFICATION_PENDING', 'VERIFIED']);
  const reached = new Set(['EVIDENCE_SUBMITTED']);
  for (const name of TRANSITION_NAMES) {
    const t = TRANSITIONS[name];
    for (const s of t.from) assert.ok(RIGHTS_STATES.includes(s), name + ' from ' + s);
    assert.ok(RIGHTS_STATES.includes(t.to) || t.to === 'SAME' || t.to === 'PREVIOUS', name);
    for (const c of t.conditions) assert.ok(Object.hasOwn(CONDITIONS, c), name + ' condition ' + c);
    assert.ok(['REGISTRANT', 'HOLDER', 'OPERATOR', 'REGISTRY', 'SYSTEM'].includes(t.by), name);
    assert.ok(t.approvals === 1 || t.approvals === 2, name);
    if (t.by === 'OPERATOR') assert.ok(t.roles.length > 0, name + ' names its staff roles');
    if (RIGHTS_STATES.includes(t.to)) reached.add(t.to);
  }
  for (const s of RIGHTS_STATES) assert.ok(reached.has(s), 'reachable: ' + s);
  // Final states have no way out; only a dispute decided by two people reaches INVALIDATED.
  for (const s of TERMINAL_STATES) assert.deepEqual(TRANSITION_NAMES.filter(n => TRANSITIONS[n].from.includes(s)), [], s);
  assert.deepEqual(TRANSITION_NAMES.filter(n => TRANSITIONS[n].to === 'INVALIDATED'), ['INVALIDATE']);
  assert.equal(TRANSITIONS.INVALIDATE.approvals, 2);
  assert.equal(TRANSITIONS.RESTORE.approvals, 2);
  // SYSTEM can only open a dispute; every party, staff and registry transition is classified exactly once.
  assert.deepEqual(TRANSITION_NAMES.filter(n => TRANSITIONS[n].by === 'SYSTEM'), ['SYSTEM_DISPUTE']);
  const classified = [...PARTY_TRANSITIONS, ...OPERATOR_TRANSITIONS, ...REGISTRY_TRANSITIONS, 'SUBMIT', 'CORRECT_EVIDENCE', 'AMEND_EVIDENCE', 'SYSTEM_DISPUTE'];
  assert.deepEqual([...classified].sort(), [...TRANSITION_NAMES].sort());
  assert.ok(DISPUTE_CODES.includes('REGISTRY_MISMATCH') && DISPUTE_CODES.includes('EVIDENCE_CHANGED_AFTER_VERIFICATION'));
});

test('a registry state is entered only through a registry transition, and a holder changes only there', () => {
  for (const name of TRANSITION_NAMES) {
    const t = TRANSITIONS[name];
    if (['ISSUED', 'TRANSFERRED', 'RETIRED'].includes(t.to)) assert.equal(t.by, 'REGISTRY', name);
  }
  // Parties only request; the request states wait for the registry.
  assert.equal(TRANSITIONS.REQUEST_ISSUANCE.to, 'ISSUANCE_PENDING');
  assert.equal(TRANSITIONS.REQUEST_TRANSFER.to, 'TRANSFER_PENDING');
  assert.equal(TRANSITIONS.REQUEST_RETIREMENT.to, 'SAME');
});

test('SAME and PREVIOUS resolve from the record; conditions report reasons', () => {
  assert.equal(targetState('UNLIST', {state: 'LISTED', listed_from: 'TRANSFERRED'}), 'TRANSFERRED');
  assert.equal(targetState('REJECT_TRANSFER', {state: 'TRANSFER_PENDING', pending_registry_request: {from_state: 'ISSUED'}}), 'ISSUED');
  assert.equal(targetState('RESTORE', {state: 'DISPUTED', disputed_from: 'LISTED'}), 'LISTED');
  assert.equal(targetState('AMEND_EVIDENCE', {state: 'ISSUED'}), 'ISSUED');
  assert.equal(allowedFrom('LIST', {state: 'VERIFIED'}), false);
  assert.equal(allowedFrom('LIST', {state: 'ISSUED'}), true);
  assert.equal(allowedFrom('NO_SUCH', {state: 'ISSUED'}), false);
  const c = checkConditions('VERIFY', {EVIDENCE_INTACT: true, QUANTIFICATION_CURRENT: 'RESULT_HASH_CHANGED', ATTESTED_RESULT_MATCHES: true});
  assert.deepEqual(c.filter(x => !x.ok).map(x => [x.id, x.detail]), [['QUANTIFICATION_CURRENT', 'RESULT_HASH_CHANGED'], ['VERIFIER_INDEPENDENT', null]]);
});

const record = (fields = {}) => ({credit_id: 'CRL-000001', state: null, history: [], history_head: null, evidence: [], ...fields});
function advance(r, transition, to) {
  const e = historyEntry(r, {transition, from: r.state, to, at: '2026-11-30T00:00:00.000Z'});
  return {...r, state: to, history: r.history.concat([e]), history_head: e.entry_hash};
}

test('the history is a hash chain: a changed, removed or reordered entry and a state set outside it are detected', () => {
  let r = record();
  r = advance(r, 'SUBMIT', 'EVIDENCE_SUBMITTED');
  r = advance(r, 'QUANTIFY', 'QUANTIFIED');
  r = advance(r, 'REQUEST_VERIFICATION', 'VERIFICATION_PENDING');
  assert.equal(r.history[0].prev_hash, GENESIS);
  assert.equal(r.history[1].prev_hash, r.history[0].entry_hash);
  assert.equal(verifyHistory(r), null);
  const altered = {...r, history: r.history.map((e, i) => i === 1 ? {...e, at: '2026-12-01T00:00:00.000Z'} : e)};
  assert.equal(verifyHistory(altered), 'HISTORY_ENTRY_ALTERED:2');
  assert.equal(verifyHistory({...r, history: [r.history[0], r.history[2]]}), 'HISTORY_CHAIN_BROKEN:2');
  assert.equal(verifyHistory({...r, state: 'VERIFIED'}), 'STATE_NOT_FROM_HISTORY');
  assert.equal(verifyHistory({...r, history_head: GENESIS}), 'HISTORY_HEAD_MISMATCH');
  assert.equal(verifyHistory({...r, credit_id: 'CRL-000002'}), 'HISTORY_CHAIN_BROKEN:1');
});

test('conflict detection: double issuance, double counting, duplicate reference, tampering and a tradable disputed credit', () => {
  const base = (id, fields) => {
    let r = record({credit_id: id, activity_id: 'ACT-RICE-A1', methodology: {methodology_id: 'M-A', methodology_version: '1'}, monitoring: {start: '2026-06-01', end: '2026-08-29'},
      evidence: [{evidence_id: 'EVD-' + id.slice(4), sha256: 'a'.repeat(64)}], evidence_root: 'r' + id, registry: null, asset_link: null, ...fields});
    for (const [t, s] of [['SUBMIT', 'EVIDENCE_SUBMITTED'], ['X', fields.state || 'EVIDENCE_SUBMITTED']]) r = advance(r, t, s);
    return r;
  };
  const ctx = {docHash: () => 'a'.repeat(64), assetStatus: () => 'SUSPENDED'};
  const codes = list => detectRightsConflicts(list, ctx).map(c => c.code + ':' + c.credit_id + ':' + (c.detail ?? ''));
  // Same activity, methodology and overlapping period in registry states: double issuance.
  assert.deepEqual(codes([base('CRL-000001', {state: 'ISSUED'}), base('CRL-000002', {state: 'ISSUANCE_PENDING', monitoring: {start: '2026-08-01', end: '2026-09-30'}})]),
    ['DOUBLE_ISSUANCE:CRL-000001:CRL-000002']);
  // Same activity and period under another methodology: double counting. Disjoint periods are no conflict.
  assert.deepEqual(codes([base('CRL-000001', {state: 'ISSUED'}), base('CRL-000002', {state: 'ISSUED', methodology: {methodology_id: 'M-B', methodology_version: '1'}})]),
    ['DOUBLE_COUNTING:CRL-000001:CRL-000002:activity']);
  assert.deepEqual(codes([base('CRL-000001', {state: 'ISSUED'}), base('CRL-000002', {state: 'ISSUED', monitoring: {start: '2026-09-01', end: '2026-10-30'}})]), []);
  // Before a registry request the same claim may be prepared twice; an invalidated record no longer counts.
  assert.deepEqual(codes([base('CRL-000001', {state: 'ISSUED'}), base('CRL-000002', {state: 'VERIFIED'})]), []);
  assert.deepEqual(codes([base('CRL-000001', {state: 'ISSUED'}), base('CRL-000002', {state: 'INVALIDATED'})]), []);
  assert.deepEqual(codes([base('CRL-000001', {state: 'DISPUTED', disputed_from: 'ISSUED'}), base('CRL-000002', {state: 'ISSUED'})]), ['DOUBLE_ISSUANCE:CRL-000001:CRL-000002']);
  // A shared evidence document is double counting in any live state.
  const shared = base('CRL-000002', {evidence: [{evidence_id: 'EVD-000001', sha256: 'a'.repeat(64)}], activity_id: 'ACT-RICE-A2'});
  assert.deepEqual(codes([base('CRL-000001', {}), shared]), ['DOUBLE_COUNTING:CRL-000001:CRL-000002:EVD-000001']);
  assert.deepEqual(codes([base('CRL-000001', {state: 'ISSUED', registry: {registry_reference: 'REF-1'}}), base('CRL-000002', {activity_id: 'ACT-X', state: 'ISSUED', registry: {registry_reference: 'REF-1'}})]),
    ['REGISTRY_REFERENCE_DUPLICATE:CRL-000001:CRL-000002']);
  assert.deepEqual(detectRightsConflicts([base('CRL-000001', {})], {...ctx, docHash: () => 'b'.repeat(64)}).map(c => c.code), ['EVIDENCE_TAMPERED']);
  const tradable = base('CRL-000001', {state: 'DISPUTED', asset_link: {asset_id: 'AST-000001', active: true}});
  assert.deepEqual(detectRightsConflicts([tradable], {...ctx, assetStatus: () => 'LISTABLE'}).map(c => c.code), ['INVALID_CREDIT_TRADABLE']);
  assert.deepEqual(detectRightsConflicts([tradable], ctx), []);
  const unknown = {...base('CRL-000001', {}), state: 'MINTED'};
  assert.deepEqual(detectRightsConflicts([unknown], ctx).map(c => c.code), ['STATE_UNKNOWN', 'UNAUTHORIZED_CHANGE']);
});
