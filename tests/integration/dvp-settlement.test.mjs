// Phase IV: DvP settlement inside MarketService.execute (methods A-D, notices, timeouts, reconciliation, two-person resolution).
import test from 'node:test';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal, MemoryJournal} from '../../packages/market-core/journal.mjs';
import {copyFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemorySnapshotStore} from '../../packages/market-core/snapshot.mjs';
import {SETTLEMENT_NOTICE_SOURCE, DVP_LIMITS} from '../../packages/market-core/settlement-service.mjs';
import {ACCOUNTS} from '../../packages/ledger-engine/ledger.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {TENANTS, actorOf, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {A, T0, fixtures, codeOf, successorOf} from '../helpers.mjs';

const config = {institutional: true};
const source = {user_id: SETTLEMENT_NOTICE_SOURCE, tenant_id: 'INTERNAL', roles: ['INTERNAL_EVENT_SOURCE']};
const peer = actorOf('u-risk-appeal');
const evidence = 'b'.repeat(64);
const ASSET = 'AST-000001';

async function environment({journal = new MemoryJournal(), snapshots} = {}) {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config, journal, snapshots, clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'dvp-test-' + String(++n).padStart(6, '0')});
  const propose = (method, extra = {}) => ex(A.seller, 'PROPOSE_DVP_SETTLEMENT', {asset_id: ASSET, quantity: '2', buyer_tenant: 'T-FOOD', currency: 'SIM-USDC', price: '14.2',
    method, deadline_ms: clock.now + 3600000, ...extra}).settlement;
  const accept = id => ex(A.buyer, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: id}).settlement;
  const executeDvp = st => ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: st.dvp_id, expected_context_hash: st.context_hash});
  const open = (method, extra) => { const p = propose(method, extra); const a = accept(p.dvp_id); return executeDvp(a); };
  let noticeSeq = 0;
  const notice = (exec, kind, fields = {}) => ex(source, 'INGEST_SETTLEMENT_NOTICE', {body: {notice_id: 'SYN-STN-' + String(++noticeSeq).padStart(6, '0'),
    provider_id: exec.settlement.provider_id, dvp_id: exec.settlement.dvp_id, instruction_id: exec.instruction.instruction_id, sequence: noticeSeq, kind, ...fields}});
  const final = exec => ({external_ref: 'synthetic-ref-' + exec.settlement.dvp_id, amount_minor: exec.settlement.minor.buyer_pays, quantity_atoms: exec.settlement.minor.quantity_atoms});
  const finalKind = exec => exec.settlement.method === 'ONCHAIN_LOCAL' ? {kind: 'CONFIRMED', confirmations: 2} : {kind: 'FINALIZED'};
  const settle = exec => { const f = finalKind(exec); return notice(exec, f.kind, {...final(exec), ...(f.confirmations ? {confirmations: f.confirmations} : {})}); };
  return {market, clock, journal, ex, propose, accept, executeDvp, open, notice, final, settle};
}
const bal = (m, account, instrument) => m.s.ledger.balance(account, instrument);
const statusOf = (m, id) => m.s.dvpSettlements.get(id).status;
const ok = m => { const inv = m.invariants(); assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); };
const plain = x => JSON.parse(JSON.stringify(x, (k, v) => typeof v === 'bigint' ? v.toString() + 'n' : v));
const replayed = (journal, m) => {
  const r = new MarketService({tenants: TENANTS, config, journal});
  assert.deepEqual(plain([...r.s.dvpSettlements.values()]), plain([...m.s.dvpSettlements.values()]));
  assert.deepEqual(plain([...r.s.ledger.balances]), plain([...m.s.ledger.balances]));
  assert.equal(r.journal.head, m.journal.head);
  ok(r);
  return r;
};

test('the four DvP methods settle both legs exactly once; ledger, fees and replay agree', async () => {
  const {market, journal, open, settle} = await environment();
  const units = bal(market, ACCOUNTS.available('T-FARM'), 'ASSET:' + ASSET), sellerFunds = bal(market, ACCOUNTS.available('T-FARM'), 'SIM-USDC');
  const buyerFunds = bal(market, ACCOUNTS.available('T-FOOD'), 'SIM-USDC'), fees = bal(market, ACCOUNTS.fees, 'SIM-USDC');
  let paid = 0n, received = 0n, charged = 0n, delivered = 0n;
  for (const method of ['INTERNAL_ATOMIC', 'ESCROW', 'EXTERNAL_REGISTRY', 'ONCHAIN_LOCAL']) {
    const exec = open(method);
    if (method === 'INTERNAL_ATOMIC') assert.equal(exec.settlement.status, 'SETTLED');
    else {
      assert.equal(exec.settlement.status, 'EXECUTING');
      // In flight: both legs sit in the settlement's own account, outside both parties' control.
      const flight = method === 'ESCROW' ? ACCOUNTS.dvpEscrow(exec.settlement.dvp_id) : ACCOUNTS.dvpPending(exec.settlement.dvp_id);
      assert.equal(bal(market, flight, 'SIM-USDC'), BigInt(exec.settlement.minor.buyer_pays));
      assert.equal(bal(market, flight, 'ASSET:' + ASSET), BigInt(exec.settlement.minor.quantity_atoms));
      ok(market);
      assert.equal(settle(exec).effect, 'POST_FINAL_SETTLEMENT');
    }
    const st = market.s.dvpSettlements.get(exec.settlement.dvp_id);
    assert.equal(st.status, 'SETTLED');
    assert.deepEqual(st.history.map(h => h.to), ['PENDING', 'RESERVED', 'PREPARED', 'EXECUTING', 'SETTLED']);
    paid += st.buyer_pays; received += st.seller_receives; charged += st.fees; delivered += st.quantity;
    assert.equal(market.s.ledger.entries.filter(e => e.kind === 'SETTLEMENT' && e.ref === st.dvp_id).length, 2);
  }
  assert.equal(bal(market, ACCOUNTS.available('T-FARM'), 'ASSET:' + ASSET), units - delivered);
  assert.equal(bal(market, ACCOUNTS.available('T-FOOD'), 'ASSET:' + ASSET), delivered);
  assert.equal(bal(market, ACCOUNTS.available('T-FOOD'), 'SIM-USDC'), buyerFunds - paid);
  assert.equal(bal(market, ACCOUNTS.available('T-FARM'), 'SIM-USDC'), sellerFunds + received);
  assert.equal(bal(market, ACCOUNTS.fees, 'SIM-USDC'), fees + charged);
  assert.equal(paid, received + charged);
  ok(market);
  replayed(journal, market);
});

