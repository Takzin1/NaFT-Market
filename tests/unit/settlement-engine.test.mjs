// Phase IV pure engines: DvP state machine, notice decisions, condition evaluation, reconciliation, ledger reversal, free-text guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DVP_STATES, DVP_TRANSITIONS, DVP_TERMINAL, canTransition, assertTransition, dvpAmounts, noticeEffect, settlementConditionFailures, NOTICE_KINDS, IN_FLIGHT} from '../../packages/settlement-engine/dvp.mjs';
import {reconcile, FINDING_KINDS} from '../../packages/settlement-engine/reconciliation.mjs';
import {Ledger} from '../../packages/ledger-engine/ledger.mjs';
import {Tx} from '../../packages/market-core/transaction.mjs';
import {freeTextPersonalData} from '../../packages/shared/personal-data.mjs';
import {codeOf} from '../helpers.mjs';

test('DvP transition table: exactly the listed transitions; terminal states have none; FAILED is never reached from an unknown outcome', () => {
  let allowed = 0;
  for (const from of DVP_STATES) for (const to of DVP_STATES) {
    const listed = DVP_TRANSITIONS[from].includes(to);
    assert.equal(canTransition(from, to), listed, from + '->' + to);
    if (listed) { allowed++; assertTransition(from, to); }
    else assert.equal(codeOf(() => assertTransition(from, to)), 'DVP_TRANSITION_FORBIDDEN:' + from + '->' + to);
  }
  assert.equal(allowed, Object.values(DVP_TRANSITIONS).reduce((n, list) => n + list.length, 0));
  for (const t of DVP_TERMINAL) assert.deepEqual(DVP_TRANSITIONS[t], []);
  // Nothing goes back to a pre-execution state once executed, and nothing leaves a terminal state.
  for (const from of IN_FLIGHT) for (const to of ['PENDING', 'RESERVED', 'PREPARED', 'EXECUTING', 'CANCELLED', 'EXPIRED']) assert.equal(canTransition(from, to), false, from + '->' + to);
  assert.equal(codeOf(() => assertTransition('NO_SUCH_STATE', 'SETTLED')), 'DVP_TRANSITION_FORBIDDEN:NO_SUCH_STATE->SETTLED');
});

test('DvP amounts are integers, balanced and rounded once; invalid amounts are refused', () => {
  const a = dvpAmounts(28_400_000n, 30, 30);
  assert.equal(a.buyer_pays, a.seller_receives + a.fees);
  assert.equal(a.buyer_fee, 85_200n);
  // 1 minor unit at 30 bps: the fee rounds up to 1 (never a fractional unit).
  assert.deepEqual(dvpAmounts(1n, 30, 0), {amount: 1n, buyer_fee: 1n, seller_fee: 0n, buyer_pays: 2n, seller_receives: 1n, fees: 1n});
  for (const bad of [0n, -1n, 1, '1']) assert.equal(codeOf(() => dvpAmounts(bad, 30, 30)), 'DVP_AMOUNT_INVALID');
});

const settlement = (status, ins = {}) => ({dvp_id: 'DVP-000001', status, method: 'ONCHAIN_LOCAL', buyer_pays: 100n, quantity: 5n,
  instruction: {instruction_id: 'DVI-000001', last_sequence: null, included: false, conflict: false, external_ref: null, ...ins}});
const n = (kind, extra = {}) => ({instruction_id: 'DVI-000001', sequence: 10, kind, ...extra});
const finalNotice = {external_ref: 'synthetic-ref-1', amount_minor: '100', quantity_atoms: '5'};

