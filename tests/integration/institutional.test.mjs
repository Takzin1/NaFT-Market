import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync, fsyncSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MarketService, COMMAND_NAMES, commandRoles} from '../../packages/market-core/market-service.mjs';
import {commandSecurity, approvalBinding} from '../../packages/market-core/institutional-service.mjs';
import {MemoryJournal, FileJournal} from '../../packages/market-core/journal.mjs';
import {MemorySnapshotStore} from '../../packages/market-core/snapshot.mjs';
import {BASE_POLICY, evaluateRisk} from '../../packages/participant-trust-engine/policy.mjs';
import {PARTICIPANT_STATES, transition} from '../../packages/participant-trust-engine/trust.mjs';
import {createMockProviders, verifyWithDeadline} from '../../adapters/verification/mock-providers.mjs';
import {TENANTS, actorOf, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {A, T0, fixtures, codeOf} from '../helpers.mjs';

const hash = 'a'.repeat(64);
const config = {institutional: true};
const buyerId = 'SYN-P-U-BUYER-FOOD';
const sellerId = 'SYN-P-U-SELLER-FARM';
const quote = {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', quantity: '2'};
const order = {...quote, price: '15'};
const retirement = {asset_id: quote.asset_id, quantity: '1', beneficiary_note: 'Synthetic'};
const rfqInput = {asset_id: quote.asset_id, currency: quote.currency, quantity: '2', expires_in_ms: 120000, invited_tenants: ['T-FARM']};
const checker = actorOf('u-buyer-food-checker');
const peer = actorOf('u-risk-appeal');
const verification = {user_id: 'internal:verification-mock', tenant_id: 'INTERNAL', roles: ['INTERNAL_EVENT_SOURCE']};
const review = {action: 'RESTRICT', reason: 'SIGNAL_REVIEW', evidence_reference: hash, risk_classification: 'LOW'};

async function environment({approvalCounts, journal, snapshots} = {}) {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config, snapshots, journal, clock: () => clock.now});
  await seedInstitutionalSandbox(market, {approvalCounts});
  seedSandbox(market, {fixtures});
  let seq = 0;
  const execute = (actor, type, payload, options = {}) =>
    market.execute(actor, {type, payload, idempotency_key: 'institutional-test-' + ++seq, ...options});
  return {clock, market, execute};
}

