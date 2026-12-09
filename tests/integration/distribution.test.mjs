// P82: producer distribution through MarketService — ledger integration, the ten revocation and
// correction scenarios, payouts on the simulated rails, and invariants after every step.
import test from 'node:test';
import assert from 'node:assert/strict';
import {newMarket, A, codeOf, successorOf, setupDistribution, REASON, fixtures} from '../helpers.mjs';
import {ACCOUNTS} from '../../packages/ledger-engine/ledger.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';

const Y = 10n ** 18n;                                   // SIM-JPYC minor units per yen (1:1 research assumption)
const ok = market => { const inv = market.invariants(); assert.equal(inv.ok, true, JSON.stringify(inv.problems.slice(0, 8))); return inv; };
const sellJpyc = (m, asset = 'AST-000001', qty = '20', price = '2100') => m.ex(A.seller, 'PLACE_ORDER', {asset_id: asset, side: 'SELL', currency: 'SIM-JPYC', price, quantity: qty});
const buyJpyc = (m, asset = 'AST-000001', qty = '10', price = '2100', who = A.buyer) => m.ex(who, 'PLACE_ORDER', {asset_id: asset, side: 'BUY', currency: 'SIM-JPYC', price, quantity: qty});
const allocsOf = (market, runId) => market.s.runs.get(runId).allocation_ids.map(id => market.s.allocations.get(id));
const runOf = (market, stlId) => market.s.runs.get(market.s.runBySettlement.get(stlId));
const statuses = (market, runId) => allocsOf(market, runId).map(a => a.status);
const resumeAsset1 = m => {
  m.importPackage(successorOf('NFTM-CLM-0001', 'NAFT-SYNTHETIC@1').envelope);
  const req = [...m.market.s.reverifications.values()].find(r => r.asset_id === 'AST-000001' && r.status === 'OPEN');
  return m.ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'RESUME', reason: REASON + ' Successor package verified.'});
};
/** Distribution state for crash/replay equality and "nothing changed" checks. */
export function distributionFingerprint(market) {
  const s = market.s, m = map => [...map.entries()];
  return hashObject(JSON.parse(JSON.stringify({producers: m(s.producers), policies: m(s.policies), runs: m(s.runs), allocations: m(s.allocations), payouts: m(s.payouts), adjustments: m(s.adjustments),
    clawbacks: m(s.clawbacks), failure: s.payoutFailure, balances: m(s.ledger.balances)}, (k, v) => typeof v === 'bigint' ? v.toString() : v)));
}