test('notice decisions: final only at finality; timeout and unknown go to review; definitive failure releases; terminal states never move', () => {
  const finality = {kind: 'DEPTH', depth: 2};
  assert.deepEqual(noticeEffect(settlement('EXECUTING'), n('CONFIRMED', {...finalNotice, confirmations: 1}), {finality}), {effect: 'HOLD_IN_FLIGHT', to: 'CONFIRMING', reasons: []});
  assert.equal(noticeEffect(settlement('CONFIRMING'), n('CONFIRMED', {...finalNotice, confirmations: 2}), {finality}).to, 'SETTLED');
  assert.equal(noticeEffect(settlement('EXECUTING'), n('CONFIRMED', {...finalNotice, confirmations: 9}), {finality: {kind: 'EXPLICIT'}}).to, 'CONFIRMING');
  for (const kind of ['TIMEOUT', 'UNKNOWN']) {
    for (const state of ['EXECUTING', 'CONFIRMING']) assert.equal(noticeEffect(settlement(state), n(kind), {finality}).to, 'RECONCILIATION_REQUIRED');
    assert.equal(noticeEffect(settlement('RECONCILIATION_REQUIRED'), n(kind), {finality}).to, null);
  }
  assert.equal(noticeEffect(settlement('EXECUTING'), n('REJECTED'), {finality}).to, 'FAILED');
  assert.equal(noticeEffect(settlement('EXECUTING', {included: true}), n('REJECTED'), {finality}).to, 'RECONCILIATION_REQUIRED');
  assert.equal(noticeEffect(settlement('EXECUTING', {conflict: true}), n('REVERTED_FINAL'), {finality}).to, 'RECONCILIATION_REQUIRED');
  // A final notice that disagrees with the instruction is never posted.
  for (const [field, value, reason] of [['amount_minor', '99', 'AMOUNT_MISMATCH'], ['quantity_atoms', '4', 'QUANTITY_MISMATCH'], ['external_ref', undefined, 'EXTERNAL_REF_MISSING']]) {
    const d = noticeEffect(settlement('EXECUTING'), n('FINALIZED', {...finalNotice, [field]: value}), {finality});
    assert.deepEqual([d.to, d.reasons], ['RECONCILIATION_REQUIRED', [reason]]);
  }
  assert.deepEqual(noticeEffect(settlement('EXECUTING'), n('FINALIZED', finalNotice), {finality, refOwner: 'DVP-000009'}).reasons, ['EXTERNAL_REF_ALREADY_POSTED:DVP-000009']);
  // Stale, orphan and pre-execution notices.
  assert.equal(noticeEffect(settlement('CONFIRMING', {last_sequence: 10}), n('FINALIZED', finalNotice), {finality}).effect, 'STALE_IGNORED');
  assert.equal(noticeEffect(settlement('EXECUTING'), {...n('FINALIZED'), instruction_id: 'DVI-000002'}, {finality}).effect, 'ORPHAN_NOTICE');
  assert.equal(noticeEffect(settlement('PREPARED'), n('ACCEPTED'), {finality}).effect, 'CONTRADICTION_REVIEW');
  for (const state of DVP_TERMINAL) for (const kind of NOTICE_KINDS) {
    const d = noticeEffect(settlement(state), n(kind, {...finalNotice, confirmations: 5}), {finality});
    assert.equal(d.to, null, state + ' ' + kind);
    assert.ok(['CONTRADICTION_REVIEW', 'DUPLICATE_IGNORED'].includes(d.effect));
  }
  assert.equal(noticeEffect(settlement('SETTLED'), n('REORGED_OUT'), {finality}).effect, 'CONTRADICTION_REVIEW');
  assert.equal(noticeEffect(settlement('SETTLED'), n('FINALIZED', finalNotice), {finality}).effect, 'DUPLICATE_IGNORED');
});

test('notice decisions are total and pure: every state and notice kind gives a decision without changing the input', () => {
  for (const state of DVP_STATES) for (const kind of NOTICE_KINDS) for (const included of [false, true]) for (const conflict of [false, true]) {
    const st = settlement(state, {included, conflict}), copy = structuredClone(st), notice = n(kind, {...finalNotice, confirmations: 2});
    const d = noticeEffect(st, notice, {finality: {kind: 'DEPTH', depth: 2}});
    assert.deepEqual(st, copy);
    assert.ok(typeof d.effect === 'string' && Array.isArray(d.reasons));
    if (d.to) assert.ok(canTransition(state, d.to), state + '->' + d.to + ' via ' + kind);
    if (d.to === 'SETTLED') assert.equal(conflict, false);
    if (d.to === 'FAILED') assert.ok(['REJECTED', 'REVERTED_FINAL'].includes(kind));
  }
});