const creditDocument = {schema: 'nftm-synthetic-evidence/1', evidence_id: 'EVD-SYN-1', type: 'field_record', activity_id: 'ACT-RICE-A1', synthetic: true, content: {area_ha: '2.5'}};
test('all commands have explicit security classification; exposure operations refuse unverified callers', async () => {
  assert.deepEqual(Object.keys(commandSecurity).sort(), [...COMMAND_NAMES].sort());
  const {execute, market} = await environment();
  assert.equal(codeOf(() => execute({...A.buyer, roles: ['MARKET_ADMIN']}, 'MINT_SIM_FUNDS',
    {tenant_id: A.buyer.tenant_id, currency: 'SIM-USDC', amount: '1000'})), 'OPERATOR_TENANT_REQUIRED');
  assert.equal(codeOf(() => execute({...A.buyer, roles: ['RISK_OFFICER']}, 'DECIDE_PARTICIPANT',
    {...review, participant_id: sellerId})), 'OPERATOR_TENANT_REQUIRED');
  const listings = market.listListings();
  const rejectionPayload = {
    PLACE_ORDER: order, REQUEST_QUOTE: quote, BUY_LISTING: {listing_id: listings[0].listing_id, expected_price: '14.2', quantity: '1'},
    CREATE_RFQ: rfqInput, RESPOND_RFQ: {rfq_id: 'RFQ-000001', price: '14.2', valid_for_ms: 60000},
    ACCEPT_RFQ_RESPONSE: {response_id: 'RFR-000001', expected_price: '14.2'}, RETIRE: retirement,
    REQUEST_RETIREMENT: retirement, RETRY_SETTLEMENT: {settlement_id: 'STL-000001'},
    REGISTER_ASSET: market.journal.read().find(row => row.command.type === 'REGISTER_ASSET').command.payload,
    IMPORT_EVIDENCE: {kind: 'NAFT_COMPILER_PACKAGE'}, RECONFIRM_RIGHTS: {asset_id: quote.asset_id},
    REGISTER_PRODUCER: {display_name: 'SYN producer'},
    CREATE_DISTRIBUTION_POLICY: {asset_ids: [quote.asset_id], deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0},
      shares: [{producer_ref: 'PRD-000001', bps: 10000}], hold_period_days: 0, value_date_rule: 'T0'},
    APPROVE_DISTRIBUTION_POLICY: {policy_id: 'DPL-000001', reason: 'Synthetic approval'},
    DISTRIBUTE_SETTLEMENT: {settlement_id: 'STL-000001'}, PREPARE_PAYOUTS: {}, EXECUTE_DUE_PAYOUTS: {},
    CONFIRM_PAYOUT_ARRIVAL: {payout_id: 'PAY-000001'}, RELEASE_HOLDBACK: {run_id: 'DRN-000001', reason: 'Synthetic release'},
    ADJUST_DISTRIBUTION: {run_id: 'DRN-000001', kind: 'DELIST_REVERSAL', reason: 'Synthetic policy adjustment'},
    PROPOSE_DVP_SETTLEMENT: {asset_id: quote.asset_id, quantity: '1', buyer_tenant: 'T-FARM', currency: 'SIM-USDC', price: '14.2', method: 'INTERNAL_ATOMIC', deadline_ms: T0 + 3600000},
    ACCEPT_DVP_SETTLEMENT: {dvp_id: 'DVP-000001'},
    SUBMIT_CREDIT_EVIDENCE: {activity: {activity_id: 'ACT-RICE-A1', methodology: {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, inputs: {area_ha: '2.5'},
      monitoring: {start: '2026-06-01', end: '2026-08-29'}}, documents: [creditDocument]},
    UPDATE_CREDIT_EVIDENCE: {credit_id: 'CRL-000001', document: creditDocument, reason: 'Synthetic correction of one document'},
    REQUEST_CREDIT_TRANSITION: {credit_id: 'CRL-000001', transition: 'QUANTIFY'}
  };
  assert.deepEqual(Object.keys(rejectionPayload).sort(), COMMAND_NAMES.filter(type => commandSecurity[type].kind === 'EXPOSURE').sort());
  const actorFor = type => ({TRADER: A.buyer, SELLER: A.seller, COOP_ADMIN: A.coop}[commandRoles(type)[0]]);
  for (const [type, body] of Object.entries(rejectionPayload)) {
    assert.equal(codeOf(() => execute({...actorFor(type), user_id: 'synthetic-unregistered'}, type, body)), 'PARTICIPANT_UNVERIFIED', type);
    assert.equal(codeOf(() => execute({...A.buyer, roles: ['PRODUCER']}, type, body)), 'ROLE_BLOCKED', type);
  }
  const ids = [buyerId, sellerId, 'SYN-P-U-COOP-ADMIN'];
  for (const id of ids) execute(A.risk, 'DECIDE_PARTICIPANT', {...review, participant_id: id});
  for (const [type, body] of Object.entries(rejectionPayload)) {
    assert.equal(codeOf(() => execute(actorFor(type), type, body)), 'PARTICIPANT_RESTRICTED', type);
  }
  for (const id of ids) execute(A.risk, 'DECIDE_PARTICIPANT', {...review, action: 'RELEASE', participant_id: id});
  for (const id of ids) execute(A.admin, 'SET_PARTICIPANT_AUTHORITY',
    {participant_id: id, role: 'BOTH', permissions: ['RETIRE'], expires_at_ms: T0 + 86400001, reason: 'AUTHORITY_WITHDRAWN'});
  for (const [type, body] of Object.entries(rejectionPayload)) {
    if (commandSecurity[type].permission !== 'RETIRE') assert.equal(codeOf(() => execute(actorFor(type), type, body)), 'DELEGATED_PERMISSION_BLOCKED', type);
  }
  market.runMaintenance(T0 + 86400000);
  for (const [type, body] of Object.entries(rejectionPayload)) {
    assert.equal(codeOf(() => execute(actorFor(type), type, body)), 'PARTICIPANT_EXPIRED', type);
  }
  assert.equal(market.s.trades.size, 0);
  assert.equal(market.invariants().ok, true);
});