test('every transition outside the table is refused; terminal settlements never change', async () => {
  const {market, ex, propose, accept, open, settle, notice} = await environment();
  const p = propose('ESCROW');
  // Execution before acceptance, a second acceptance, and execution with a context the operator did not review.
  assert.equal(codeOf(() => ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: p.dvp_id, expected_context_hash: 'c'.repeat(64)})), 'DVP_NOT_EXECUTABLE');
  const a = accept(p.dvp_id);
  assert.equal(codeOf(() => accept(p.dvp_id)), 'DVP_NOT_PENDING');
  assert.equal(codeOf(() => ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: p.dvp_id, expected_context_hash: 'c'.repeat(64)})), 'DVP_CONTEXT_MISMATCH');
  const exec = ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: p.dvp_id, expected_context_hash: a.context_hash});
  // The instruction exists once: no second execution, no cancellation in flight.
  assert.equal(codeOf(() => ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: p.dvp_id, expected_context_hash: a.context_hash})), 'DVP_NOT_EXECUTABLE');
  assert.equal(codeOf(() => ex(A.seller, 'CANCEL_DVP_SETTLEMENT', {dvp_id: p.dvp_id, reason: 'PARTY_WITHDREW'})), 'DVP_NOT_CANCELLABLE');
  settle(exec);
  const before = structuredClone(market.s.dvpSettlements.get(p.dvp_id));
  // A late failure notice for a settled transfer is a contradiction for people to review; it changes nothing.
  const late = notice(exec, 'REVERTED_FINAL');
  assert.equal(late.effect, 'CONTRADICTION_REVIEW');
  assert.ok(late.exception_id);
  assert.deepEqual(market.s.dvpSettlements.get(p.dvp_id), before);
  assert.equal(codeOf(() => ex(A.admin, 'PREPARE_DVP_SETTLEMENT', {dvp_id: p.dvp_id})), 'DVP_NOT_PREPARABLE');
  assert.equal(codeOf(() => ex(A.seller, 'CANCEL_DVP_SETTLEMENT', {dvp_id: p.dvp_id, reason: 'PARTY_WITHDREW'})), 'DVP_NOT_CANCELLABLE');
  // Method A settles in the execution transaction: nothing is left to notify.
  const internal = open('INTERNAL_ATOMIC');
  assert.equal(internal.settlement.status, 'SETTLED');
  ok(market);
});

test('a timeout or an unknown outcome goes to RECONCILIATION_REQUIRED, never FAILED, and nothing is executed again', async () => {
  const {market, clock, journal, open, notice, ex, final} = await environment();
  const a = open('EXTERNAL_REGISTRY'), b = open('ONCHAIN_LOCAL');
  const unknown = notice(a, 'UNKNOWN');
  assert.equal(unknown.effect, 'RECONCILIATION_REQUIRED');
  assert.equal(statusOf(market, a.settlement.dvp_id), 'RECONCILIATION_REQUIRED');
  // The funds stay in flight; no release, no second instruction.
  assert.equal(bal(market, ACCOUNTS.dvpPending(a.settlement.dvp_id), 'SIM-USDC'), BigInt(a.settlement.minor.buyer_pays));
  assert.equal(codeOf(() => ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: a.settlement.dvp_id, expected_context_hash: a.settlement.context_hash})), 'DVP_NOT_EXECUTABLE');
  // The confirmation limit passes for b: maintenance records the timeout as an exception, not as a failure.
  clock.now = market.s.dvpSettlements.get(b.settlement.dvp_id).confirm_by_ms;
  const maintenance = market.runMaintenance();
  assert.deepEqual(maintenance.timed_out_settlements, [b.settlement.dvp_id]);
  assert.equal(statusOf(market, b.settlement.dvp_id), 'RECONCILIATION_REQUIRED');
  assert.equal([...market.s.dvpExceptions.values()].filter(x => x.dvp_id === b.settlement.dvp_id && x.kind === 'UNCONFIRMED_SETTLEMENT').length, 1);
  assert.ok(![...market.s.dvpSettlements.values()].some(s => s.status === 'FAILED'));
  // Final evidence that arrives later resolves it without a person (it is the provider's own final outcome).
  assert.equal(notice(b, 'CONFIRMED', {...final(b), confirmations: 3}).effect, 'AUTO_RESOLVED_SETTLED');
  assert.equal(statusOf(market, b.settlement.dvp_id), 'SETTLED');
  ok(market);
  replayed(journal, market);
});

