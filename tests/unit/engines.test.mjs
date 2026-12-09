// Pricing, matching, evidence gateway, risk planner, settlement modes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {newPricingState, prepareFx, preparePeg, pricingHealth, convert, quoteSimulatedStableUnits} from '../../packages/pricing-engine/pricing.mjs';
import {newBook, insertionIndex, planMatch} from '../../packages/matching-engine/order-book.mjs';
import {verifyCompilerEnvelope, verifyBlueCarbonReceipt, preparePin, graphReaches, redactedView} from '../../packages/evidence-gateway/gateway.mjs';
import {sequenceDecision, resolveImpact, signEvent, verifyEventSignature, validateEventBody} from '../../packages/risk-engine/risk.mjs';
import {createSettlementAdapter, assertMarketCanSettleWith, fillAmounts, buyReservation} from '../../packages/settlement-engine/settlement.mjs';
import {createTestnetAdapter} from '../../adapters/stablecoin/testnet.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {fixtures} from '../helpers.mjs';

const code = fn => { try { fn(); return null; } catch (e) { return e.code; } };
const T = 1_800_000_000_000;

test('pricing health halts on missing, expired, deviating and anomalous feeds', () => {
  const s = newPricingState(), src = 'USER_ASSUMPTION_NOT_MARKET_DATA';
  assert.deepEqual(pricingHealth(s, 'SIM-USDC', T).reasons, ['PEG_FEED_MISSING', 'FX_FEED_MISSING']);
  s.fx.set('USD/JPY', prepareFx(s, {rate: '150', source: src, ttl_ms: 60000, confidence: 'LOW'}, T));
  s.pegs.set('SIM-USDC', preparePeg(s, {currency: 'SIM-USDC', value: '1.0000', source: src, ttl_ms: 60000, confidence: 'LOW'}, T));
  assert.equal(pricingHealth(s, 'SIM-USDC', T).status, 'OK');
  assert.deepEqual(pricingHealth(s, 'SIM-USDC', T + 60001).reasons, ['PEG_FEED_EXPIRED', 'FX_FEED_EXPIRED']);
  s.pegs.set('SIM-USDC', preparePeg(s, {currency: 'SIM-USDC', value: '0.9940', source: src, ttl_ms: 60000, confidence: 'LOW'}, T));
  assert.deepEqual(pricingHealth(s, 'SIM-USDC', T).reasons, ['PEG_DEVIATION']);
  s.pegs.set('SIM-USDC', preparePeg(s, {currency: 'SIM-USDC', value: '0.9950', source: src, ttl_ms: 60000, confidence: 'LOW'}, T));
  assert.equal(pricingHealth(s, 'SIM-USDC', T).status, 'OK', '50 bps is inside the band');
  const jump = prepareFx(s, {rate: '190', source: src, ttl_ms: 60000, confidence: 'LOW'}, T);
  assert.equal(jump.anomaly, true);
  s.fx.set('USD/JPY', jump);
  assert.deepEqual(pricingHealth(s, 'SIM-USDC', T).reasons, ['FX_ANOMALY_UNCONFIRMED']);
  assert.equal(code(() => prepareFx(s, {rate: '150', source: 'LIVE_ORACLE', ttl_ms: 60000, confidence: 'LOW'}, T)), 'LIVE_FEEDS_NOT_SUPPORTED');
});
test('conversions are exact through the declared feeds and rounding', () => {
  const s = newPricingState(), src = 'USER_ASSUMPTION_NOT_MARKET_DATA';
  s.fx.set('USD/JPY', prepareFx(s, {rate: '150.25', source: src, ttl_ms: 60000, confidence: 'LOW'}, T));
  s.pegs.set('SIM-USDC', preparePeg(s, {currency: 'SIM-USDC', value: '1', source: src, ttl_ms: 60000, confidence: 'LOW'}, T));
  s.pegs.set('SIM-JPYC', preparePeg(s, {currency: 'SIM-JPYC', value: '1', source: src, ttl_ms: 60000, confidence: 'LOW'}, T));
  assert.equal(convert(s, 1000000n, 'SIM-USDC', 'JPY'), 150n);                       // 150.25 HALF_EVEN -> 150
  assert.equal(convert(s, 3000n, 'JPY', 'SIM-USDC'), 19966722n);                      // matches quoteSimulatedStableUnits
  assert.equal(quoteSimulatedStableUnits('3000', '150.25', '1.00'), '19.966722');
  assert.equal(convert(s, 10n ** 18n, 'SIM-JPYC', 'JPY'), 1n);
  assert.equal(convert(s, 1000000n, 'SIM-USDC', 'SIM-JPYC'), 150250000000000000000n);
});
test('order book: price-time priority, partial fills only when divisible, self-trade prevention', () => {
  const book = newBook('AST-000001', 'SIM-USDC'), orders = new Map();
  const add = (id, side, price, remaining, tenant, seq) => { orders.set(id, {remaining, tenant}); const list = side === 'BUY' ? book.bids : book.asks, e = {order_id: id, price, seq}; list.splice(insertionIndex(list, side, e), 0, e); };
  add('A1', 'SELL', 10n, 5n, 'S1', 1); add('A2', 'SELL', 9n, 5n, 'S2', 2); add('A3', 'SELL', 9n, 5n, 'S3', 3); add('A4', 'SELL', 11n, 5n, 'S4', 4);
  assert.deepEqual(book.asks.map(e => e.order_id), ['A2', 'A3', 'A1', 'A4']);
  const get = id => orders.get(id);
  assert.deepEqual(planMatch({side: 'BUY', price: 10n, remaining: 12n, tenant: 'B'}, book, get, true).fills.map(f => [f.maker_order_id, f.quantity, f.price]), [['A2', 5n, 9n], ['A3', 5n, 9n], ['A1', 2n, 10n]]);
  assert.deepEqual(planMatch({side: 'BUY', price: 10n, remaining: 12n, tenant: 'B'}, book, get, false).fills, [], 'indivisible: no size match, no fill');
  assert.deepEqual(planMatch({side: 'BUY', price: 10n, remaining: 5n, tenant: 'B'}, book, get, false).fills.map(f => f.maker_order_id), ['A2']);
  const stp = planMatch({side: 'BUY', price: 10n, remaining: 12n, tenant: 'S3'}, book, get, true);
  assert.deepEqual([stp.fills.map(f => f.maker_order_id), stp.self_trade_prevented, stp.remaining], [['A2'], true, 7n]);
  assert.equal(planMatch({side: 'BUY', price: 8n, remaining: 1n, tenant: 'B'}, book, get, true).fills.length, 0);
});
test('fees on cumulative notional: partial fills never exceed the buy reservation', () => {
  const reserved = buyReservation(1000001n, 7n, 0, 30);
  let cum = 0n, fees = 0n, spent = 0n;
  for (const [price, q] of [[1000000n, 1n], [999999n, 3n], [1000001n, 3n]]) {
    const a = fillAmounts({price, quantity: q, quantityDecimals: 0, buyerFeeBps: 30, sellerFeeBps: 30, buyerCumNotional: cum, buyerFeesCharged: fees, sellerCumNotional: 0n, sellerFeesCharged: 0n});
    cum += a.notional; fees += a.buyer_fee; spent += a.buyer_pays;
  }
  assert.ok(spent <= reserved, spent + ' <= ' + reserved);
});
test('evidence gateway: every NaFT envelope verifies; tampering and wrong pins are rejected', () => {
  const {bundle, pins} = fixtures, pinMap = new Map(pins.map(p => [p.package_hash, preparePin(p)]));
  const opt = env => ({pin: pinMap.get(env.package_hash), source_repository: bundle.source_repository, source_commit: bundle.source_commit});
  for (const p of bundle.packages.concat(bundle.successors)) assert.equal(verifyCompilerEnvelope(p.envelope, opt(p.envelope)).ok, true, p.claim_id);
  const env = structuredClone(bundle.packages[0].envelope);
  assert.ok(verifyCompilerEnvelope(env, Object.assign(opt(env), {source_commit: '0'.repeat(40)})).failures.includes('SOURCE_COMMIT_PINNED'));
  env.document.calculation.result = '999';
  assert.deepEqual(verifyCompilerEnvelope(env, opt(bundle.packages[0].envelope)).failures, ['SHA256_CANONICAL_DOCUMENT']);
  env.package_hash = hashObject(env.document);                    // attacker re-seals the envelope
  const resealed = verifyCompilerEnvelope(env, Object.assign(opt(bundle.packages[0].envelope), {pin: pinMap.get(bundle.packages[0].envelope.package_hash)}));
  assert.ok(resealed.failures.includes('PINNED_THROUGH_INDEPENDENT_PATH'));
  const forgedPin = preparePin(Object.assign({}, pins[0], {package_hash: env.package_hash}));   // even with a matching pin, the boundary check fails
  assert.ok(verifyCompilerEnvelope(env, {pin: forgedPin, source_repository: bundle.source_repository, source_commit: bundle.source_commit}).failures.includes('RESEARCH_BOUNDARY'));
  const m = structuredClone(bundle.packages[0].envelope); m.document.evidence_manifests[0].content_hash = 'f'.repeat(64); m.package_hash = hashObject(m.document);
  assert.ok(verifyCompilerEnvelope(m, {pin: preparePin(Object.assign({}, pins[0], {package_hash: m.package_hash})), source_repository: bundle.source_repository, source_commit: bundle.source_commit}).failures.includes('EVIDENCE_MANIFEST_HASHES'));
  const g = structuredClone(bundle.packages[0].envelope); g.document.provenance_graph.edges.pop(); g.package_hash = hashObject(g.document);
  assert.ok(verifyCompilerEnvelope(g, {pin: preparePin(Object.assign({}, pins[0], {package_hash: g.package_hash})), source_repository: bundle.source_repository, source_commit: bundle.source_commit}).failures.includes('PROVENANCE_GRAPH'));
  const mk = structuredClone(bundle.packages[0].envelope);
  assert.ok(verifyCompilerEnvelope(mk, Object.assign(opt(mk), {pin: Object.assign({}, pinMap.get(mk.package_hash), {methodology_key: 'NAFT-SYNTHETIC@2'})})).failures.includes('METHODOLOGY_VERSION_BINDING'));
  assert.equal(code(() => verifyCompilerEnvelope({package_hash: 'x'}, opt(env))), 'ENVELOPE_SHAPE');
});
test('human decision bindings inside an envelope are re-checked', () => {
  const {bundle, pins} = fixtures, env = structuredClone(bundle.packages[0].envelope), d = env.document;
  const binding = {claim_id: d.claim_id, run_id: 'RUN-1', exception_code: 'exceptions:expert', input_fingerprint: d.input_fingerprint, pack_hash: d.methodology.pack_hash, reviewer: 'reviewer', reason: 'Synthetic rationale with enough detail to pass.', decision: 'ACCEPT'};
  d.human_decisions = [Object.assign({}, binding, {decision_hash: hashObject(binding)})];
  env.package_hash = hashObject(d);
  const pin = preparePin(Object.assign({}, pins[0], {package_hash: env.package_hash}));
  const ok = verifyCompilerEnvelope(env, {pin, source_repository: bundle.source_repository, source_commit: bundle.source_commit});
  assert.equal(ok.ok, true); assert.deepEqual(ok.record.human_decisions, [{exception_code: 'exceptions:expert', decision: 'ACCEPT', binding_valid: true, reviewer_identity_verified: false}]);
  d.human_decisions[0].decision = 'REJECT'; env.package_hash = hashObject(d);
  const bad = verifyCompilerEnvelope(env, {pin: preparePin(Object.assign({}, pins[0], {package_hash: env.package_hash})), source_repository: bundle.source_repository, source_commit: bundle.source_commit});
  assert.ok(bad.failures.includes('HUMAN_DECISION_BINDINGS'));
});
test('redacted evidence view exposes no farmer or field identifiers; graph reachability', () => {
  const {bundle, pins} = fixtures, env = bundle.packages[0].envelope;
  const r = verifyCompilerEnvelope(env, {pin: preparePin(pins.find(p => p.package_hash === env.package_hash)), source_repository: bundle.source_repository, source_commit: bundle.source_commit}).record;
  const view = JSON.stringify(redactedView(Object.assign({status: 'CURRENT'}, r), 'k'));
  for (const secret of ['FARMER-DEMO', 'FIELD-NFTM', 'area_ha', 'normalized_data', 'SYNTHETIC-PROGRAM']) assert.ok(!view.includes(secret), secret);
  assert.equal(graphReaches(r, 'evidence:' + r.evidence_ids[0]), true);
  assert.equal(graphReaches(r, 'evidence:not-there'), false);
  assert.equal(graphReaches({graph: null, claim_ids: ['x']}, 'evidence:a'), null);
});
test('BlueCarbon Bridge v1 receipts still verify through the gateway', () => {
  const pin = preparePin(fixtures.pins.find(p => p.kind === 'NAFT_BLUECARBON_RECEIPT'));
  const r = verifyBlueCarbonReceipt(fixtures.receipt, pin);
  assert.equal(r.record.package_hash, fixtures.receipt.receipt_hash);
  const t = structuredClone(fixtures.receipt); t.formal_certification = true;
  assert.equal(code(() => verifyBlueCarbonReceipt(t, pin)), 'RECEIPT_RECEIPT_DIGEST_MISMATCH');
});
test('event sequences: in order, gap, late fill, replay', () => {
  let s = undefined, d = sequenceDecision(s, 1);
  assert.equal(d.kind, 'IN_ORDER'); s = d.next_state;
  d = sequenceDecision(s, 3); assert.deepEqual([d.kind, d.next_state.gap_open, d.next_state.missing], ['AHEAD_GAP', true, [2]]); s = d.next_state;
  assert.equal(sequenceDecision(s, 3).kind, 'REPLAYED_SEQUENCE');
  assert.equal(sequenceDecision(s, 1).kind, 'REPLAYED_SEQUENCE', 'an already processed sequence cannot be replayed under a new event id');
  d = sequenceDecision(s, 2); assert.deepEqual([d.kind, d.next_state.gap_open, d.next_state.next_expected], ['LATE_FILL', false, 4]); s = d.next_state;
  assert.equal(sequenceDecision(s, 2).kind, 'REPLAYED_SEQUENCE');
  d = sequenceDecision(s, 6); assert.deepEqual(d.next_state.missing, [4, 5]); s = d.next_state;
  d = sequenceDecision(s, 5); assert.deepEqual([d.kind, d.next_state.gap_open, d.next_state.missing], ['AHEAD_GAP', true, [4]]); s = d.next_state;
  d = sequenceDecision(s, 4); assert.deepEqual([d.kind, d.next_state.gap_open, d.next_state.next_expected], ['LATE_FILL', false, 7]);
});
test('event signatures: HMAC over timestamp and canonical body, bounded window', () => {
  const secret = 'x'.repeat(40), body = validateEventBody({event_id: 'evt-0001', source: 'naft-core:Takzin1/NaFT', sequence: 1, type: 'EVIDENCE_REVOKED', reason: 'r', subject: {claim_ids: ['A']}});
  const sig = signEvent(secret, T, body);
  assert.equal(code(() => verifyEventSignature(secret, {timestamp_ms: T, signature: sig, body}, T + 1000)), null);
  assert.equal(code(() => verifyEventSignature(secret, {timestamp_ms: T, signature: sig, body: Object.assign({}, body, {sequence: 2})}, T)), 'EVENT_SIGNATURE_INVALID');
  assert.equal(code(() => verifyEventSignature(secret, {timestamp_ms: T, signature: sig, body}, T + 10 * 60 * 1000)), 'EVENT_TIMESTAMP_OUTSIDE_WINDOW');
  assert.equal(code(() => verifyEventSignature('short', {timestamp_ms: T, signature: sig, body}, T)), 'INTERNAL_EVENT_SECRET_NOT_CONFIGURED');
  assert.equal(code(() => validateEventBody({event_id: 'evt-0002', source: 's/x', sequence: 1, type: 'CERTIFIED', reason: 'r', subject: {}})), 'INVALID_INPUT:event.type:ENUM');
});
test('impact resolution: dependency-scoped, strongest classification, unknown scope fails safe', () => {
  const assets = [{asset_id: 'AST-000001', evidence: {research_claim_id: 'C1', package_hash: 'p1'}, registry: {registry_serial: 'SYN-1'}}, {asset_id: 'AST-000002', evidence: {research_claim_id: 'C2', package_hash: 'p2'}, registry: {registry_serial: 'SYN-2'}}];
  const lookups = {assetsByClaim: c => assets.filter(a => a.evidence.research_claim_id === c), assetsByPackage: h => assets.filter(a => a.evidence.package_hash === h), currentPackages: () => [],
    graphReaches: () => false, asset: id => assets.find(a => a.asset_id === id), assetBySerial: s => assets.find(a => a.registry.registry_serial === s)};
  const r = resolveImpact({type: 'METHODOLOGY_CHANGED', subject: {}, analysis: {claims: [{claim_id: 'C1', classification: 'PROVENANCE_ONLY'}, {claim_id: 'C2', classification: 'UNAFFECTED'}]}}, lookups);
  assert.deepEqual(r.affected.map(a => [a.asset_id, a.classification, a.requires_human]), [['AST-000001', 'PROVENANCE_ONLY', false]]);
  assert.equal(resolveImpact({type: 'EVIDENCE_REVOKED', subject: {}}, lookups).unknown_scope, true);
  assert.equal(resolveImpact({type: 'OWNERSHIP_VERIFICATION_EXPIRED', subject: {claim_ids: ['C1']}}, lookups).unknown_scope, true, 'asset-scoped events need asset or serial subjects');
  assert.deepEqual(resolveImpact({type: 'REGISTRY_STATUS_CHANGED', subject: {registry_serials: ['SYN-2']}}, lookups).affected.map(a => a.asset_id), ['AST-000002']);
  assert.equal(resolveImpact({type: 'EVIDENCE_REVOKED', subject: {claim_ids: ['C1']}}, lookups).affected[0].requires_human, true);
});
test('settlement modes: only SIMULATED can settle; PRODUCTION does not exist; testnet is gated and empty', () => {
  assert.equal(assertMarketCanSettleWith(createSettlementAdapter('SIMULATED')).mode, 'SIMULATED');
  assert.equal(code(() => createSettlementAdapter('PRODUCTION')), 'PRODUCTION_SETTLEMENT_NOT_IMPLEMENTED');
  assert.equal(code(() => assertMarketCanSettleWith(createSettlementAdapter('TESTNET'))), 'ONLY_SIMULATED_SETTLEMENT_IS_ENABLED');
  const t = createTestnetAdapter({approval: {scope: 'TESTNET_ONLY', approved_by: 'owner', chain_id: 11155111, approved_at: '2026-11-30T00:00:00Z'}});
  assert.deepEqual(t.tokenStatus('USDC', 11155111), {status: 'UNAVAILABLE', reason: 'ALLOWLIST_EMPTY_NO_VERIFIED_OFFICIAL_SOURCE'});
  assert.equal(createTestnetAdapter().tokenStatus('USDC', 1).reason, 'TESTNET_NOT_APPROVED');
  assert.equal(t.simulate().status, 'NOT_IMPLEMENTED');
  const allow = {schema: 'nftm-testnet-token-allowlist/1', tokens: [{symbol: 'TEST', chain_id: 11155111, contract_address: '0x' + '1'.repeat(40), decimals: 6, issuer: 'x', official_source_url: 'https://example.invalid', verified_on: '2026-11-30', testnet: true}]};
  const t2 = createTestnetAdapter({approval: {scope: 'TESTNET_ONLY', approved_by: 'owner', chain_id: 11155111, approved_at: '2026-11-30T00:00:00Z'}, allowlist: allow});
  assert.equal(t2.buildTransferIntent({symbol: 'TEST', chain_id: 11155111, to: '0x' + '2'.repeat(40), amount_minor: '5'}).status, 'INTENT_ONLY_NOT_SUBMITTED');
  assert.equal(t2.tokenStatus('TEST', 1).status, 'UNAVAILABLE');
});