test('participant FSM keeps revoked terminal and refuses all unspecified transitions', () => {
  const expected = [
    'PENDING REVOKED', 'VERIFIED REVIEW_REQUIRED REJECTED REVOKED EXPIRED', 'PENDING REVIEW_REQUIRED RESTRICTED EXPIRED REVOKED',
    'PENDING VERIFIED RESTRICTED REJECTED EXPIRED REVOKED', 'PENDING VERIFIED EXPIRED REVOKED',
    'PENDING REVOKED', 'PENDING REVOKED', ''
  ];
  for (const [i, from] of PARTICIPANT_STATES.entries()) for (const to of PARTICIPANT_STATES) {
    const run = () => transition({status: from, history: [], revision: 0}, to, {now: T0, by: 'synthetic-reviewer', reason: 'PERIODIC_REVIEW'});
    if (expected[i].split(' ').includes(to)) assert.equal(run().history[0].to, to);
    else assert.equal(codeOf(run), 'PARTICIPANT_TRANSITION_BLOCKED', `${from} to ${to}`);
  }
});

test('verified buyer cannot trade at verification deadline but can cancel its own order', async () => {
  const {execute, market, clock} = await environment();
  const {order: bid} = execute(A.buyer, 'PLACE_ORDER', {...order, price: '1'});
  const expires = market.participantFor(A.buyer).expires_at_ms;
  clock.now = expires;
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', order)), 'PARTICIPANT_EXPIRED');
  assert.equal(codeOf(() => execute(A.buyer2, 'CANCEL_ORDER', {order_id: bid.order_id})), 'ORDER_NOT_FOUND');
  assert.equal(execute(A.buyer, 'CANCEL_ORDER', {order_id: bid.order_id}).order.status, 'CANCELLED');
  assert.equal(market.participantFor(A.buyer).history.at(-1).to, 'EXPIRED');
});

test('abolished maker authority cannot reach a fill or use an old buy-side approval', async () => {
  const {execute, market} = await environment();
  const listing = market.listListings()[0];
  execute(A.admin, 'SET_PARTICIPANT_AUTHORITY', {participant_id: sellerId, role: 'REVOKED', permissions: ['TRADE'], expires_at_ms: T0, reason: 'AUTHORITY_WITHDRAWN'});
  assert.equal(codeOf(() => execute(A.buyer, 'BUY_LISTING', {listing_id: listing.listing_id, quantity: '2', expected_price: '14.20'})), 'MEMBERSHIP_NOT_AUTHORIZED');
  const resting = execute(A.buyer, 'PLACE_ORDER', order);
  assert.equal(resting.trades.length, 0);
  assert.equal(market.orderOfListing(listing.listing_id).status, 'CANCELLED');
  assert.equal(market.invariants().ok, true);
});