test('settled trade -> run in the same transaction: exact amounts, conservation, pinned policy and evidence', () => {
  const m = newMarket(), {market} = m, {refs, policy_id} = setupDistribution(m);
  sellJpyc(m);
  const before = market.s.ledger.balance(ACCOUNTS.available('T-FARM'), 'SIM-JPYC');
  const trade = buyJpyc(m).trades[0], run = runOf(market, trade.settlement_id);
  // 10 x 2,100 = 21,000; seller fee 30 bps = 63; receipt 20,937; MRV 3% 628, coop 2% 418, holdback 5% 1,046; pool 18,845
  assert.deepEqual([run.gross, run.market_fee, run.seller_receipt, run.mrv_cost, run.coop_fee, run.holdback, run.rounding_residual, run.producer_pool].map(x => x / Y),
    [21000n, 63n, 20937n, 628n, 418n, 1046n, 0n, 18845n]);
  // 50/30/20 of 18,845: quotas 9,422.5 / 5,653.5 / 3,769 -> the one leftover yen goes to the tie with the smaller ref (A)
  assert.deepEqual(allocsOf(market, run.run_id).map(a => [a.producer_ref, a.amount / Y]), [[refs[0], 9423n], [refs[1], 5653n], [refs[2], 3769n]]);
  assert.equal(run.policy_id, policy_id); assert.equal(run.policy_hash, market.s.policies.get(policy_id).policy_hash);
  assert.equal(run.evidence_package_hash, market.s.trades.get(trade.trade_id).evidence_package_hash);
  // The cooperative keeps nothing of the receipt outside the distribution accounts.
  assert.equal(market.s.ledger.balance(ACCOUNTS.available('T-FARM'), 'SIM-JPYC'), before);
  assert.equal(market.s.ledger.balance(ACCOUNTS.producer(refs[0], 'ACCRUED'), 'SIM-JPYC'), 9423n * Y);
  // A resale by the buyer is not a producer distribution.
  m.ex(A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2000', quantity: '2'});   // below the cooperative's ask
  const resale = buyJpyc(m, 'AST-000001', '2', '2000', A.buyer2).trades[0];
  assert.equal(market.s.trades.get(resale.trade_id).seller_tenant, 'T-FOOD');
  assert.equal(market.s.settlements.get(resale.settlement_id).status, 'SETTLED');
  assert.equal(market.s.runBySettlement.has(resale.settlement_id), false);
  ok(market);
});

test('policy rules: separate approver, known producers only, no synthetic-marker-less names, no self-service across tenants', () => {
  const m = newMarket(), {market, ex} = m;
  assert.equal(codeOf(() => ex(A.coop, 'REGISTER_PRODUCER', {display_name: '田中 太郎'})), 'INVALID_INPUT:payload.display_name:PATTERN');
  assert.equal(codeOf(() => ex(A.coop, 'REGISTER_PRODUCER', {display_name: '合成 090-1234-5678'})), 'PRODUCER_PERSONAL_DATA_SUSPECTED');
  assert.equal(codeOf(() => ex(A.coop, 'REGISTER_PRODUCER', {display_name: '合成 a@example.org'})), 'INVALID_INPUT:payload.display_name:PATTERN');
  assert.equal(codeOf(() => ex(A.coop, 'REGISTER_PRODUCER', {display_name: '合成 生産者', account_tenant: 'T-FOOD'})), 'ACCOUNT_TENANT_NOT_A_PRODUCER_TENANT');
  const {refs} = setupDistribution(m, {approve: false});
  const draft = [...market.s.policies.values()][0];
  assert.equal(codeOf(() => ex(A.coop, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: draft.policy_id, reason: REASON})), 'APPROVER_MUST_DIFFER_FROM_CREATOR');
  assert.equal(codeOf(() => ex(A.seller, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: draft.policy_id, reason: REASON})), 'ROLE_BLOCKED');
  const otherCoop = {user_id: 'u-other-coop', tenant_id: 'T-FOOD', roles: ['COOP_ADMIN']};
  assert.equal(codeOf(() => ex(otherCoop, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: draft.policy_id, reason: REASON})), 'POLICY_NOT_FOUND');
  assert.equal(codeOf(() => ex(otherCoop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001'], deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0}, shares: [{producer_ref: refs[0], bps: 10000}], hold_period_days: 0, value_date_rule: 'T0'})), 'ASSET_NOT_FOUND');
  assert.equal(codeOf(() => ex(A.coop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001'], deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0}, shares: [{producer_ref: 'PRD-999999', bps: 10000}], hold_period_days: 0, value_date_rule: 'T0'})), 'UNKNOWN_PRODUCER:PRD-999999');
  assert.equal(codeOf(() => ex(A.coop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001'], deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0}, shares: [{producer_ref: refs[0], bps: 6000}, {producer_ref: refs[1], bps: 3000}], hold_period_days: 0, value_date_rule: 'T0'})), 'POLICY_SHARES_MUST_SUM_TO_10000_BPS');
  assert.equal(codeOf(() => ex(A.coop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001'], deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0}, shares: [{producer_ref: refs[0], bps: 10000}], hold_period_days: 0, value_date_rule: 'T0', payout_rails: {'SIM-USDC': 'SIM-ZENGIN-TRANSFER'}})), 'RAIL_CURRENCY_MISMATCH');
  ex(A.approver, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: draft.policy_id, reason: REASON});
  const membership = market.s.policies.get(draft.policy_id).membership;
  assert.deepEqual(membership.map(x => x.basis), ['FIELD_REF_IN_ASSET_EVIDENCE', 'DECLARED_BY_SELLER_ONLY', 'DECLARED_BY_SELLER_ONLY'], 'evidence confirms membership only; weights stay declared');
  // A second lineage cannot cover the same asset.
  const second = ex(A.coop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001'], deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0}, shares: [{producer_ref: refs[0], bps: 10000}], hold_period_days: 0, value_date_rule: 'T0'}).policy;
  assert.equal(codeOf(() => ex(A.approver, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: second.policy_id, reason: REASON})), 'ASSET_ALREADY_HAS_ACTIVE_POLICY:AST-000001');
  ok(market);
});

test('scenario 1: revocation before settlement — no distribution is ever created from unsettled funds', () => {
  const m = newMarket(), {market, ex} = m;
  setupDistribution(m); sellJpyc(m);
  ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-JPYC', count: 1});
  const t = buyJpyc(m).trades[0];
  assert.equal(market.s.settlements.get(t.settlement_id).status, 'FAILED_RETRYABLE');
  m.ingest(m.event(1));
  assert.equal(market.s.settlements.get(t.settlement_id).status, 'ON_HOLD');
  assert.equal(market.s.runs.size, 0);
  ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: t.settlement_id, action: 'UNWIND', reason: REASON});
  assert.equal(market.s.runs.size, 0);
  assert.equal(codeOf(() => ex(A.coop, 'DISTRIBUTE_SETTLEMENT', {settlement_id: t.settlement_id})), 'SETTLEMENT_NOT_SETTLED');
  ok(market);
});

test('scenario 2 + 5: settled before the policy, revoked, distributed while suspended (frozen at creation), resumed with the successor', () => {
  const m = newMarket(), {market, ex} = m;
  sellJpyc(m);
  const t = buyJpyc(m).trades[0];
  assert.equal(market.s.runs.size, 0, 'no policy yet');
  const {refs} = setupDistribution(m);
  m.ingest(m.event(1));
  const run = ex(A.coop, 'DISTRIBUTE_SETTLEMENT', {settlement_id: t.settlement_id}).run;
  assert.equal(run.status, 'FROZEN');
  assert.deepEqual(statuses(market, run.run_id), ['FROZEN', 'FROZEN', 'FROZEN']);
  assert.equal(market.s.ledger.balance(ACCOUNTS.producer(refs[0], 'FROZEN'), 'SIM-JPYC'), 9423n * Y);
  assert.equal(codeOf(() => ex(A.coop, 'DISTRIBUTE_SETTLEMENT', {settlement_id: t.settlement_id})), 'SETTLEMENT_ALREADY_DISTRIBUTED');
  const prep = ex(A.coop, 'PREPARE_PAYOUTS', {});
  assert.equal(prep.created.length, 0, 'frozen allocations are never instructed');
  ok(market);
  resumeAsset1(m);
  assert.deepEqual(statuses(market, run.run_id), ['ACCRUED', 'ACCRUED', 'ACCRUED']);
  assert.equal(market.s.runs.get(run.run_id).holdback_state, 'HELD');
  assert.equal(market.s.ledger.balance(ACCOUNTS.producer(refs[0], 'FROZEN'), 'SIM-JPYC'), 0n);
  assert.equal(allocsOf(market, run.run_id)[0].freeze_periods[0].to !== null, true);
  ok(market);
});

test('scenario 3 + 11: revocation while a payout is scheduled holds only that asset; another asset keeps paying out', () => {
  const m = newMarket(), {market, ex} = m;
  const {refs} = setupDistribution(m);
  sellJpyc(m);
  const r1 = runOf(market, buyJpyc(m).trades[0].settlement_id);
  const r3 = runOf(market, buyJpyc(m, 'AST-000003', '5', '2800').trades[0].settlement_id);
  const prep = ex(A.coop, 'PREPARE_PAYOUTS', {});
  assert.equal(prep.created.length, 6, 'per producer and per asset');
  assert.ok(prep.created.every(p => p.status === 'SCHEDULED' && p.value_date === '2026-11-30' && p.rail === 'SIM-ZENGIN-TRANSFER'));
  const evt = m.ingest(m.event(1));
  assert.deepEqual(evt.affected_assets, ['AST-000001']);
  assert.equal(evt.frozen_distributions[0].held_payouts.length, 3);
  assert.deepEqual(statuses(market, r1.run_id), ['FROZEN', 'FROZEN', 'FROZEN']);
  assert.deepEqual(statuses(market, r3.run_id), ['RELEASABLE', 'RELEASABLE', 'RELEASABLE']);
  const exec = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {});
  assert.equal(exec.results.length, 3, 'only the unrelated asset executes');
  assert.ok(exec.results.every(r => r.status === 'SENT_AWAITING_ARRIVAL'));
  for (const r of exec.results) ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: r.payout_id});
  assert.deepEqual(statuses(market, r3.run_id), ['RELEASED', 'RELEASED', 'RELEASED']);
  assert.equal(market.s.ledger.balance(ACCOUNTS.producer(refs[1], 'PAID'), 'SIM-JPYC') > 0n, true);
  // New trades on unrelated assets keep working during the suspension.
  assert.equal(buyJpyc(m, 'AST-000003', '1', '2800', A.buyer2).trades.length, 1);
  ok(market);
  resumeAsset1(m);
  const held = [...market.s.payouts.values()].filter(p => p.asset_id === 'AST-000001');
  assert.ok(held.every(p => p.status === 'SCHEDULED'));
  for (const r of ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results) ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: r.payout_id});
  assert.deepEqual(statuses(market, r1.run_id), ['RELEASED', 'RELEASED', 'RELEASED']);
  ok(market);
});

test('scenario 4 + 7: revocation after payout leaves paid records untouched; delisting records an adjustment and simulated recovery claims', () => {
  const m = newMarket(), {market, ex} = m;
  const {refs} = setupDistribution(m, {payout_rails: {'SIM-JPYC': 'SIM-JPYC'}});      // immediate simulated token rail
  sellJpyc(m);
  const run = runOf(market, buyJpyc(m).trades[0].settlement_id);
  ex(A.coop, 'PREPARE_PAYOUTS', {});
  const exec = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {});
  assert.ok(exec.results.every(r => r.status === 'PAID'));
  const sealed = allocsOf(market, run.run_id).map(a => a.sealed_hash);
  const evt = m.ingest(m.event(1));
  assert.equal(evt.frozen_distributions.length, 1, 'the run is marked frozen (holdback), paid allocations stay paid');
  assert.deepEqual(statuses(market, run.run_id), ['RELEASED', 'RELEASED', 'RELEASED']);
  assert.deepEqual(allocsOf(market, run.run_id).map(a => a.sealed_hash), sealed);
  assert.equal(market.s.runs.get(run.run_id).holdback_state, 'FROZEN');
  ok(market);
  const req = [...market.s.reverifications.values()].find(r => r.asset_id === 'AST-000001' && r.status === 'OPEN');
  ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'DELIST', reason: REASON + ' Evidence withdrawn.'});
  assert.ok([...market.s.alerts.values()].some(a => a.kind === 'DISTRIBUTION_ADJUSTMENT_REQUIRED'));
  const auditBefore = market.s.audit.entries.length;
  const adj = ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: run.run_id, kind: 'DELIST_REVERSAL', reason: REASON + ' Delisted after payout.'}).adjustment;
  assert.equal(adj.clawback_ids.length, 3);
  assert.equal(adj.holdback_reversed, '1046.85', 'the SIM-JPYC rail pays in its own 18-decimal unit: no whole-yen rounding');
  assert.deepEqual(allocsOf(market, run.run_id).map(a => a.sealed_hash), sealed, 'paid allocations are never rewritten');
  assert.equal(market.s.ledger.balance(ACCOUNTS.dist('T-FARM', 'ADJUSTMENT_RESERVE'), 'SIM-JPYC'), 104685n * 10n ** 16n);
  assert.ok([...market.s.clawbacks.values()].every(c => c.status === 'RECORDED_SIMULATED_NOT_COLLECTED'));
  assert.equal(market.s.audit.entries.length, auditBefore + 1, 'one new audit entry; history before it unchanged');
  assert.equal(market.s.audit.verify().status, 'VALID');
  assert.equal(codeOf(() => ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: run.run_id, kind: 'DELIST_REVERSAL', reason: REASON + ' second attempt'})), 'RUN_ALREADY_ADJUSTED');
  ok(market);
  void refs;
});