test('duplicate, conflicting, stale and reorganised notices; a rejection after inclusion is reviewed', async () => {
  const {market, open, notice, final, ex} = await environment();
  const exec = open('ONCHAIN_LOCAL');
  const body = {notice_id: 'SYN-STN-DUP-1', provider_id: exec.settlement.provider_id, dvp_id: exec.settlement.dvp_id, instruction_id: exec.instruction.instruction_id, sequence: 50, kind: 'INCLUDED'};
  assert.equal(ex(source, 'INGEST_SETTLEMENT_NOTICE', {body}).effect, 'HOLD_IN_FLIGHT');
  assert.equal(ex(source, 'INGEST_SETTLEMENT_NOTICE', {body}).effect, 'DUPLICATE_IGNORED');
  // An older sequence arriving late is ignored (out of order).
  assert.equal(notice(exec, 'ACCEPTED').effect, 'STALE_IGNORED');
  // Reorganisation before finality keeps waiting; two confirmations later the transfer is final.
  assert.equal(ex(source, 'INGEST_SETTLEMENT_NOTICE', {body: {...body, notice_id: 'SYN-STN-REORG-1', sequence: 51, kind: 'REORGED_OUT'}}).effect, 'REORG_WAIT');
  assert.equal(market.s.dvpSettlements.get(exec.settlement.dvp_id).instruction.reorgs, 1);
  // The same notice id with different content is a contradiction from the provider: escalated, never applied.
  const conflict = ex(source, 'INGEST_SETTLEMENT_NOTICE', {body: {...body, kind: 'FINALIZED', ...final(exec)}});
  assert.equal(conflict.effect, 'NOTICE_CONFLICT');
  assert.equal(statusOf(market, exec.settlement.dvp_id), 'RECONCILIATION_REQUIRED');
  // Even consistent final evidence is not applied automatically once conflicting evidence was recorded.
  assert.equal(ex(source, 'INGEST_SETTLEMENT_NOTICE', {body: {...body, notice_id: 'SYN-STN-FIN-1', sequence: 60, kind: 'FINALIZED', ...final(exec)}}).effect, 'REVIEW_KEPT');
  const second = open('ESCROW');
  notice(second, 'INCLUDED');
  const rejected = notice(second, 'REJECTED');
  assert.equal(rejected.effect, 'RECONCILIATION_REQUIRED');
  assert.deepEqual(rejected.reasons, ['REJECTED_AFTER_INCLUSION']);
  // A rejection before inclusion is definitive: the reservation is released to both parties.
  const third = open('ESCROW');
  const buyerBefore = bal(market, ACCOUNTS.available('T-FOOD'), 'SIM-USDC');
  assert.equal(notice(third, 'REJECTED').effect, 'RELEASE_ON_DEFINITIVE_FAILURE');
  assert.equal(statusOf(market, third.settlement.dvp_id), 'FAILED');
  assert.equal(bal(market, ACCOUNTS.available('T-FOOD'), 'SIM-USDC'), buyerBefore + BigInt(third.settlement.minor.buyer_pays));
  // Notices for unknown instructions and from a wrong source.
  assert.equal(ex(source, 'INGEST_SETTLEMENT_NOTICE', {body: {...body, notice_id: 'SYN-STN-ORPHAN-1', dvp_id: 'DVP-999999', sequence: 1}}).effect, 'ORPHAN_NOTICE');
  assert.equal(codeOf(() => ex({...source, user_id: 'internal:naft-relay'}, 'INGEST_SETTLEMENT_NOTICE', {body: {...body, notice_id: 'SYN-STN-X-1'}})), 'SETTLEMENT_SOURCE_BLOCKED');
  assert.equal(codeOf(() => ex(A.admin, 'INGEST_SETTLEMENT_NOTICE', {body: {...body, notice_id: 'SYN-STN-X-2'}})), 'ROLE_BLOCKED');
  ok(market);
});

test('one external reference pays one settlement: a second use is held for review, not posted twice', async () => {
  const {market, open, notice, final} = await environment();
  const first = open('ESCROW'), second = open('ESCROW');
  notice(first, 'FINALIZED', final(first));
  const reused = notice(second, 'FINALIZED', {...final(second), external_ref: final(first).external_ref});
  assert.equal(reused.effect, 'RECONCILIATION_REQUIRED');
  assert.ok(reused.reasons.includes('EXTERNAL_REF_ALREADY_POSTED:' + first.settlement.dvp_id));
  assert.equal(market.s.ledger.entries.filter(e => e.kind === 'SETTLEMENT' && e.ref === second.settlement.dvp_id).length, 0);
  assert.equal(market.s.dvpExceptions.get(reused.exception_id).kind, 'DOUBLE_POSTING');
  // An amount that differs from the instruction is never posted either.
  const third = open('ESCROW');
  const wrong = notice(third, 'FINALIZED', {...final(third), amount_minor: String(BigInt(third.settlement.minor.buyer_pays) - 1n)});
  assert.deepEqual([wrong.effect, wrong.reasons], ['RECONCILIATION_REQUIRED', ['AMOUNT_MISMATCH']]);
  ok(market);
});

test('cancellation and deadline expiry release reservations before execution only', async () => {
  const {market, clock, propose, accept, ex} = await environment();
  const units = bal(market, ACCOUNTS.available('T-FARM'), 'ASSET:' + ASSET), funds = bal(market, ACCOUNTS.available('T-FOOD'), 'SIM-USDC');
  const a = propose('ESCROW'), b = propose('ESCROW', {deadline_ms: clock.now + DVP_LIMITS.min_deadline_ms});
  accept(b.dvp_id);
  assert.equal(bal(market, ACCOUNTS.available('T-FOOD'), 'SIM-USDC') < funds, true);
  // Another trader cannot cancel or accept a settlement it is not a party to; the operator can cancel.
  assert.equal(codeOf(() => ex(A.buyer2, 'CANCEL_DVP_SETTLEMENT', {dvp_id: a.dvp_id, reason: 'PARTY_WITHDREW'})), 'DVP_NOT_FOUND');
  assert.equal(codeOf(() => ex(A.buyer2, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: a.dvp_id})), 'DVP_NOT_FOUND');
  assert.equal(ex(A.admin, 'CANCEL_DVP_SETTLEMENT', {dvp_id: a.dvp_id, reason: 'OPERATOR_DECISION'}).settlement.status, 'CANCELLED');
  clock.now += DVP_LIMITS.min_deadline_ms;
  assert.deepEqual(market.runMaintenance().expired_settlements, [b.dvp_id]);
  assert.equal(statusOf(market, b.dvp_id), 'EXPIRED');
  assert.equal(bal(market, ACCOUNTS.available('T-FARM'), 'ASSET:' + ASSET), units);
  assert.equal(bal(market, ACCOUNTS.available('T-FOOD'), 'SIM-USDC'), funds);
  assert.equal(codeOf(() => accept(a.dvp_id)), 'DVP_NOT_PENDING');
  ok(market);
});