test('maker/checker binds approval to principal, command, payload, policy, expiry and one execution key', async () => {
  const {execute, market, clock} = await environment({approvalCounts: {'T-FOOD': 1}});
  const approval_id = 'SYN-APP-TEST';
  const idempotency_key = 'approved-order-key';
  const body = {...order, price: '1'};
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', body)), 'APPROVAL_REQUIRED');
  execute(A.buyer, 'PROPOSE_INSTITUTIONAL_APPROVAL', {approval_id, command_type: 'PLACE_ORDER',
    command_hash: approvalBinding(A.buyer, 'PLACE_ORDER', body, idempotency_key), expires_at_ms: T0 + 1000});
  assert.equal(codeOf(() => execute(A.buyer, 'SIGN_INSTITUTIONAL_APPROVAL', {approval_id})), 'SELF_OR_DUPLICATE_APPROVAL');
  assert.equal(codeOf(() => execute(A.buyer2, 'SIGN_INSTITUTIONAL_APPROVAL', {approval_id})), 'APPROVAL_NOT_FOUND');
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', body, {approval_id, idempotency_key})), 'APPROVAL_QUORUM_REQUIRED');
  execute(checker, 'SIGN_INSTITUTIONAL_APPROVAL', {approval_id});
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', {...body, quantity: '3'}, {approval_id, idempotency_key})), 'APPROVAL_COMMAND_MISMATCH');
  const placed = execute(A.buyer, 'PLACE_ORDER', body, {approval_id, idempotency_key});
  placed.order.status = 'MUTATED';
  assert.equal(execute(A.buyer, 'PLACE_ORDER', body, {approval_id, idempotency_key}).order.status, 'OPEN');
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', body, {approval_id})), 'APPROVAL_COMMAND_MISMATCH');
  assert.equal(market.s.institutionalApprovals.get(approval_id).consumed_at_ms, T0);

  const expired = 'SYN-APP-EXPIRED', key = 'expired-approval-key';
  execute(A.buyer, 'PROPOSE_INSTITUTIONAL_APPROVAL', {approval_id: expired, command_type: 'PLACE_ORDER',
    command_hash: approvalBinding(A.buyer, 'PLACE_ORDER', body, key), expires_at_ms: T0 + 1000});
  execute(checker, 'SIGN_INSTITUTIONAL_APPROVAL', {approval_id: expired});
  clock.now = T0 + 1000;
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', body, {approval_id: expired, idempotency_key: key})), 'APPROVAL_NOT_OPEN');
});

test('policy effective time, append-only rollback, risk rejection and case appeal replay identically', async () => {
  const {execute, market, clock} = await environment();
  const rules = {...BASE_POLICY, version: 'SYN-POLICY-TEST', review_quantity_atoms: '2'};
  const policy = execute(A.admin, 'PUBLISH_INSTITUTIONAL_POLICY', {rules, effective_at_ms: T0 + 1}).policy;
  assert.equal(market.activeInstitutionalPolicy(T0).version, BASE_POLICY.version);
  clock.now++;
  assert.equal(market.activeInstitutionalPolicy(clock.now).policy_hash, policy.policy_hash);
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', order)), 'TRANSACTION_RISK_HUMAN_REVIEW');
  const [record] = [...market.s.complianceCases.values()];
  const decision = market.s.institutionalDecisions.get(record.risk_evaluation_ref);
  assert.deepEqual(evaluateRisk(policy, decision.fact), decision.evaluation);
  const action = (actor, operation, extra) => execute(actor, 'ACT_ON_COMPLIANCE_CASE',
    {case_id: record.case_id, action: operation, reason: 'SIGNAL_REVIEW', evidence_reference: hash, ...extra});
  assert.equal(codeOf(() => action(A.buyer2, 'APPEAL')), 'CASE_NOT_FOUND');
  action(A.risk, 'ASSIGN');
  action(A.risk, 'RESTRICT', {restriction_expires_at_ms: T0 + 30_000});
  assert.equal(codeOf(() => execute(A.buyer, 'REQUEST_QUOTE', quote)), 'PARTICIPANT_CASE_RESTRICTED');
  action(A.risk, 'UPHOLD');
  action(A.buyer, 'APPEAL');
  assert.equal(codeOf(() => action(A.risk, 'ASSIGN')), 'CASE_INDEPENDENT_APPEAL_REVIEW_REQUIRED');
  action(peer, 'ASSIGN');
  action(peer, 'CLEAR');
  assert.equal(market.s.complianceCases.get(record.case_id).history.at(-1).by, peer.user_id);
  execute(A.admin, 'ROLLBACK_INSTITUTIONAL_POLICY', {version: BASE_POLICY.version, effective_at_ms: clock.now, reason: 'PERIODIC_REVIEW'});
  assert.equal(market.activeInstitutionalPolicy(clock.now).version, BASE_POLICY.version);
  const c = market.checkpoint();
  const replayed = new MarketService({tenants: TENANTS, config, journal: market.journal, clock: () => clock.now});
  assert.equal(replayed.journal.read().at(-1).command.payload.state_hash, c.state_hash);
  assert.deepEqual(replayed.s.complianceCases, market.s.complianceCases);
});