test('condition evaluation lists every failure in a stable order', () => {
  const good = {now_ms: 1, deadline_ms: 2, market_halted: false, asset: {market_status: 'LISTABLE', tradable_reasons: []}, evidence: {status: 'CURRENT', eligible: true},
    policy: {version: 'SYN-POLICY-V1'}, parties: [{side: 'SELLER', eligible: true}, {side: 'BUYER', eligible: true}]};
  assert.deepEqual(settlementConditionFailures(good), []);
  const bad = {...good, now_ms: 2, market_halted: true, asset: {market_status: 'SUSPENDED', tradable_reasons: ['MARKET_SUSPENDED', 'MARKET_HALTED']}, evidence: {status: 'SUPERSEDED', eligible: true},
    policy: null, parties: [{side: 'SELLER', eligible: false, reason: 'PARTICIPANT_REVOKED'}, {side: 'BUYER', eligible: true}]};
  assert.deepEqual(settlementConditionFailures(bad), ['ASSET:MARKET_SUSPENDED', 'ASSET_NOT_LISTABLE', 'COMPLIANCE_POLICY_MISSING', 'DEADLINE_PASSED', 'EVIDENCE_NOT_CURRENT_OR_INELIGIBLE',
    'MARKET_HALTED', 'PARTICIPANT_SELLER:PARTICIPANT_REVOKED']);
});

const internal = (dvp_id, status, method, extra = {}) => ({dvp_id, status, method, buyer_pays: '100', quantity: '5', conflict: false, external_refs: [], settlement_entries: status === 'SETTLED' ? 1 : 0, ...extra});
const statement = (provider_id, items) => ({provider_id, items});