test('proposal checks: self-settlement, deadline range, balances, halt, unverified and unknown parties', async () => {
  const {market, clock, ex, propose} = await environment();
  assert.equal(codeOf(() => propose('ESCROW', {buyer_tenant: 'T-FARM'})), 'DVP_SELF_SETTLEMENT');
  assert.equal(codeOf(() => propose('ESCROW', {buyer_tenant: 'T-NOBODY'})), 'DVP_BUYER_UNKNOWN');
  assert.equal(codeOf(() => propose('ESCROW', {deadline_ms: clock.now + 1000})), 'DVP_DEADLINE_OUT_OF_RANGE');
  assert.equal(codeOf(() => propose('ESCROW', {deadline_ms: clock.now + DVP_LIMITS.max_deadline_ms + 1})), 'DVP_DEADLINE_OUT_OF_RANGE');
  assert.equal(codeOf(() => propose('ESCROW', {quantity: '100'})), 'INSUFFICIENT_UNITS');
  assert.equal(codeOf(() => ex({...A.seller, user_id: 'synthetic-unregistered'}, 'PROPOSE_DVP_SETTLEMENT', {asset_id: ASSET, quantity: '1', buyer_tenant: 'T-FOOD',
    currency: 'SIM-USDC', price: '14.2', method: 'ESCROW', deadline_ms: clock.now + 3600000})), 'PARTICIPANT_UNVERIFIED');
  ex(A.admin, 'HALT_MARKET', {reason: 'Synthetic halt for the settlement test.'});
  assert.equal(codeOf(() => propose('ESCROW')), 'MARKET_HALTED');
  assert.equal(market.s.dvpSettlements.size, 0);
  ok(market);
});

test('conditions are re-checked at execution; a halt or a revocation during flight is recorded, not rolled back', async () => {
  const {market, ex, propose, accept, settle} = await environment();
  const a = accept(propose('ESCROW').dvp_id);
  // The buyer's participant is restricted after preparation: execution is refused with the reason.
  const review = {reason: 'SIGNAL_REVIEW', evidence_reference: evidence, risk_classification: 'LOW'};
  ex(A.risk, 'DECIDE_PARTICIPANT', {...review, action: 'RESTRICT', participant_id: 'SYN-P-U-BUYER-FOOD'});
  const refused = (() => { try { ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: a.dvp_id, expected_context_hash: a.context_hash}); } catch (e) { return e; } })();
  assert.equal(refused.code, 'DVP_CONDITIONS_NOT_MET');
  assert.deepEqual(refused.detail, ['PARTICIPANT_BUYER:PARTICIPANT_RESTRICTED']);
  ex(A.risk, 'DECIDE_PARTICIPANT', {...review, action: 'RELEASE', participant_id: 'SYN-P-U-BUYER-FOOD'});
  // Participant revisions changed, so the recorded context is stale: it must be prepared (reviewed) again.
  assert.equal(codeOf(() => ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: a.dvp_id, expected_context_hash: a.context_hash})), 'DVP_CONTEXT_STALE');
  const again = ex(A.admin, 'PREPARE_DVP_SETTLEMENT', {dvp_id: a.dvp_id}).settlement;
  assert.notEqual(again.context_hash, a.context_hash);
  const exec = ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: a.dvp_id, expected_context_hash: again.context_hash});
  // While the transfer is in flight the market halts and the seller is restricted. The external outcome still arrives.
  ex(A.admin, 'HALT_MARKET', {reason: 'Synthetic halt during settlement flight.'});
  ex(A.risk, 'DECIDE_PARTICIPANT', {...review, action: 'RESTRICT', participant_id: 'SYN-P-U-SELLER-FARM'});
  assert.equal(settle(exec).effect, 'POST_FINAL_SETTLEMENT');
  const alert = [...market.s.alerts.values()].find(x => x.kind === 'DVP_SETTLED_WITH_CONCERNS');
  assert.deepEqual(alert.reasons, ['SETTLED_DURING_MARKET_HALT', 'PARTY_NOT_ELIGIBLE_AT_FINALITY:SELLER:PARTICIPANT_RESTRICTED']);
  ok(market);
});