test('scenario 7 (unpaid): delisting moves frozen, unpaid allocations and the holdback to the adjustment reserve; held payouts are cancelled', () => {
  const m = newMarket(), {market, ex} = m;
  setupDistribution(m);
  sellJpyc(m);
  const run = runOf(market, buyJpyc(m).trades[0].settlement_id);
  ex(A.coop, 'PREPARE_PAYOUTS', {});
  m.ingest(m.event(1));
  assert.equal(codeOf(() => ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: run.run_id, kind: 'DELIST_REVERSAL', reason: REASON + ' too early'})), 'ASSET_NOT_DELISTED');
  const req = [...market.s.reverifications.values()].find(r => r.asset_id === 'AST-000001' && r.status === 'OPEN');
  ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'DELIST', reason: REASON + ' Evidence withdrawn.'});
  const adj = ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: run.run_id, kind: 'DELIST_REVERSAL', reason: REASON + ' Delisted before payout.'}).adjustment;
  assert.equal(adj.cancelled_payouts.length, 3);
  assert.equal(adj.reversed_amount, '18845');
  assert.deepEqual(statuses(market, run.run_id), ['ADJUSTED', 'ADJUSTED', 'ADJUSTED']);
  assert.equal(market.s.ledger.balance(ACCOUNTS.dist('T-FARM', 'ADJUSTMENT_RESERVE'), 'SIM-JPYC'), (18845n + 1046n) * Y);
  assert.ok([...market.s.payouts.values()].every(p => p.status === 'CANCELLED'));
  ok(market);
});