test('verification adapter fails closed on outage, timeout, old generation, spoofed source and rejected input', async () => {
  const {execute, market} = await environment();
  const request = {participant_id: buyerId, generation: 1, sequence: 2};
  const provider = createMockProviders().KYC;
  await assert.rejects(verifyWithDeadline(provider, {...request, scenario: 'OUTAGE'}, T0), {code: 'VERIFICATION_PROVIDER_UNAVAILABLE'});
  await assert.rejects(verifyWithDeadline(provider, {...request, scenario: 'TIMEOUT'}, T0, 10), {code: 'VERIFICATION_PROVIDER_TIMEOUT'});
  const body = await verifyWithDeadline(provider, {...request, scenario: 'CLEAR'}, T0);
  assert.equal(codeOf(() => execute(A.relay, 'INGEST_VERIFICATION_EVENT', {body})), 'VERIFICATION_SOURCE_BLOCKED');
  assert.equal(execute(verification, 'INGEST_VERIFICATION_EVENT', {body}).status, 'APPLIED');
  assert.equal(execute(verification, 'INGEST_VERIFICATION_EVENT', {body}).status, 'DUPLICATE');
  assert.equal(codeOf(() => execute(verification, 'INGEST_VERIFICATION_EVENT', {body: {...body, outcome: 'ADVERSE'}})), 'VERIFICATION_EVENT_CONFLICT');
  execute(A.risk, 'START_PARTICIPANT_REVIEW', {participant_id: buyerId, reason: 'PERIODIC_REVIEW'});
  assert.equal(execute(verification, 'INGEST_VERIFICATION_EVENT', {body: {...body, event_id: 'SYN-VER-STALE'}}).status, 'STALE');
  const stale = await verifyWithDeadline(provider, {...request, generation: 2, scenario: 'EXPIRED'}, T0);
  assert.equal(codeOf(() => execute(verification, 'INGEST_VERIFICATION_EVENT', {body: stale})), 'VERIFICATION_EXPIRY_INVALID');
  assert.equal(codeOf(() => execute(A.admin, 'REGISTER_PARTICIPANT', {participant_id: buyerId, identity_document: 'SENTINEL_PRIVATE_PAYLOAD'})), 'INSTITUTIONAL_INPUT_INVALID');
  assert.equal(JSON.stringify(market.journal.read()).includes('SENTINEL_PRIVATE_PAYLOAD'), false);
  assert.doesNotThrow(() => new MarketService({tenants: TENANTS, config, journal: market.journal}));
});

test('derived indexes and scheduled expiry survive rollback, snapshot recovery and full replay', async () => {
  const journal = new MemoryJournal(), snapshots = new MemorySnapshotStore();
  const {execute, market, clock} = await environment({journal, snapshots});
  const listing = market.listListings()[0];
  const rfq = execute(A.buyer, 'CREATE_RFQ', rfqInput).rfq;
  const response = execute(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '14.2', valid_for_ms: 60000}).response;
  market.checkpoint();
  clock.now += 60001;
  const reopen = new MarketService({tenants: TENANTS, config, journal, snapshots, clock: () => clock.now});
  assert.equal(reopen.recovery.mode, 'SNAPSHOT');
  assert.equal(reopen.orderOfListing(listing.listing_id).listing_id, listing.listing_id);
  const append = journal.append;
  journal.append = () => { throw Object.assign(new Error('Injected append failure'), {code: 'JOURNAL_UNAVAILABLE'}); };
  assert.throws(() => reopen.runMaintenance(), {code: 'JOURNAL_UNAVAILABLE'});
  assert.equal(reopen.s.rfqResponses.get(response.response_id).status, 'OPEN');
  journal.append = append;
  assert.deepEqual(reopen.runMaintenance().closed.responses, [response.response_id]);
  assert.equal(reopen.runMaintenance(), null);
  assert.equal(reopen.s.rfqResponses.get(response.response_id).status, 'LAPSED');
  const replayed = new MarketService({tenants: TENANTS, config, journal, clock: () => clock.now});
  assert.deepEqual(replayed.s.rfqResponses, reopen.s.rfqResponses);
  assert.equal(replayed.invariants().ok, true);
});