test('reconciliation: final statement items settle automatically; differences, double payments and unknown transfers need two people', async () => {
  const {market, ex, open, final} = await environment();
  const auto = open('ESCROW'), amount = open('ESCROW'), twice = open('EXTERNAL_REGISTRY'), quiet = open('INTERNAL_ATOMIC');
  const pay = (exec, extra = {}) => ({external_ref: final(exec).external_ref, dvp_id: exec.settlement.dvp_id, amount_minor: exec.settlement.minor.buyer_pays, status: 'FINAL', ...extra});
  const run = ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {
    payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: [pay(auto), pay(amount, {amount_minor: '1'}),
      {external_ref: 'synthetic-unknown-1', amount_minor: '5', status: 'FINAL', participant_ref: 'SYN-P-U-BUYER-TRADE'}]},
    registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: [
      {external_ref: 'synthetic-reg-a', dvp_id: twice.settlement.dvp_id, quantity_atoms: twice.settlement.minor.quantity_atoms, status: 'FINAL'},
      {external_ref: 'synthetic-reg-b', dvp_id: twice.settlement.dvp_id, quantity_atoms: twice.settlement.minor.quantity_atoms, status: 'FINAL'}]}}).run;
  assert.deepEqual(run.auto_applied.length, 1);
  assert.equal(statusOf(market, auto.settlement.dvp_id), 'SETTLED');
  assert.equal(statusOf(market, amount.settlement.dvp_id), 'RECONCILIATION_REQUIRED');
  assert.equal(statusOf(market, twice.settlement.dvp_id), 'RECONCILIATION_REQUIRED');
  assert.equal(statusOf(market, quiet.settlement.dvp_id), 'SETTLED');
  assert.equal(run.summary.AMOUNT_MISMATCH, 1);
  assert.equal(run.summary.DOUBLE_POSTING, 1);
  assert.equal(run.summary.UNKNOWN_EXTERNAL_TX, 1);
  // The unknown transfer names a synthetic participant: a compliance case is opened for a reviewer (not a decision).
  const unknown = [...market.s.dvpExceptions.values()].find(x => x.kind === 'UNKNOWN_EXTERNAL_TX');
  assert.equal(unknown.compliance_case_ids.length, 1);
  assert.equal(market.s.complianceCases.get(unknown.compliance_case_ids[0]).status, 'OPEN');
  // A later run that sees the same difference does not open a second exception for it.
  ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: [pay(amount, {amount_minor: '1'})]},
    registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []}});
  assert.equal([...market.s.dvpExceptions.values()].filter(x => x.kind === 'AMOUNT_MISMATCH').length, 1);
  assert.equal(codeOf(() => ex(A.buyer, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: []},
    registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []}})), 'ROLE_BLOCKED');
  ok(market);
});

test('two-person resolution: the proposer cannot approve; confirmed failure releases; a reversal is a new entry and the trade stays SETTLED', async () => {
  const {market, journal, ex, open, notice, settle} = await environment();
  const stuck = open('EXTERNAL_REGISTRY');
  const x = notice(stuck, 'TIMEOUT');
  const exception = [...market.s.dvpExceptions.values()].find(e => e.dvp_id === stuck.settlement.dvp_id);
  assert.equal(x.effect, 'RECONCILIATION_REQUIRED');
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: exception.exception_id, outcome: 'CONFIRM_FAILED', evidence_reference: evidence, reason: 'EXTERNAL_NON_EXECUTION_CONFIRMED'});
  assert.equal(codeOf(() => ex(A.risk, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: exception.exception_id, decision: 'APPROVE'})), 'SECOND_PERSON_REQUIRED');
  assert.equal(codeOf(() => ex(A.admin, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: exception.exception_id, decision: 'APPROVE'})), 'ROLE_BLOCKED');
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: exception.exception_id, decision: 'APPROVE'});
  assert.equal(statusOf(market, stuck.settlement.dvp_id), 'FAILED');
  assert.equal(bal(market, ACCOUNTS.dvpPending(stuck.settlement.dvp_id), 'SIM-USDC'), 0n);
  // A settled trade found wrong later is corrected by reversal entries approved by two people.
  const done = open('ESCROW');
  settle(done);
  const late = notice(done, 'REVERTED_FINAL');
  const entriesBefore = structuredClone(market.s.ledger.entries);
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: late.exception_id, outcome: 'REVERSE_SETTLEMENT', evidence_reference: evidence, reason: 'EXTERNAL_LEG_RETURNED'});
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: late.exception_id, decision: 'APPROVE'});
  const st = market.s.dvpSettlements.get(done.settlement.dvp_id);
  assert.equal(st.status, 'SETTLED');
  assert.equal(st.corrections.length, 1);
  assert.deepEqual(market.s.ledger.entries.slice(0, entriesBefore.length), entriesBefore);
  const added = market.s.ledger.entries.slice(entriesBefore.length);
  assert.deepEqual(added.filter(e => e.kind === 'REVERSAL').map(e => e.reverses), st.corrections[0].reversed_entries);
  assert.deepEqual(added.filter(e => e.kind === 'RELEASE').map(e => e.id), st.corrections[0].return_entries);
  // The reversal returned both legs to their owners; a second reversal of the same settlement is refused.
  assert.equal(st.corrections[0].return_entries.length, 2);
  assert.equal(bal(market, ACCOUNTS.available('T-FOOD'), 'ASSET:' + ASSET), 0n);
  assert.equal(codeOf(() => ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: late.exception_id, outcome: 'REVERSE_SETTLEMENT', evidence_reference: evidence, reason: 'EXTERNAL_LEG_RETURNED'})),
    'RECONCILIATION_EXCEPTION_NOT_OPEN');
  ok(market);
  replayed(journal, market);
});