test('scenario 6: policy correction — unpaid allocations re-split, paid ones kept with a recovery claim; refused when the holdback cannot cover it', () => {
  const m = newMarket(), {market, ex} = m;
  const {refs, policy_id} = setupDistribution(m);
  sellJpyc(m);
  const run = runOf(market, buyJpyc(m).trades[0].settlement_id);
  const created = ex(A.coop, 'PREPARE_PAYOUTS', {}).created;
  for (const p of created.filter(p => p.producer_ref !== refs[2])) ex(A.coop, 'RETURN_PAYOUT', {payout_id: p.payout_id, reason: REASON});
  for (const r of ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results) ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: r.payout_id});   // only C (3,769) is paid
  assert.equal(codeOf(() => ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: run.run_id, kind: 'POLICY_CORRECTION', policy_id, reason: REASON + ' same version'})), 'CORRECTION_POLICY_NOT_A_NEWER_ACTIVE_VERSION');
  const create = shares => ex(A.coop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001', 'AST-000003', 'AST-000004'], deductions: {mrv_cost_bps: 300, coop_fee_bps: 200, holdback_bps: 500},
    shares: refs.map((r, i) => ({producer_ref: r, bps: shares[i]})), hold_period_days: 0, value_date_rule: 'T0', supersedes_policy_id: market.s.policyByAsset.get('AST-000001')}).policy;
  // v2: C would get 10% = 1,884.5 -> 1,885; C was paid 3,769 -> claim 1,884 <= holdback 1,046? No: refused.
  const v2 = create([4500, 4500, 1000]);
  ex(A.approver, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: v2.policy_id, reason: REASON});
  const before = JSON.stringify([...market.s.allocations.entries()], (k, v) => typeof v === 'bigint' ? v.toString() : v);
  assert.equal(codeOf(() => ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: run.run_id, kind: 'POLICY_CORRECTION', policy_id: v2.policy_id, reason: REASON + ' Shares corrected by the members.'})), 'CORRECTION_SHORTFALL_EXCEEDS_HOLDBACK');
  assert.equal(JSON.stringify([...market.s.allocations.entries()], (k, v) => typeof v === 'bigint' ? v.toString() : v), before, 'refused: nothing changed');
  // v3: C 15% = 2,826.75 -> claim 3,769 - 2,827 = 942 <= 1,046: accepted.
  const v3 = create([4500, 4000, 1500]);
  ex(A.approver, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: v3.policy_id, reason: REASON});
  const adj = ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: run.run_id, kind: 'POLICY_CORRECTION', policy_id: v3.policy_id, reason: REASON + ' Shares corrected by the members.'}).adjustment;
  const deltas = Object.fromEntries(adj.deltas.map(d => [d.producer_ref, [d.after, d.paid, d.new_unpaid, d.recovery_claim].map(x => BigInt(x) / Y)]));
  // 18,845 x 45/40/15 = 8,480.25 / 7,538 / 2,826.75 -> floors 8,480 + 7,538 + 2,826 = 18,844; +1 to C (.75)
  assert.deepEqual(deltas[refs[0]], [8480n, 0n, 8480n, 0n]);
  assert.deepEqual(deltas[refs[1]], [7538n, 0n, 7538n, 0n]);
  assert.deepEqual(deltas[refs[2]], [2827n, 3769n, 0n, 942n]);
  assert.equal(adj.holdback_used, '942');
  assert.equal(market.s.policies.get(policy_id).status, 'SUPERSEDED');
  assert.equal(market.s.runs.get(run.run_id).holdback_remaining, (1046n - 942n) * Y);
  const kinds = allocsOf(market, run.run_id).map(a => [a.kind, a.status]);
  assert.deepEqual(kinds, [['PRIMARY', 'ADJUSTED'], ['PRIMARY', 'ADJUSTED'], ['PRIMARY', 'RELEASED'], ['CORRECTION', 'ACCRUED'], ['CORRECTION', 'ACCRUED']]);
  assert.ok(allocsOf(market, run.run_id).filter(a => a.kind === 'CORRECTION').every(a => a.policy_id === v3.policy_id && a.source_adjustment_id === adj.adjustment_id));
  assert.equal(allocsOf(market, run.run_id)[0].policy_id, policy_id, 'original allocations keep their pinned version');
  ok(market);
});