test('fsync failure rolls back approval or admission changes and file hash tampering refuses startup', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'naft-cx3-'));
  let failNext = false;
  let journal;
  try {
    journal = new FileJournal(directory);
    const {execute, market} = await environment({journal});
    journal.io = {...journal.io, fsyncSync(fd) {
      if (failNext) { failNext = false; throw new Error('synthetic fsync failure'); }
      return fsyncSync(fd);
    }};
    failNext = true;
    assert.equal(codeOf(() => execute(A.risk, 'DECIDE_PARTICIPANT', {...review, participant_id: buyerId})), 'JOURNAL_UNAVAILABLE');
    assert.equal(market.participantFor(A.buyer).status, 'VERIFIED');
    journal.close();
    journal = new FileJournal(directory);
    const restored = new MarketService({tenants: TENANTS, config, journal});
    assert.equal(restored.participantFor(A.buyer).status, 'VERIFIED');
    journal.close();
    const path = join(directory, 'journal.jsonl');
    const lines = readFileSync(path, 'utf8').split('\n');
    const row = JSON.parse(lines[lines.length - 2]); row.execution_version = 99;
    lines[lines.length - 2] = JSON.stringify(row);
    writeFileSync(path, lines.join('\n'));
    assert.throws(() => { journal = new FileJournal(directory); new MarketService({tenants: TENANTS, config, journal}); }, /JOURNAL_CHAIN_BROKEN/);
  } finally {
    journal?.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a Phase II RFQ and checkpoint replay under strict mode and expiry becomes an event of the current institutional version (4)', () => {
  const journal = new MemoryJournal(), snapshots = new MemorySnapshotStore();
  const legacy = new MarketService({tenants: TENANTS, journal, snapshots, clock: () => T0});
  seedSandbox(legacy, {fixtures});
  const request = legacy.execute(A.buyer, {type: 'CREATE_RFQ', payload: rfqInput, idempotency_key: 'legacy-rfq-create'}).rfq;
  const {response} = legacy.execute(A.seller, {type: 'RESPOND_RFQ', payload: {rfq_id: request.rfq_id, price: '14.20', valid_for_ms: 60000},
    idempotency_key: 'legacy-response-create'});
  const checkpoint = legacy.checkpoint();
  assert.equal(journal.read().some(row => row.execution_version), false);
  const market = new MarketService({tenants: TENANTS, journal, snapshots, config, clock: () => T0 + 60001});
  assert.equal(market.recovery.mode, 'SNAPSHOT');
  assert.deepEqual(market.runMaintenance().closed.responses, [response.response_id]);
  assert.equal(journal.read()[checkpoint.journal_seq + 1].execution_version, 4);
  const replay = new MarketService({tenants: TENANTS, journal, config});
  assert.equal(replay.s.rfqResponses.get(response.response_id).status, 'LAPSED');
  assert.equal(replay.invariants().ok, true);
});

test('human clearance authorizes only the reviewed transaction context and command key', async () => {
  const {execute, market} = await environment();
  const rules = {...BASE_POLICY, version: 'SYN-POLICY-CASE-TEST', review_quantity_atoms: '2'};
  execute(A.admin, 'PUBLISH_INSTITUTIONAL_POLICY', {rules, effective_at_ms: T0});
  const idempotency_key = 'specific-review-key';
  const body = {...order, price: '1'};
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', body, {idempotency_key})), 'TRANSACTION_RISK_HUMAN_REVIEW');
  const [record] = market.s.complianceCases.values();
  for (const action of ['ASSIGN', 'CLEAR']) execute(A.risk, 'ACT_ON_COMPLIANCE_CASE',
    {case_id: record.case_id, action, reason: 'REVIEW_COMPLETE', evidence_reference: hash});
  execute(A.buyer, 'ACT_ON_COMPLIANCE_CASE', {case_id: record.case_id, action: 'ADD_EVIDENCE', reason: 'SIGNAL_REVIEW', evidence_reference: hash});
  assert.equal(codeOf(() => execute(A.buyer, 'PLACE_ORDER', body)), 'TRANSACTION_RISK_HUMAN_REVIEW');
  assert.equal(execute(A.buyer, 'PLACE_ORDER', body, {idempotency_key}).order.status, 'OPEN');
});