test('wallet layers follow one settlement from the ledger: reserved, in flight, settled, fees, and a correction shown on its own', async () => {
  const {market, ex, propose, accept, executeDvp, notice, settle} = await environment();
  const units = 'ASSET:' + ASSET, cur = 'SIM-USDC', auditor = actorOf('u-auditor');
  const layer = (actor, instrument) => market.dvpWallet(actor).tenants[0].instruments.find(i => i.instrument === instrument)?.minor;
  const availableBefore = {buyerUnits: BigInt(layer(A.buyer, units)?.available ?? 0), sellerCur: BigInt(layer(A.seller, cur)?.available ?? 0)};
  const p = propose('ESCROW'), q = p.minor;
  assert.deepEqual([layer(A.seller, units).dvp_reserved, layer(A.seller, units).dvp_in_flight], [q.quantity_atoms, '0']);
  const a = accept(p.dvp_id);
  assert.equal(layer(A.buyer, cur).dvp_reserved, q.buyer_pays);
  const exec = executeDvp(a);
  assert.deepEqual([layer(A.buyer, cur).dvp_reserved, layer(A.buyer, cur).dvp_in_flight, layer(A.seller, units).dvp_in_flight], ['0', q.buyer_pays, q.quantity_atoms]);
  settle(exec);
  const b = layer(A.buyer, cur), s = layer(A.seller, cur);
  assert.deepEqual([b.dvp_in_flight, b.settled_delivered, b.fees_paid, layer(A.buyer, units).settled_received], ['0', q.buyer_pays, (BigInt(q.buyer_pays) - BigInt(q.amount)).toString(), q.quantity_atoms]);
  assert.deepEqual([s.settled_received, s.fees_paid, layer(A.seller, units).settled_delivered], [q.seller_receives, (BigInt(q.amount) - BigInt(q.seller_receives)).toString(), q.quantity_atoms]);
  assert.equal(BigInt(layer(A.buyer, units).available) - availableBefore.buyerUnits, BigInt(q.quantity_atoms));
  assert.equal(BigInt(s.available) - availableBefore.sellerCur, BigInt(q.seller_receives));
  // A two-person reversal: the settled figures stay as posted; the reversal and return entries appear as correction_net.
  const late = notice(exec, 'REVERTED_FINAL');
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: late.exception_id, outcome: 'REVERSE_SETTLEMENT', evidence_reference: evidence, reason: 'EXTERNAL_LEG_RETURNED'});
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: late.exception_id, decision: 'APPROVE'});
  assert.deepEqual([layer(A.buyer, cur).settled_delivered, layer(A.buyer, cur).correction_net, layer(A.buyer, units).correction_net], [q.buyer_pays, q.buyer_pays, '-' + q.quantity_atoms]);
  assert.deepEqual([layer(A.seller, cur).correction_net, layer(A.seller, units).correction_net], ['-' + q.seller_receives, q.quantity_atoms]);
  assert.equal(BigInt(layer(A.buyer, units).available), availableBefore.buyerUnits);
  // Parties see their own tenant only; an auditor sees both parties and cannot change anything.
  assert.deepEqual(market.dvpWallet(A.buyer).tenants.map(t => t.tenant_id), [A.buyer.tenant_id]);
  assert.deepEqual(market.dvpWallet(auditor).tenants.map(t => t.tenant_id), [A.buyer.tenant_id, A.seller.tenant_id].sort());
  assert.equal(codeOf(() => ex(auditor, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: []},
    registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []}})), 'ROLE_BLOCKED');
  ok(market);
});

test('version-aware re-verification separates historical validity from current conformity and never changes the trade', async () => {
  const {market, ex, open} = await environment();
  const exec = open('INTERNAL_ATOMIC');
  const id = exec.settlement.dvp_id, before = structuredClone(market.s.dvpSettlements.get(id));
  let r = market.dvpReverification(id, A.admin);
  assert.equal(r.historical.validity, 'VALID_WHEN_PREPARED');
  assert.equal(r.current.conformity, 'CONFORMING');
  // The evidence behind the asset is superseded by a later methodology version, and a stricter policy takes effect.
  const pkg = fixtures.bundle.packages[0];
  ex(A.seller, 'IMPORT_EVIDENCE', {kind: 'NAFT_COMPILER_PACKAGE', envelope: successorOf(pkg.claim_id, 'NAFT-SYNTHETIC@2').envelope,
    source_repository: fixtures.bundle.source_repository, source_commit: fixtures.bundle.source_commit});
  const policy = market.activeInstitutionalPolicy(T0);
  const strict = {...structuredClone(Object.fromEntries(Object.entries(policy).filter(([k]) => !['schema', 'effective_at_ms', 'activation', 'rollback_of', 'policy_hash'].includes(k)))),
    version: 'SYN-POLICY-STRICT', max_quantity_atoms: '1', review_quantity_atoms: '1'};
  ex(A.admin, 'PUBLISH_INSTITUTIONAL_POLICY', {rules: strict, effective_at_ms: T0});
  r = market.dvpReverification(id, A.admin);
  assert.equal(r.historical.validity, 'VALID_WHEN_PREPARED');
  assert.equal(r.current.conformity, 'NONCONFORMING');
  assert.ok(r.current.failures.includes('EVIDENCE_NOT_CURRENT_OR_INELIGIBLE'));
  assert.deepEqual(r.current.changes_since_preparation.map(c => c.field).sort(), ['compliance_policy', 'evidence_status', 'evidence_superseded_by', 'methodology_key'].sort());
  assert.deepEqual(r.rules.recorded_policy.failures, []);
  assert.deepEqual(r.rules.current_policy.failures, ['QUANTITY_ABOVE_MAX']);
  assert.equal(r.finalized_trade_unchanged, true);
  assert.deepEqual(market.s.dvpSettlements.get(id), before);
  // Parties see their own settlement; others do not.
  assert.equal(codeOf(() => market.dvpReverification(id, A.buyer2)), 'DVP_NOT_FOUND');
  assert.equal(market.dvpReverification(id, A.buyer).dvp_id, id);
});

test('free text with personal data is refused (version 3 and later) and the journal keeps no copy of it', async () => {
  const {market, journal, ex} = await environment();
  const note = 'contact synthetic.person@example.com';
  assert.equal(codeOf(() => ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: ASSET, quantity: '1', beneficiary_note: note})), 'PERSONAL_DATA_REFUSED');
  assert.equal(codeOf(() => ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: ASSET, quantity: '1', beneficiary_note: 'tel 03-1234-5678 ext 99'})), 'PERSONAL_DATA_REFUSED');
  const last = journal.read().at(-1);
  assert.deepEqual([last.execution_version, last.redacted, last.rejected], [4, true, 'PERSONAL_DATA_REFUSED']);
  assert.ok(!JSON.stringify(journal.read()).includes('example.com'));
  assert.ok(!JSON.stringify(market.s.audit.entries).includes('example.com'));
  replayed(journal, market);
});