test('scenario 8: a duplicate event or a resent command changes nothing', () => {
  const m = newMarket(), {market, ex} = m;
  setupDistribution(m); sellJpyc(m); buyJpyc(m);
  const prep = m.ex(A.coop, 'PREPARE_PAYOUTS', {}, 'same-key-prepare-0001');
  const again = m.ex(A.coop, 'PREPARE_PAYOUTS', {}, 'same-key-prepare-0001');
  assert.equal(again.idempotent_replay, true);
  assert.deepEqual(again.created.map(p => p.payout_id), prep.created.map(p => p.payout_id));
  assert.equal(ex(A.coop, 'PREPARE_PAYOUTS', {}).created.length, 0, 'a new key finds nothing left to instruct');
  const body = m.event(1);
  m.ingest(body);
  const fp = distributionFingerprint(market), audit = market.s.audit.entries.length;
  assert.equal(m.ingest(body).status, 'DUPLICATE_EVENT_IGNORED');
  // Same sequence under a new event id: refused as a sequence conflict, nothing frozen twice.
  assert.equal(codeOf(() => m.ingest(Object.assign({}, body, {event_id: body.event_id + '-resent'}))), 'EVENT_SEQUENCE_CONFLICT');
  assert.equal(distributionFingerprint(market), fp);
  assert.equal(market.s.audit.entries.length, audit + 2, 'the duplicate and the refusal are audited; nothing else changes');
  ok(market);
});

test('scenario 9: revocation versus payout execution, in both orders', () => {
  // Order A: revocation first — the scheduled payout is held and never executes.
  {
    const m = newMarket(), {market, ex} = m;
    setupDistribution(m); sellJpyc(m); buyJpyc(m);
    ex(A.coop, 'PREPARE_PAYOUTS', {});
    m.ingest(m.event(1));
    assert.deepEqual(ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results, []);
    assert.ok([...market.s.payouts.values()].every(p => p.status === 'HELD' && p.executed_at_ms === null));
    ok(market);
  }
  // Order B: execution first — the transfer is in flight; the freeze records it and a recall (組戻し) returns the funds to the frozen bucket.
  {
    const m = newMarket(), {market, ex} = m;
    const {refs} = setupDistribution(m); sellJpyc(m); buyJpyc(m);
    ex(A.coop, 'PREPARE_PAYOUTS', {});
    const sent = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results;
    assert.ok(sent.every(r => r.status === 'SENT_AWAITING_ARRIVAL'));
    const evt = m.ingest(m.event(1));
    assert.equal(evt.frozen_distributions[0].payouts_in_flight.length, 3);
    assert.ok([...market.s.alerts.values()].some(a => a.kind === 'PAYOUT_IN_FLIGHT_AT_FREEZE'));
    const [p1, p2] = sent.map(r => r.payout_id);
    ex(A.coop, 'RETURN_PAYOUT', {payout_id: p1, reason: REASON + ' recall'});
    assert.equal(market.s.payouts.get(p1).status, 'RETURNED');
    const a1 = market.s.allocations.get(market.s.payouts.get(p1).allocation_ids[0]);
    assert.equal(a1.status, 'FROZEN'); assert.equal(a1.payout_id, null);
    assert.equal(market.s.ledger.balance(ACCOUNTS.producer(a1.producer_ref, 'FROZEN'), 'SIM-JPYC'), a1.amount);
    // The other transfer arrives: the arrival is a fact and is recorded; it was sent before the freeze.
    ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: p2});
    assert.equal(market.s.payouts.get(p2).status, 'PAID');
    assert.equal(market.s.allocations.get(market.s.payouts.get(p2).allocation_ids[0]).status, 'RELEASED');
    ok(market);
    void refs;
  }
});