test('reconciliation findings: each kind is detected and classified; the result is deterministic and the input is not changed', () => {
  const input = {
    internal: [internal('DVP-000001', 'CONFIRMING', 'ESCROW'), internal('DVP-000002', 'CONFIRMING', 'ESCROW'), internal('DVP-000003', 'SETTLED', 'EXTERNAL_REGISTRY', {external_refs: [{provider_id: 'mock-registry-transfer', external_ref: 'reg-3'}]}),
      internal('DVP-000004', 'FAILED', 'ESCROW'), internal('DVP-000005', 'SETTLED', 'ESCROW', {settlement_entries: 2}), internal('DVP-000006', 'PENDING', 'ESCROW'), internal('DVP-000007', 'SETTLED', 'ESCROW'),
      internal('DVP-000008', 'RECONCILIATION_REQUIRED', 'ESCROW'), internal('DVP-000010', 'CONFIRMING', 'EXTERNAL_REGISTRY')],
    notices: [{notice_id: 'SYN-STN-1', dvp_id: 'DVP-000001', effect: 'STALE_IGNORED'}, {notice_id: 'SYN-STN-2', dvp_id: 'DVP-000002', effect: 'NOTICE_CONFLICT'},
      {notice_id: 'SYN-STN-3', dvp_id: 'DVP-000003', effect: 'REORG_WAIT'}, {notice_id: 'SYN-STN-4', dvp_id: 'DVP-000007', kind: 'REORGED_OUT', effect: 'CONTRADICTION_REVIEW', reasons: ['X']}],
    payment: statement('mock-escrow-agent', [
      {external_ref: 'pay-1', dvp_id: 'DVP-000001', amount_minor: '100', status: 'FINAL'},
      {external_ref: 'pay-2', dvp_id: 'DVP-000002', amount_minor: '101', status: 'FINAL'},
      {external_ref: 'pay-4', dvp_id: 'DVP-000004', amount_minor: '100', status: 'FINAL'},
      {external_ref: 'pay-6', dvp_id: 'DVP-000006', amount_minor: '100', status: 'PENDING'},
      {external_ref: 'pay-8a', dvp_id: 'DVP-000008', status: 'FINAL'}, {external_ref: 'pay-8b', dvp_id: 'DVP-000008', status: 'FINAL'},
      {external_ref: 'pay-x', amount_minor: '7', status: 'FINAL', participant_ref: 'SYN-P-U-BUYER-TRADE'}]),
    registry: statement('mock-registry-transfer', [{external_ref: 'reg-3', dvp_id: 'DVP-000003', quantity_atoms: '5', status: 'REVERTED'},
      {external_ref: 'reg-10', dvp_id: 'DVP-000010', quantity_atoms: '4', status: 'FINAL'}])
  };
  const copy = structuredClone(input), result = reconcile(input);
  assert.deepEqual(input, copy);
  assert.deepEqual(reconcile(structuredClone(input)), result);
  const by = id => result.findings.filter(f => f.dvp_id === id).map(f => f.kind + '/' + f.resolution + '/' + f.action).sort();
  assert.deepEqual(by('DVP-000001'), ['DUPLICATE_NOTICE/AUTO/NONE', 'UNCONFIRMED_SETTLEMENT/AUTO/APPLY_FINAL_EVIDENCE']);
  assert.deepEqual(by('DVP-000002'), ['AMOUNT_MISMATCH/HUMAN_APPROVAL/OPEN_EXCEPTION', 'DUPLICATE_NOTICE/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by('DVP-000003'), ['CHAIN_REORG/AUTO/NONE', 'REGISTRY_STATE_CHANGED/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by('DVP-000004'), ['JOURNAL_EXTERNAL_MISMATCH/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by('DVP-000005'), ['DOUBLE_POSTING/HUMAN_APPROVAL/OPEN_EXCEPTION', 'UNCONFIRMED_SETTLEMENT/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by('DVP-000006'), ['UNKNOWN_EXTERNAL_TX/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by('DVP-000007'), ['CHAIN_REORG/HUMAN_APPROVAL/OPEN_EXCEPTION', 'UNCONFIRMED_SETTLEMENT/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by('DVP-000008'), ['DOUBLE_POSTING/HUMAN_APPROVAL/OPEN_EXCEPTION', 'UNCONFIRMED_SETTLEMENT/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by('DVP-000010'), ['QUANTITY_MISMATCH/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual(by(null), ['UNKNOWN_EXTERNAL_TX/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.equal(result.findings.find(f => f.dvp_id === null).participant_ref, 'SYN-P-U-BUYER-TRADE');
  for (const kind of FINDING_KINDS) assert.ok(result.summary[kind] >= 1, kind);
  assert.equal(result.auto + result.human, result.findings.length);
  // An internal settlement with no external leg (method A) produces nothing when the statements are silent.
  assert.deepEqual(reconcile({internal: [internal('DVP-000009', 'SETTLED', 'INTERNAL_ATOMIC')]}).findings, []);
  // A corrected settlement is not reported again.
  assert.deepEqual(reconcile({internal: [internal('DVP-000003', 'SETTLED', 'EXTERNAL_REGISTRY', {corrected: true})], registry: statement('mock-registry-transfer', [input.registry.items[0]])}).findings, []);
});

test('reconciliation: two external transfers for one settlement are never applied automatically, whatever their states (fault-schedule regression)', () => {
  const kinds = (st, items) => reconcile({internal: [internal('DVP-000001', st, 'ESCROW')], payment: statement('mock-escrow-agent', items)}).findings.map(f => f.kind + '/' + f.resolution + '/' + f.action).sort();
  const own = {external_ref: 'pay-1', dvp_id: 'DVP-000001', amount_minor: '100'}, second = {external_ref: 'pay-1-2', dvp_id: 'DVP-000001', amount_minor: '100'};
  // The transfer of this instruction is still pending while a second one is final: a double payment in progress, not final evidence.
  for (const st of ['EXECUTING', 'CONFIRMING', 'RECONCILIATION_REQUIRED']) {
    const found = kinds(st, [{...own, status: 'PENDING'}, {...second, status: 'FINAL'}]);
    assert.ok(found.includes('DOUBLE_POSTING/HUMAN_APPROVAL/OPEN_EXCEPTION'), st);
    assert.ok(!found.some(f => f.includes('/AUTO/APPLY_')), st + ': nothing is applied automatically');
  }
  // One reverted and one pending: no automatic failure either.
  assert.ok(!kinds('CONFIRMING', [{...own, status: 'REVERTED'}, {...second, status: 'PENDING'}]).some(f => f.includes('/AUTO/APPLY_')));
  // A settled settlement with a second transfer still pending is reported as well.
  assert.ok(kinds('SETTLED', [{...own, status: 'FINAL'}, {...second, status: 'PENDING'}]).includes('DOUBLE_POSTING/HUMAN_APPROVAL/OPEN_EXCEPTION'));
  // The single-transfer cases are unchanged: final evidence and a definitive failure are still applied automatically.
  assert.deepEqual(kinds('CONFIRMING', [{...own, status: 'FINAL'}]), ['UNCONFIRMED_SETTLEMENT/AUTO/APPLY_FINAL_EVIDENCE']);
  assert.deepEqual(kinds('CONFIRMING', [{...own, status: 'REVERTED'}]), ['UNCONFIRMED_SETTLEMENT/AUTO/APPLY_DEFINITIVE_FAILURE']);
});

test('reconciliation rule sets: rule set 1 (execution version 3) is kept for replay; an unknown rule set is refused', () => {
  const run = (rules, items) => reconcile({internal: [internal('DVP-000001', 'CONFIRMING', 'ESCROW')], payment: statement('mock-escrow-agent', items), rules});
  const kinds = r => r.findings.map(f => f.kind + '/' + f.resolution + '/' + f.action).sort();
  const own = {external_ref: 'pay-1', dvp_id: 'DVP-000001', amount_minor: '100'}, second = {external_ref: 'pay-1-2', dvp_id: 'DVP-000001', amount_minor: '100'};
  const pendingSecond = [{...own, status: 'FINAL'}, {...second, status: 'PENDING'}];
  // Rule set 1 applied the single final item although a second transfer was pending; rule set 2 asks two people.
  assert.deepEqual(kinds(run(1, pendingSecond)), ['UNCONFIRMED_SETTLEMENT/AUTO/APPLY_FINAL_EVIDENCE']);
  assert.deepEqual(kinds(run(2, pendingSecond)), ['DOUBLE_POSTING/HUMAN_APPROVAL/OPEN_EXCEPTION']);
  assert.deepEqual([run(1, []).engine, run(2, []).engine], ['nftm-reconciliation/1', 'nftm-reconciliation/2']);
  // Both rule sets agree on a single transfer, and the default is rule set 2.
  for (const items of [[{...own, status: 'FINAL'}], [{...own, status: 'REVERTED'}], [{...own, status: 'PENDING'}]]) assert.deepEqual(kinds(run(1, items)), kinds(run(2, items)));
  assert.deepEqual(reconcile({internal: [], payment: statement('mock-escrow-agent', [])}).engine, 'nftm-reconciliation/2');
  for (const rules of [0, 3, '2', null]) assert.throws(() => run(rules, []), /RECONCILIATION_RULES_UNKNOWN/);
});

test('reconciliation of a corrected settlement: its status is not compared again; rule set 2 still reports a further transfer', () => {
  const corrected = internal('DVP-000001', 'SETTLED', 'ESCROW', {provider_id: 'mock-escrow-agent', corrected: true});
  const run = (rules, items, provider = 'mock-escrow-agent') => reconcile({internal: [corrected], payment: statement(provider, items), rules});
  const kinds = r => r.findings.map(f => f.kind + '/' + f.resolution).sort();
  const own = {external_ref: 'pay-1', dvp_id: 'DVP-000001', amount_minor: '100'}, second = {external_ref: 'pay-1-2', dvp_id: 'DVP-000001', amount_minor: '100'};
  // The corrected transfer alone, whatever its state, is not reported by either rule set (the reversal already decided it).
  for (const status of ['REVERTED', 'FINAL', 'PENDING']) for (const rules of [1, 2]) assert.deepEqual(run(rules, [{...own, status}]).findings, []);
  // A second transfer: rule set 1 skipped the settlement; rule set 2 asks two people, pending or final.
  for (const items of [[{...own, status: 'REVERTED'}, {...second, status: 'FINAL'}], [{...own, status: 'REVERTED'}, {...second, status: 'PENDING'}], [{...own, status: 'FINAL'}, {...second, status: 'FINAL'}]]) {
    assert.deepEqual(run(1, items).findings, []);
    assert.deepEqual(kinds(run(2, items)), ['DOUBLE_POSTING/HUMAN_APPROVAL']);
  }
  // Items of the corrected settlement are matched in either rule set: they are not reported as unknown transfers.
  assert.equal(run(2, [{...own, status: 'REVERTED'}, {...second, status: 'FINAL'}]).summary.UNKNOWN_EXTERNAL_TX, 0);
  // A statement of another provider does not cover the settlement.
  assert.deepEqual(run(2, [{...own, status: 'FINAL'}, {...second, status: 'FINAL'}], 'mock-escrow-other').findings, []);
});

test('ledger reversal: a new negating entry; never twice, never of a reversal, never into a negative balance', () => {
  const L = new Ledger(), tx = new Tx();
  L.transfer(tx, {at: 't', ref: 'r', memo: 'mint', from: 'SIM-ISSUER:SIM-USDC', to: 'A', instrument: 'SIM-USDC', amount: 10n});
  const e = L.transfer(tx, {at: 't', ref: 'r', memo: 'pay', from: 'A', to: 'B', instrument: 'SIM-USDC', amount: 7n, kind: 'SETTLEMENT', external_ref: 'p|x'});
  const original = structuredClone(e);
  const r = L.reverse(tx, e.id, {at: 't2', ref: 'r', memo: 'correction'});
  assert.deepEqual(L.entries[e.id - 1], original);
  assert.deepEqual([r.kind, r.reverses, L.balance('A', 'SIM-USDC'), L.balance('B', 'SIM-USDC')], ['REVERSAL', e.id, 10n, 0n]);
  assert.equal(codeOf(() => L.reverse(tx, e.id, {at: 't3', ref: 'r', memo: 'again'})), 'LEDGER_ENTRY_ALREADY_REVERSED');
  assert.equal(codeOf(() => L.reverse(tx, r.id, {at: 't3', ref: 'r', memo: 'reverse the reversal'})), 'LEDGER_REVERSAL_OF_REVERSAL');
  assert.equal(codeOf(() => L.reverse(tx, 99, {at: 't3', ref: 'r', memo: 'missing'})), 'LEDGER_ENTRY_NOT_FOUND');
  const moved = L.transfer(tx, {at: 't', ref: 'r', memo: 'pay', from: 'A', to: 'B', instrument: 'SIM-USDC', amount: 5n});
  L.transfer(tx, {at: 't', ref: 'r', memo: 'onward', from: 'B', to: 'C', instrument: 'SIM-USDC', amount: 5n});
  assert.equal(codeOf(() => L.reverse(tx, moved.id, {at: 't3', ref: 'r', memo: 'too late'})), 'INSUFFICIENT_BALANCE');
  assert.equal(codeOf(() => L.post(tx, {at: 't', ref: 'r', memo: 'x', kind: 'MAGIC', postings: [{account: 'A', instrument: 'SIM-USDC', amount: -1n}, {account: 'B', instrument: 'SIM-USDC', amount: 1n}]})), 'INTERNAL_LEDGER_KIND');
  assert.equal(L.trialBalance().balanced, true);
  tx.rollback();
  assert.equal(L.entries.length, 0);
});

test('free-text guard: only unconstrained strings are checked; e-mail, long numbers and postal codes are found', () => {
  const schema = {type: 'object', properties: {note: {type: 'string'}, id: {type: 'string', pattern: '^[0-9]+$'}, kind: {type: 'string', enum: ['a@b.co']},
    items: {type: 'array', items: {type: 'object', properties: {text: {type: 'string'}}}}}};
  assert.equal(freeTextPersonalData(schema, {note: 'Synthetic note for 2026', id: '01234567890123'}), null);
  assert.equal(freeTextPersonalData(schema, {kind: 'a@b.co'}), null);
  assert.equal(freeTextPersonalData(schema, {note: 'mail someone@example.org'}), 'payload.note:EMAIL');
  assert.equal(freeTextPersonalData(schema, {note: '電話 090-1234-5678'}), 'payload.note:DIGIT_RUN');
  assert.equal(freeTextPersonalData(schema, {note: '〒100-0001'}), 'payload.note:POSTAL_CODE');
  assert.equal(freeTextPersonalData(schema, {note: '住所 100-0001 合成'}), 'payload.note:POSTAL_CODE');
  assert.equal(freeTextPersonalData(schema, {items: [{text: 'ok'}, {text: 'x@y.jp'}]}), 'payload.items[1].text:EMAIL');
});