test('version 2 lines replay under version 2 rules; a DvP line that claims version 2 is refused', async () => {
  const {market, journal, open} = await environment();
  const v2 = new MemoryJournal();
  for (const r of journal.read()) { const {seq, previous_hash, line_hash, ...rest} = r; v2.append({...rest, ...(rest.execution_version ? {execution_version: 2} : {})}); void seq; void previous_hash; void line_hash; }
  const replay = new MarketService({tenants: TENANTS, config, journal: v2});
  ok(replay);
  assert.equal(replay.s.participants.size, market.s.participants.size);
  open('INTERNAL_ATOMIC');
  const forged = new MemoryJournal();
  for (const r of journal.read()) { const {seq, previous_hash, line_hash, ...rest} = r; forged.append(/DVP/.test(rest.command.type) ? {...rest, execution_version: 2} : rest); void seq; void previous_hash; void line_hash; }
  assert.equal(codeOf(() => new MarketService({tenants: TENANTS, config, journal: forged})), 'JOURNAL_EXECUTION_VERSION_UNSUPPORTED');
});

test('checkpoint and snapshot recovery carry DvP state; the evidence body references journal lines that exist', async () => {
  const journal = new MemoryJournal(), snapshots = new MemorySnapshotStore();
  const {market, open, notice, settle} = await environment({journal, snapshots});
  const a = open('ESCROW'), b = open('ONCHAIN_LOCAL');
  notice(a, 'ACCEPTED');
  const cp = market.checkpoint();
  settle(a); settle(b);
  const recovered = new MarketService({tenants: TENANTS, config, journal, snapshots});
  assert.equal(recovered.recovery.mode, 'SNAPSHOT');
  assert.equal(recovered.recovery.snapshot_seq, cp.journal_seq);
  assert.equal(statusOf(recovered, a.settlement.dvp_id), 'SETTLED');
  ok(recovered);
  const body = market.dvpEvidenceBody(a.settlement.dvp_id, A.buyer);
  const records = journal.read();
  assert.ok(body.journal.refs.length >= 5);
  for (const ref of body.journal.refs) assert.equal(records[ref.seq - 1].line_hash, ref.line_hash);
  assert.equal(hashObject(body.verification.context), body.verification.context_hash);
  assert.ok(body.ledger_entries.some(e => e.kind === 'SETTLEMENT'));
  assert.deepEqual(body, recovered.dvpEvidenceBody(a.settlement.dvp_id, A.buyer));
});

// Journals written by the code of execution version 3 (commit 8613c77; see fixtures/journals/generate-v3-dvp-journals.mjs).
function replayFixture(name) {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-v3-replay-'));
  copyFileSync(new URL('../../fixtures/journals/' + name + '.jsonl', import.meta.url), join(dir, 'journal.jsonl'));
  const journal = new FileJournal(dir);
  try { return new MarketService({tenants: TENANTS, config, journal}); } finally { journal.close(); rmSync(dir, {recursive: true, force: true}); }
}

test('a finding two people already resolved is not raised again (version 4); a version 3 journal replays as written and the invariant reports its gap', async () => {
  const {market, journal, ex, propose, accept, executeDvp} = await environment();
  const prepared = accept(propose('ESCROW').dvp_id), id = prepared.dvp_id;
  // A registry item claims an escrow settlement: a transfer on a layer this method does not use.
  const statements = {payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: []},
    registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: [{external_ref: 'synthetic-reg-x', dvp_id: id, quantity_atoms: prepared.minor.quantity_atoms, status: 'PENDING'}]}};
  const first = ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', statements).run;
  assert.equal(first.exceptions.length, 1);
  assert.equal(statusOf(market, id), 'PREPARED');
  const xid = first.exceptions[0];
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: xid, outcome: 'ACKNOWLEDGE', evidence_reference: evidence, reason: 'DIFFERENCE_EXPLAINED'});
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: xid, decision: 'APPROVE'});
  assert.equal(executeDvp(prepared).settlement.status, 'EXECUTING');
  // The same statement again: the decided finding stays decided and the settlement stays in flight.
  const second = ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', statements).run;
  assert.deepEqual([second.exceptions, second.already_decided, second.engine], [[], [xid], 'nftm-reconciliation/2']);
  assert.equal(statusOf(market, id), 'EXECUTING');
  assert.equal(journal.read().at(-1).execution_version, 4);
  ok(market);
  replayed(journal, market);
  // The same steps written under version 3 replay without divergence and keep their outcome: the settlement went to
  // review with no open exception, which the invariant added in version 4 now reports.
  const v3 = replayFixture('v3-resolved-finding'), st = [...v3.s.dvpSettlements.values()].at(-1), run = [...v3.s.dvpReconciliations.values()].at(-1);
  assert.equal(st.status, 'RECONCILIATION_REQUIRED');
  assert.deepEqual([run.engine, 'already_decided' in run], ['nftm-reconciliation/1', false]);
  assert.deepEqual(v3.invariants().problems, ['DVP_REVIEW_WITHOUT_OPEN_EXCEPTION:' + st.dvp_id]);
});