test('payout rails: T+0 / T+1, cutoff, weekends and the year-end closure, retries, pricing halt and 組戻し', () => {
  const m = newMarket(), {market, ex, clock} = m;
  setupDistribution(m, {value_date_rule: 'T1'}); sellJpyc(m, 'AST-000001', '40');
  const jst = (date, hhmm) => Date.parse(date + 'T' + hhmm + ':00+09:00');
  const prepAt = (when) => { clock.now = when; buyJpyc(m, 'AST-000001', '1'); return ex(A.coop, 'PREPARE_PAYOUTS', {}).created; };
  // Mon 09:00 JST, T+1 -> Tue
  assert.ok(prepAt(jst('2026-11-30', '09:00')).every(p => p.value_date === '2026-12-01'));
  // Fri 15:00 JST (at the cutoff) -> next business day Mon, T+1 -> Tue
  ex(A.admin, 'SET_FX', {rate: '150.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  for (const c of ['SIM-USDC', 'SIM-JPYC', 'SIM-JPY']) ex(A.admin, 'SET_PEG', {currency: c, value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  assert.ok(prepAt(jst('2026-12-04', '15:00')).every(p => p.value_date === '2026-12-08'));
  // Wed 2026-12-30 16:00 JST: 12-31, 1-1, 1-2 (Sat), 1-3 (Sun) closed -> base Mon 2027-01-04, T+1 -> 2027-01-05
  clock.now = jst('2026-12-30', '10:00');
  ex(A.admin, 'SET_FX', {rate: '150.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  for (const c of ['SIM-USDC', 'SIM-JPYC', 'SIM-JPY']) ex(A.admin, 'SET_PEG', {currency: c, value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  const yearEnd = prepAt(jst('2026-12-30', '16:00'));
  assert.ok(yearEnd.every(p => p.value_date === '2027-01-05'));
  // Not due before the value date.
  clock.now = jst('2027-01-04', '10:00');
  ex(A.admin, 'SET_FX', {rate: '150.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  for (const c of ['SIM-USDC', 'SIM-JPYC', 'SIM-JPY']) ex(A.admin, 'SET_PEG', {currency: c, value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  const due = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results.map(r => r.payout_id);
  assert.ok(yearEnd.every(p => !due.includes(p.payout_id)));
  // Retry: one injected failure, then success. Pricing halt (SIM-JPYC paid as yen needs a valid 1:1 assumption).
  clock.now = jst('2027-01-05', '10:00');
  ex(A.admin, 'SET_FX', {rate: '150.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  ex(A.admin, 'SET_PEG', {currency: 'SIM-JPYC', value: '0.98', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  const halted = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results.filter(r => yearEnd.some(p => p.payout_id === r.payout_id));
  assert.ok(halted.every(r => r.status === 'FAILED_RETRYABLE' && r.error_class === 'PRICING_HALTED'));
  ex(A.admin, 'SET_PEG', {currency: 'SIM-JPYC', value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 7 * 86400000, confidence: 'LOW'});
  ex(A.admin, 'SET_PAYOUT_FAILURE', {rail: 'SIM-ZENGIN-TRANSFER', count: 1});
  const retry = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results;
  assert.equal(retry.filter(r => r.error_class === 'SIMULATED_FAILURE_INJECTED').length, 1);
  const second = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results;
  assert.equal(second.length, 1, 'only the failed one is retried');
  const sent = retry.concat(second).filter(r => r.status === 'SENT_AWAITING_ARRIVAL' && yearEnd.some(p => p.payout_id === r.payout_id));
  assert.equal(sent.length, 3);
  // 組戻し of one sent transfer: funds back to RELEASABLE; a new instruction can be made.
  const back = sent[0].payout_id, ref = market.s.payouts.get(back).producer_ref;
  ex(A.coop, 'RETURN_PAYOUT', {payout_id: back, reason: REASON + ' wrong destination (simulated)'});
  assert.equal(market.s.payouts.get(back).status, 'RETURNED');
  assert.equal(codeOf(() => ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: back})), 'PAYOUT_NOT_AWAITING_ARRIVAL');
  const again = ex(A.coop, 'PREPARE_PAYOUTS', {}).created;
  assert.ok(again.some(p => p.producer_ref === ref));
  for (const r of sent.slice(1)) ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: r.payout_id});
  assert.equal(codeOf(() => ex(A.coop, 'RETURN_PAYOUT', {payout_id: sent[1].payout_id, reason: REASON + ' too late'})), 'PAYOUT_NOT_RETURNABLE');
  // Outside the calendar: fail closed.
  clock.now = jst('2028-01-04', '10:00');
  assert.equal(codeOf(() => ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {})), 'CALENDAR_OUT_OF_RANGE');
  ok(market);
});

test('holdback release follows the pinned policy; SIM-JPY trades pay out on the immediate yen ledger', () => {
  const m = newMarket(), {market, ex} = m;
  const {refs} = setupDistribution(m, {payout_rails: {'SIM-JPY': 'SIM-JPY-LEDGER'}});
  ex(A.admin, 'MINT_SIM_FUNDS', {tenant_id: 'T-FOOD', currency: 'SIM-JPY', amount: '1000000'});
  ex(A.seller, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPY', price: '1700', quantity: '10'});
  const t = ex(A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPY', price: '1700', quantity: '10'}).trades[0];
  const run = runOf(market, t.settlement_id);
  // 17,000; fee 51; receipt 16,949; MRV 508, coop 338, holdback 847; pool 15,256
  assert.deepEqual([run.seller_receipt, run.mrv_cost, run.coop_fee, run.holdback, run.producer_pool], [16949n, 508n, 338n, 847n, 15256n]);
  const rel = ex(A.coop, 'RELEASE_HOLDBACK', {run_id: run.run_id, reason: REASON});
  assert.equal(rel.released, '847');
  assert.deepEqual(allocsOf(market, run.run_id).filter(a => a.kind === 'HOLDBACK_RELEASE').map(a => a.amount), [424n, 254n, 169n]);
  assert.equal(codeOf(() => ex(A.coop, 'RELEASE_HOLDBACK', {run_id: run.run_id, reason: REASON})), 'HOLDBACK_NOT_RELEASABLE');
  ex(A.coop, 'PREPARE_PAYOUTS', {currency: 'SIM-JPY'});
  const res = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results;
  assert.ok(res.length === 3 && res.every(r => r.status === 'PAID'));
  assert.equal(market.s.ledger.balance(ACCOUNTS.producer(refs[0], 'PAID'), 'SIM-JPY'), 7628n + 424n);
  ok(market);
});

test('statements: a producer sees only their own; other producers and other cooperatives get the same 404 as a missing id', () => {
  const m = newMarket(), {market} = m;
  const {refs} = setupDistribution(m); sellJpyc(m); buyJpyc(m);
  m.ingest(m.event(1));
  const mine = market.myStatements(A.prodA);
  assert.equal(mine.length, 1);
  const st = mine[0];
  assert.equal(st.producer.producer_ref, refs[0]);
  assert.ok(st.lines.every(l => l.producer_ref === refs[0]));
  assert.equal(st.lines[0].status, 'FROZEN');
  assert.equal(st.lines[0].hold.reasons[0].event_type, 'EVIDENCE_REVOKED');
  assert.ok(st.lines[0].hold.reverification.length >= 1);
  assert.equal(st.totals['SIM-JPYC'].frozen.amount, '9423');
  assert.equal(st.certification_status, 'NOT_CERTIFIED'); assert.equal(st.tax_document, false);
  assert.match(st.statement_hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(st).includes(refs[1]), false, 'no other producer appears in A’s statement');
  assert.equal(codeOf(() => market.statement(refs[1], A.prodA)), 'PRODUCER_NOT_FOUND');
  assert.equal(codeOf(() => market.statement('PRD-999999', A.prodA)), 'PRODUCER_NOT_FOUND');
  assert.equal(codeOf(() => market.statement(refs[0], {user_id: 'x', tenant_id: 'T-FOOD', roles: ['COOP_ADMIN']})), 'PRODUCER_NOT_FOUND');
  assert.equal(codeOf(() => market.statement(refs[0], A.buyer)), 'PRODUCER_NOT_FOUND');
  assert.equal(market.statement(refs[0], A.coop).producer.producer_ref, refs[0]);
  assert.equal(codeOf(() => market.getRun(market.s.runs.keys().next().value, {user_id: 'x', tenant_id: 'T-FOOD', roles: ['COOP_ADMIN']})), 'RUN_NOT_FOUND');
  assert.deepEqual(market.listRuns({user_id: 'x', tenant_id: 'T-FOOD', roles: ['COOP_ADMIN']}), []);
  const frozen = market.frozenAllocations();
  assert.equal(frozen.length, 1);
  assert.deepEqual(frozen[0].affected_producers, refs);
  assert.equal(frozen[0].unpaid_frozen['SIM-JPYC'].amount, '18845');
  ok(market);
});

test('random interleaving of trades, payouts, recalls, revocations, resumes, holdback releases and delisting keeps every invariant after every step', () => {
  const m = newMarket(), {market, ex, clock} = m;
  const {refs} = setupDistribution(m);
  for (const [asset, qty] of [['AST-000001', '60'], ['AST-000004', '0']]) if (qty !== '0') sellJpyc(m, asset, qty, '2100');
  let s = 0x5eed82, regSeq = 0;
  const rnd = k => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 16) % k; };
  const counts = {ops: 0, refused: 0, runs: 0, paid: 0, frozen_events: 0, resumes: 0, recalls: 0, adjustments: 0};
  for (let i = 0; i < 600; i++) {
    clock.now += 7 * 60 * 1000;
    if (i % 100 === 0) { ex(A.admin, 'SET_FX', {rate: '150.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 86400000, confidence: 'LOW'}); for (const c of ['SIM-USDC', 'SIM-JPYC', 'SIM-JPY']) ex(A.admin, 'SET_PEG', {currency: c, value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 86400000, confidence: 'LOW'}); }
    const r = rnd(100);
    try {
      if (r < 25) {
        const [asset, price] = [['AST-000001', '2100'], ['AST-000003', '2800']][rnd(2)];
        if (rnd(2)) m.ex(A.seller, 'PLACE_ORDER', {asset_id: asset, side: 'SELL', currency: 'SIM-JPYC', price, quantity: String(1 + rnd(3))});
        else m.ex([A.buyer, A.buyer2][rnd(2)], 'PLACE_ORDER', {asset_id: asset, side: 'BUY', currency: 'SIM-JPYC', price, quantity: String(1 + rnd(3))});
      } else if (r < 40) ex(A.coop, 'PREPARE_PAYOUTS', {});
      else if (r < 55) ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {});
      else if (r < 65) {
        const sent = [...market.s.payouts.values()].filter(p => p.status === 'SENT_AWAITING_ARRIVAL');
        if (sent.length) { const p = sent[rnd(sent.length)]; if (rnd(4)) ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: p.payout_id}); else { ex(A.coop, 'RETURN_PAYOUT', {payout_id: p.payout_id, reason: REASON}); counts.recalls++; } }
      } else if (r < 70) {
        // Rights-confirmation expiry can repeat (reconfirm, then resume), so freeze/unfreeze cycles happen many times.
        const asset = ['AST-000001', 'AST-000003'][rnd(2)];
        m.ingest({event_id: 'rand-rights-' + i, source: 'nftm-synthetic-registry', sequence: ++regSeq, type: 'OWNERSHIP_VERIFICATION_EXPIRED', reason: 'random rights window ended', subject: {asset_ids: [asset]}});
        counts.frozen_events++;
      } else if (r < 78) {
        const open = [...market.s.reverifications.values()].filter(x => x.status === 'OPEN');
        if (open.length) {
          const req = open[rnd(open.length)], asset = market.s.assets.get(req.asset_id);
          if (rnd(12) === 0 && asset.market_status !== 'DELISTED') ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'DELIST', reason: REASON});
          else {
            if (asset.legal_rights_status !== 'MOCK_RIGHTS_CONFIRMED') ex(A.seller, 'RECONFIRM_RIGHTS', {asset_id: asset.asset_id});
            ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'RESUME', reason: REASON}); counts.resumes++;
          }
        }
      } else if (r < 82) {
        const runs = [...market.s.runs.values()].filter(x => x.status === 'ACTIVE' && x.holdback_state === 'HELD');
        if (runs.length) ex(A.coop, 'RELEASE_HOLDBACK', {run_id: runs[rnd(runs.length)].run_id, reason: REASON});
      } else if (r < 86) {
        const runs = [...market.s.runs.values()].filter(x => market.s.assets.get(x.asset_id).market_status === 'DELISTED' && x.status !== 'ADJUSTED_DELISTED');
        if (runs.length) { ex(A.coop, 'ADJUST_DISTRIBUTION', {run_id: runs[0].run_id, kind: 'DELIST_REVERSAL', reason: REASON + ' random delist'}); counts.adjustments++; }
      } else if (r < 90) ex(A.admin, 'SET_PAYOUT_FAILURE', {rail: 'SIM-ZENGIN-TRANSFER', count: rnd(3)});
      else {
        const pending = [...market.s.payouts.values()].filter(p => p.status === 'SCHEDULED' || p.status === 'HELD');
        if (pending.length) ex(A.coop, 'RETURN_PAYOUT', {payout_id: pending[rnd(pending.length)].payout_id, reason: REASON});
      }
      counts.ops++;
    } catch (e) { if (!e.code) throw e; counts.refused++; }
    ok(market);
  }
  counts.runs = market.s.runs.size; counts.paid = [...market.s.payouts.values()].filter(p => p.status === 'PAID').length;
  assert.ok(counts.runs > 5 && counts.paid > 3 && counts.frozen_events > 3 && counts.resumes > 3, JSON.stringify(counts));
  void refs;
});