test('a second, pending transfer for one settlement needs two people (version 4); a version 3 journal replays with rule set 1', async () => {
  const {market, journal, ex, open, final} = await environment();
  const exec = open('ESCROW'), id = exec.settlement.dvp_id;
  const statements = {registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []},
    payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: [
      {external_ref: final(exec).external_ref, dvp_id: id, amount_minor: exec.settlement.minor.buyer_pays, status: 'FINAL'},
      {external_ref: 'synthetic-second-transfer', dvp_id: id, amount_minor: exec.settlement.minor.buyer_pays, status: 'PENDING'}]}};
  const run = ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', statements).run;
  assert.deepEqual([run.auto_applied.length, run.summary.DOUBLE_POSTING], [0, 1]);
  assert.equal(statusOf(market, id), 'RECONCILIATION_REQUIRED');
  ok(market);
  replayed(journal, market);
  // Under version 3 the final item was applied automatically. Replay keeps that outcome; it is not rewritten.
  const v3 = replayFixture('v3-second-transfer'), st = [...v3.s.dvpSettlements.values()].at(-1);
  assert.equal(st.status, 'SETTLED');
  assert.equal([...v3.s.dvpReconciliations.values()].at(-1).engine, 'nftm-reconciliation/1');
  ok(v3);
});

test('an acknowledgement is checked again when it is approved (version 4); a version 3 journal replays the approval and the invariant reports the gap', async () => {
  const {market, journal, ex, open, notice} = await environment();
  const exec = open('ESCROW'), id = exec.settlement.dvp_id;
  notice(exec, 'TIMEOUT');
  ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []},
    payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: [{external_ref: 'synthetic-first-transfer', dvp_id: id, amount_minor: exec.settlement.minor.buyer_pays, status: 'PENDING'}]}});
  const ids = [...market.s.dvpExceptions.values()].filter(x => x.dvp_id === id).map(x => x.exception_id);
  assert.equal(ids.length, 2);
  const [first, second] = ids, acknowledge = xid => ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: xid, outcome: 'ACKNOWLEDGE', evidence_reference: evidence, reason: 'DIFFERENCE_EXPLAINED'});
  // Each proposal is applicable when it is made: the other exception is still unresolved.
  acknowledge(first);
  acknowledge(second);
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: second, decision: 'APPROVE'});
  // Now the first is the last unresolved exception of a settlement under review: approving it is refused, and nothing changes.
  const before = structuredClone(market.s.dvpExceptions.get(first)), entries = market.s.ledger.entries.length;
  assert.equal(codeOf(() => ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: first, decision: 'APPROVE'})), 'RESOLUTION_NOT_APPLICABLE');
  assert.deepEqual(market.s.dvpExceptions.get(first), before);
  assert.equal(market.s.ledger.entries.length, entries);
  assert.equal(journal.read().at(-1).rejected, 'RESOLUTION_NOT_APPLICABLE');
  // The officers reject the proposal and decide the settlement on external evidence instead.
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: first, decision: 'REJECT'});
  assert.equal(codeOf(() => acknowledge(first)), 'RESOLUTION_NOT_APPLICABLE');
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: first, outcome: 'CONFIRM_FAILED', evidence_reference: evidence, reason: 'EXTERNAL_NON_EXECUTION_CONFIRMED'});
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: first, decision: 'APPROVE'});
  assert.equal(statusOf(market, id), 'FAILED');
  ok(market);
  replayed(journal, market);
  // Under version 3 both acknowledgements were approved; replay keeps that, and the invariant reports the settlement.
  const v3 = replayFixture('v3-ack-without-recheck'), st = [...v3.s.dvpSettlements.values()].at(-1);
  assert.equal(st.status, 'RECONCILIATION_REQUIRED');
  assert.deepEqual([...v3.s.dvpExceptions.values()].filter(x => x.dvp_id === st.dvp_id).map(x => x.status), ['RESOLVED', 'RESOLVED']);
  assert.deepEqual(v3.invariants().problems, ['DVP_REVIEW_WITHOUT_OPEN_EXCEPTION:' + st.dvp_id]);
});

test('a corrected settlement is still checked for a second transfer (version 4); a version 3 journal replays with no finding', async () => {
  const {market, journal, ex, open, notice, settle, final} = await environment();
  const exec = open('ESCROW'), id = exec.settlement.dvp_id, amount = exec.settlement.minor.buyer_pays;
  settle(exec);
  const xid = notice(exec, 'REVERTED_FINAL').exception_id;
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: xid, outcome: 'REVERSE_SETTLEMENT', evidence_reference: evidence, reason: 'EXTERNAL_LEG_RETURNED'});
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: xid, decision: 'APPROVE'});
  const statement = items => ({registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []}, payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items}});
  const reverted = {external_ref: final(exec).external_ref, dvp_id: id, amount_minor: amount, status: 'REVERTED'};
  // The reverted transfer alone: the correction closed it, so there is nothing to report.
  assert.deepEqual(ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', statement([reverted])).run.findings, []);
  // A second transfer after the correction moves money again: two people must look at it. The trade stays SETTLED.
  const run = ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', statement([reverted, {external_ref: 'synthetic-second-transfer', dvp_id: id, amount_minor: amount, status: 'FINAL'}])).run;
  assert.deepEqual(run.findings.map(f => [f.kind, f.dvp_id]), [['DOUBLE_POSTING', id]]);
  assert.deepEqual([run.auto_applied.length, run.exceptions.length], [0, 1]);
  assert.equal(statusOf(market, id), 'SETTLED');
  assert.equal(market.s.dvpSettlements.get(id).corrections.length, 1);
  ok(market);
  replayed(journal, market);
  // Under version 3 (rule set 1) the corrected settlement was skipped; replay keeps the empty result.
  const v3 = replayFixture('v3-corrected-second-transfer'), run3 = [...v3.s.dvpReconciliations.values()].at(-1);
  assert.deepEqual([run3.engine, run3.findings, run3.exceptions], ['nftm-reconciliation/1', [], []]);
  ok(v3);
});
