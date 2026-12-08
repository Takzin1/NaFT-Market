// Market service: the Definition-of-Done flow and its negative boundaries, at command level.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {newMarket, A, fixtures, codeOf, successorOf, T0} from '../helpers.mjs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal, MemoryJournal} from '../../packages/market-core/journal.mjs';
import {TENANTS, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';

const pkg = i => fixtures.bundle.packages[i];

test('Definition of Done: import → verify → register → list → quote → buy → match → settle → event → targeted suspension → history kept → re-verify → resume', () => {
  const {market, ex, assets, event, ingest, importPackage} = newMarket();
  // 1-2. Evidence imported and verified during seeding through the normal command path.
  const evidence = market.getEvidence(pkg(0).envelope.package_hash, A.buyer);   // linked to a registered asset, so a buyer may see it
  assert.equal(evidence.status, 'CURRENT'); assert.equal(evidence.eligible, true);
  // 3. Independent synthetic asset: quantity declared by the registrant, research estimate not copied.
  const a = market.getAsset(assets[0].asset_id);
  assert.deepEqual([a.synthetic, a.certification_status, a.research_estimate.status, a.registry.registry_id], [true, 'NOT_CERTIFIED', 'NOT_COPIED', 'NFTM-SYNTHETIC-REGISTRY']);
  // 4. Listed (seed placed a SIM-USDC sell order).
  assert.equal(market.orderBook(a.asset_id, 'SIM-USDC', 'T-FOOD').asks.length, 1);
  // 5. Quote
  const q = ex(A.buyer, 'REQUEST_QUOTE', {asset_id: a.asset_id, side: 'BUY', currency: 'SIM-USDC', quantity: '10'});
  assert.deepEqual([q.estimated_notional, q.fee, q.estimated_total, q.liquidity, q.not_an_offer], ['142', '0.426', '142.426', 'SUFFICIENT_AT_QUOTE_TIME', true]);
  // 6-8. Buy, match, simulated settlement in the internal ledger.
  const before = market.wallet(A.buyer).balances['SIM-USDC'].available;
  const buy = ex(A.buyer, 'PLACE_ORDER', {asset_id: a.asset_id, side: 'BUY', currency: 'SIM-USDC', price: '14.50', quantity: '10', quote_id: q.quote_id});
  assert.equal(buy.order.status, 'FILLED');
  assert.deepEqual(buy.trades.map(t => [t.price, t.quantity, t.settlement_status]), [['14.2', '10', 'SETTLED']], 'executes at the resting (maker) price');
  assert.equal(before, '20000'); assert.equal(market.wallet(A.buyer).balances['SIM-USDC'].available, '19857.574');
  assert.equal(market.portfolio(A.buyer).holdings.find(h => h.asset_id === a.asset_id).available, '10');
  const settlementId = buy.trades[0].settlement_id;
  assert.equal(market.getSettlement(settlementId, A.buyer).real_value_transfer, false);
  // 9-10. NaFT evidence revocation affects only the asset that depends on it.
  const r = ingest(event(1));
  assert.deepEqual([r.status, r.affected_assets, r.safe_mode], ['APPLIED', [a.asset_id], null]);
  assert.equal(r.cancelled_orders.length, 1, 'remaining listing on the affected asset cancelled');
  const views = market.listAssets();
  assert.deepEqual(views.filter(v => v.market_status === 'SUSPENDED').map(v => v.asset_id), [a.asset_id]);
  assert.ok(views.filter(v => v.asset_id !== a.asset_id).every(v => v.tradability.tradable), 'other assets keep trading');
  assert.equal(codeOf(() => ex(A.buyer2, 'PLACE_ORDER', {asset_id: a.asset_id, side: 'BUY', currency: 'SIM-USDC', price: '15', quantity: '1'})), 'ASSET_NOT_TRADABLE');
  assert.ok(market.getAsset(a.asset_id).suspension.reasons[0].event_type === 'EVIDENCE_REVOKED');
  // 11. Settled history untouched, risk notice attached.
  assert.equal(market.getSettlement(settlementId, A.buyer).status, 'SETTLED');
  assert.equal(market.tradesList({asset_id: a.asset_id}).length, 1);
  assert.ok(market.riskAlerts().some(x => x.kind === 'SETTLED_TRADE_RISK_NOTICE' && x.settlement_id === settlementId));
  // 12. Replacement evidence (NaFT successor), human decision, back on the market.
  const rv = market.reverifications().find(x => x.asset_id === a.asset_id);
  assert.deepEqual(rv.unmet_preconditions, ['SUCCESSOR_PACKAGE_LINKABLE', 'ASSET_EVIDENCE_ELIGIBLE']);
  assert.equal(codeOf(() => ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv.request_id, decision: 'RESUME', reason: 'Trying to resume before replacement evidence.'})), 'REVERIFICATION_PRECONDITIONS_UNMET');
  importPackage(successorOf(pkg(0).claim_id, 'NAFT-SYNTHETIC@1').envelope);
  assert.equal(market.getAsset(a.asset_id).market_status, 'SUSPENDED', 'a semantic change never resumes without a human');
  assert.equal(codeOf(() => ex(A.seller, 'DECIDE_REVERIFICATION', {request_id: rv.request_id, decision: 'RESUME', reason: 'Seller must not decide its own re-verification.'})), 'ROLE_BLOCKED');
  const d = ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv.request_id, decision: 'RESUME', reason: 'Replacement evidence verified against the pinned hash; synthetic sandbox.'});
  assert.equal(d.asset_resumed, true);
  const after = market.getAsset(a.asset_id);
  assert.deepEqual([after.market_status, after.tradability.tradable, after.evidence.package_hash], ['LISTABLE', true, successorOf(pkg(0).claim_id, 'NAFT-SYNTHETIC@1').envelope.package_hash]);
  assert.equal(after.evidence.history.length, 2);
  assert.ok(ex(A.buyer, 'PLACE_ORDER', {asset_id: a.asset_id, side: 'SELL', currency: 'SIM-USDC', price: '15', quantity: '10'}).order.status === 'OPEN');
  assert.equal(market.invariants().ok, true, JSON.stringify(market.invariants()));
});

test('methodology change: semantic vs provenance-only, automatic eligibility recheck, blocked successors', () => {
  const {market, ex, assets, event, ingest, importPackage} = newMarket();
  const r = ingest(event(0));
  assert.equal(r.affected_assets.length, 4, 'all four NAFT-SYNTHETIC@1 assets are affected; the BlueCarbon-backed asset is not');
  assert.equal(market.getAsset(assets[4].asset_id).tradability.tradable, true);
  const rvs = market.reverifications();
  const byAsset = id => rvs.find(x => x.asset_id === id);
  assert.deepEqual(assets.slice(0, 4).map(a => byAsset(a.asset_id).classification), ['PROVENANCE_ONLY', 'PROVENANCE_ONLY', 'SEMANTIC_CHANGE', 'SEMANTIC_CHANGE']);
  // Provenance-only: importing the verified v2 successor resumes automatically.
  const res = importPackage(successorOf(pkg(0).claim_id, 'NAFT-SYNTHETIC@2').envelope);
  assert.deepEqual(res.progressed_reverifications.map(p => [p.asset_id, p.resumed]), [[assets[0].asset_id, true]]);
  assert.equal(market.getAsset(assets[0].asset_id).methodology_key, 'NAFT-SYNTHETIC@2');
  // A successor for a different methodology than the event targets is not linkable.
  importPackage(successorOf(pkg(1).claim_id, 'NAFT-SYNTHETIC@2').envelope);
  assert.equal(market.getAsset(assets[1].asset_id).market_status, 'LISTABLE');
  // Semantic change whose successor is EVIDENCE_REQUIRED cannot resume, even by a human.
  importPackage(successorOf(pkg(2).claim_id, 'NAFT-SYNTHETIC@2').envelope);
  const rv2 = byAsset(assets[2].asset_id);
  assert.deepEqual(market.reverifications().find(x => x.request_id === rv2.request_id).unmet_preconditions, ['ASSET_EVIDENCE_ELIGIBLE']);
  assert.equal(codeOf(() => ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv2.request_id, decision: 'RESUME', reason: 'Attempt to resume with an EVIDENCE_REQUIRED package.'})), 'REVERIFICATION_PRECONDITIONS_UNMET');
  // Semantic change with an eligible successor resumes after a human decision.
  importPackage(successorOf(pkg(3).claim_id, 'NAFT-SYNTHETIC@2').envelope);
  const rv3 = byAsset(assets[3].asset_id);
  assert.equal(market.getAsset(assets[3].asset_id).market_status, 'SUSPENDED');
  assert.equal(ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv3.request_id, decision: 'RESUME', reason: 'v2 package re-evaluated without outstanding issues.'}).asset_resumed, true);
  assert.equal(ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv2.request_id, decision: 'DELIST', reason: 'Required sensor evidence absent under v2; delisted.'}).status, 'DELISTED');
  assert.equal(market.invariants().ok, true);
});

test('event delivery: duplicate, replayed sequence, gap (fail safe), late fill, out of order', () => {
  const {market, ex, assets, event, ingest} = newMarket();
  const first = event(1, {sequence: 1});
  ingest(first);
  assert.equal(ingest(first).status, 'DUPLICATE_EVENT_IGNORED');
  assert.equal(codeOf(() => ingest(Object.assign({}, first, {event_id: 'naft:replay-attempt'}))), 'EVENT_SEQUENCE_CONFLICT');
  // Sequence 3 arrives before 2: every asset from that source is suspended until a human reviews.
  const third = event(0, {sequence: 3, event_id: 'naft:evt-3'});
  const r3 = ingest(third);
  assert.equal(r3.safe_mode, 'EVENT_SEQUENCE_GAP');
  assert.equal(r3.affected_assets.length, 4);
  assert.equal(market.getAsset(assets[4].asset_id).market_status, 'LISTABLE', 'BlueCarbon-sourced asset is a different source');
  assert.deepEqual(market.marketStatus().sources[0].missing, [2]);
  const gapRequest = market.reverifications().find(r => r.asset_id === assets[1].asset_id && r.event_id === 'naft:evt-3');
  assert.ok(gapRequest.unmet_preconditions.includes('SOURCE_SEQUENCE_CONTIGUOUS'));
  ingest(event(2, {sequence: 2, event_id: 'naft:evt-2'}));                 // late delivery closes the gap
  assert.equal(market.marketStatus().sources[0].gap_open, false);
  assert.ok(!market.reverifications().find(r => r.request_id === gapRequest.request_id).unmet_preconditions.includes('SOURCE_SEQUENCE_CONTIGUOUS'));
  assert.equal(market.invariants().ok, true);
});

test('unknown impact scope fails safe; asset-scoped events need an asset subject', () => {
  const {market, assets, ingest} = newMarket();
  const r = ingest({event_id: 'naft:unknown-1', source: 'naft-core:Takzin1/NaFT', sequence: 1, type: 'EVIDENCE_REVOKED', reason: 'no subject', subject: {}});
  assert.equal(r.safe_mode, 'UNKNOWN_IMPACT_SCOPE');
  assert.equal(r.affected_assets.length, 4);
  assert.equal(market.getAsset(assets[4].asset_id).market_status, 'LISTABLE');
});

test('ownership verification expiry and registry status change', () => {
  const {market, ex, assets, ingest} = newMarket();
  const id = assets[2].asset_id;
  ingest({event_id: 'reg-own-1', source: 'nftm-synthetic-registry', sequence: 1, type: 'OWNERSHIP_VERIFICATION_EXPIRED', reason: 'mock rights window ended', subject: {asset_ids: [id]}});
  assert.equal(market.getAsset(id).legal_rights_status, 'RIGHTS_EXPIRED');
  const rv = market.reverifications().find(r => r.asset_id === id);
  assert.deepEqual(rv.unmet_preconditions, ['RIGHTS_RECONFIRMED']);
  assert.equal(codeOf(() => ex(A.buyer, 'RECONFIRM_RIGHTS', {asset_id: id})), 'ROLE_BLOCKED');
  ex(A.seller, 'RECONFIRM_RIGHTS', {asset_id: id});
  assert.equal(ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv.request_id, decision: 'RESUME', reason: 'Mock rights reconfirmed by the synthetic registry adapter.'}).asset_resumed, true);
  const id2 = assets[3].asset_id;
  ingest({event_id: 'reg-cancel-1', source: 'nftm-synthetic-registry', sequence: 2, type: 'REGISTRY_STATUS_CHANGED', reason: 'mock cancellation', subject: {registry_serials: ['SYN-AC-2026-0004'], new_registry_status: 'MOCK_CANCELLED'}});
  const rv2 = market.reverifications().find(r => r.asset_id === id2);
  assert.ok(rv2.unmet_preconditions.includes('REGISTRY_ISSUED'));
});

test('double sale, double counting, insufficient balance, indivisible lots, partial fills and conservation', () => {
  const {market, ex, assets} = newMarket();
  const lotB = assets[1].asset_id;                     // indivisible, fully listed by the seed
  assert.equal(codeOf(() => ex(A.seller, 'PLACE_ORDER', {asset_id: lotB, side: 'SELL', currency: 'SIM-JPYC', price: '9000', quantity: '40'})), 'INSUFFICIENT_ASSET_BALANCE', 'already reserved by the first listing');
  assert.equal(codeOf(() => ex(A.buyer, 'PLACE_ORDER', {asset_id: lotB, side: 'BUY', currency: 'SIM-USDC', price: '60', quantity: '10'})), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY');
  const b1 = ex(A.buyer, 'PLACE_ORDER', {asset_id: lotB, side: 'BUY', currency: 'SIM-USDC', price: '56', quantity: '40'});
  assert.equal(b1.trades.length, 1);
  const b2 = ex(A.buyer2, 'PLACE_ORDER', {asset_id: lotB, side: 'BUY', currency: 'SIM-USDC', price: '57', quantity: '40'});
  assert.equal(b2.trades.length, 0, 'the serial lot cannot be sold twice');
  assert.equal(codeOf(() => ex(A.buyer2, 'PLACE_ORDER', {asset_id: assets[0].asset_id, side: 'BUY', currency: 'SIM-USDC', price: '1000', quantity: '60'})), 'INSUFFICIENT_FUNDS');
  // Partial fill on a divisible lot, then cancel releases exactly the unused reservation.
  const p = ex(A.buyer2, 'PLACE_ORDER', {asset_id: assets[0].asset_id, side: 'BUY', currency: 'SIM-USDC', price: '14.20', quantity: '70'});
  assert.deepEqual([p.order.status, p.order.remaining, p.trades[0].quantity], ['PARTIALLY_FILLED', '10', '60']);
  ex(A.buyer2, 'CANCEL_ORDER', {order_id: p.order.order_id});
  assert.equal(market.wallet(A.buyer2).balances['SIM-USDC'].reserved, '2286.84', 'only the still-open lot B bid (57 x 40 + 0.3% fee) remains reserved');
  // Double counting: one research claim backs at most one active asset.
  assert.equal(codeOf(() => ex(A.seller, 'REGISTER_ASSET', {category: 'RICE_METHANE', title: 'dup', quantity: '1', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: 'x', vintage: 2026, project_id: 'PRJ-X', registry_serial: 'SYN-DUP-1', divisible: true,
    evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: pkg(0).envelope.package_hash, research_claim_id: pkg(0).claim_id}})), 'DOUBLE_COUNTING_BLOCKED');
  assert.equal(codeOf(() => ex(A.seller, 'REGISTER_ASSET', {category: 'RICE_METHANE', title: 'dup', quantity: '1', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: 'x', vintage: 2026, project_id: 'PRJ-X', registry_serial: 'SYN-RM-2026-0001', divisible: true,
    evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: pkg(0).envelope.package_hash, research_claim_id: pkg(0).claim_id}})), 'DUPLICATE_REGISTRY_SERIAL');
  assert.equal(codeOf(() => ex(A.buyer, 'REGISTER_ASSET', {category: 'RICE_METHANE', title: 'x', quantity: '1', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: 'x', vintage: 2026, project_id: 'PRJ-X', registry_serial: 'SYN-X-1', divisible: true,
    evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: pkg(5).envelope.package_hash, research_claim_id: pkg(5).claim_id}})), 'ROLE_BLOCKED');
  const inv = market.invariants();
  assert.equal(inv.ok, true, JSON.stringify(inv));
});

test('a delisted asset releases its claim for a new registration; a failed registration leaves no index entry', () => {
  const {market, ex, assets, event, ingest, importPackage} = newMarket();
  ingest(event(0));
  const rv = market.reverifications().find(r => r.asset_id === assets[2].asset_id);
  ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv.request_id, decision: 'DELIST', reason: 'Delisted in the test to free the research claim.'});
  const successor = successorOf(pkg(2).claim_id, 'NAFT-SYNTHETIC@2');
  importPackage(successor.envelope);
  const reg = payload => ex(A.seller, 'REGISTER_ASSET', Object.assign({category: 'SOIL_CARBON', title: 're-registered', quantity: '5', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: 'x', vintage: 2026, project_id: 'PRJ-X', divisible: true,
    evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: successor.envelope.package_hash, research_claim_id: pkg(2).claim_id}}, payload));
  assert.equal(codeOf(() => reg({registry_serial: 'SYN-SC-2026-0003'})), 'DUPLICATE_REGISTRY_SERIAL', 'serials are never reused');
  assert.equal(reg({registry_serial: 'SYN-SC-2026-0099'}).asset.asset_id, 'AST-000006');
  assert.equal(codeOf(() => reg({registry_serial: 'SYN-SC-2026-0100'})), 'DOUBLE_COUNTING_BLOCKED');
  assert.equal(market.s.serialIndex.has('SYN-SC-2026-0100'), false, 'rolled back');
});

test('self-trade prevention, cancellation authorization (IDOR) and roles', () => {
  const {market, ex, assets} = newMarket();
  const id = assets[3].asset_id;
  const own = ex(A.seller, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '12', quantity: '5'});
  assert.deepEqual([own.self_trade_prevented, own.order.status, own.order.cancel_reason], [true, 'CANCELLED', 'SELF_TRADE_PREVENTED']);
  const sellOrder = market.portfolio(A.seller).orders.find(o => o.asset_id === id && o.side === 'SELL');
  assert.equal(codeOf(() => ex(A.buyer, 'CANCEL_ORDER', {order_id: sellOrder.order_id})), 'ORDER_NOT_FOUND', 'another tenant cannot see or cancel the order');
  for (const [actor, type, payload] of [[A.buyer, 'MINT_SIM_FUNDS', {tenant_id: 'T-FOOD', currency: 'SIM-USDC', amount: '1'}], [A.risk, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '1', quantity: '1'}],
    [A.admin, 'DECIDE_REVERIFICATION', {request_id: 'RVR-000001', decision: 'RESUME', reason: 'x'.repeat(25)}], [A.buyer, 'INGEST_IMPACT_EVENT', {body: {}}], [A.seller, 'HALT_MARKET', {reason: 'not allowed here'}]]) {
    assert.equal(codeOf(() => ex(actor, type, payload)), 'ROLE_BLOCKED', type);
  }
  assert.ok(market.s.audit.entries.some(e => e.action === 'REJECTED:MINT_SIM_FUNDS' && e.payload.code === 'ROLE_BLOCKED'), 'rejections are audited');
  assert.equal(codeOf(() => market.getSettlement('STL-000001', A.buyer2)), 'SETTLEMENT_NOT_FOUND');
});

test('idempotency: replay returns the same result, a reused key with another request is refused', () => {
  const {market, ex, assets} = newMarket();
  const payload = {asset_id: assets[3].asset_id, side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '5'};
  const r1 = ex(A.buyer, 'PLACE_ORDER', payload, 'client-key-00000001'), r2 = ex(A.buyer, 'PLACE_ORDER', payload, 'client-key-00000001');
  assert.equal(r2.idempotent_replay, true); assert.equal(r2.order.order_id, r1.order.order_id);
  assert.equal(market.tradesList({asset_id: assets[3].asset_id}).length, 1, 'no second trade');
  assert.equal(codeOf(() => ex(A.buyer, 'PLACE_ORDER', Object.assign({}, payload, {quantity: '6'}), 'client-key-00000001')), 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST');
  assert.equal(ex(A.buyer2, 'PLACE_ORDER', payload, 'client-key-00000001').idempotent_replay, undefined, 'keys are scoped per user');
  assert.equal(codeOf(() => market.execute(A.buyer, {type: 'PLACE_ORDER', payload, idempotency_key: 'short'})), 'IDEMPOTENCY_KEY_REQUIRED');
});

test('pricing halts, market halt, settlement failure, retry and suspension while settlement is pending', () => {
  const {market, ex, clock, assets, event, ingest} = newMarket();
  const id = assets[0].asset_id;
  ex(A.admin, 'SET_PEG', {currency: 'SIM-USDC', value: '0.98', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 3600000, confidence: 'LOW'});
  assert.equal(codeOf(() => ex(A.buyer, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '15', quantity: '1'})), 'PRICING_HALTED');
  ex(A.admin, 'SET_PEG', {currency: 'SIM-USDC', value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 3600000, confidence: 'LOW'});
  clock.now += 2 * 3600000;                                           // feeds expire
  assert.equal(codeOf(() => ex(A.buyer, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '15', quantity: '1'})), 'PRICING_HALTED');
  ex(A.admin, 'SET_FX', {rate: '150', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 86400000, confidence: 'LOW'});
  ex(A.admin, 'SET_PEG', {currency: 'SIM-USDC', value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 86400000, confidence: 'LOW'});
  ex(A.admin, 'HALT_MARKET', {reason: 'emergency drill in the sandbox'});
  assert.equal(codeOf(() => ex(A.buyer, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '15', quantity: '1'})), 'MARKET_HALTED');
  ex(A.admin, 'RESUME_MARKET', {reason: 'drill finished, resuming'});
  ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const t = ex(A.buyer, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '15', quantity: '2'}).trades[0];
  assert.equal(t.settlement_status, 'FAILED_RETRYABLE');
  assert.equal(market.portfolio(A.buyer).holdings.length, 0, 'no delivery before settlement');
  const retry = ex(A.buyer, 'RETRY_SETTLEMENT', {settlement_id: t.settlement_id});
  assert.equal(retry.settlement.status, 'SETTLED');
  assert.equal(codeOf(() => ex(A.buyer, 'RETRY_SETTLEMENT', {settlement_id: t.settlement_id})), 'SETTLEMENT_NOT_RETRYABLE', 'cannot settle twice');
  // Pending settlement + evidence revocation -> settlement on hold, then unwound by the risk officer.
  ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const t2 = ex(A.buyer2, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '15', quantity: '3'}).trades[0];
  const ev = ingest(event(1));
  assert.deepEqual(ev.held_settlements, [t2.settlement_id]);
  assert.equal(codeOf(() => ex(A.buyer2, 'RETRY_SETTLEMENT', {settlement_id: t2.settlement_id})), 'SETTLEMENT_NOT_RETRYABLE');
  assert.equal(codeOf(() => ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: t2.settlement_id, action: 'RELEASE', reason: 'Asset is still suspended at this point.'})), 'ASSET_STILL_SUSPENDED');
  const before = market.wallet(A.buyer2).balances['SIM-USDC'].available;
  ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: t2.settlement_id, action: 'UNWIND', reason: 'Evidence revoked before settlement; both legs returned.'});
  assert.notEqual(market.wallet(A.buyer2).balances['SIM-USDC'].available, before);
  assert.equal(market.getSettlement(t2.settlement_id, A.risk).status, 'UNWOUND');
  assert.equal(market.invariants().ok, true, JSON.stringify(market.invariants()));
});

test('simulated retirement: holder only, eligible assets only, never a registry retirement', () => {
  const {market, ex, assets, event, ingest} = newMarket();
  const id = assets[3].asset_id;
  ex(A.buyer, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '20'});
  assert.equal(codeOf(() => ex(A.buyer, 'RETIRE', {asset_id: id, quantity: '21', beneficiary_note: 'sandbox'})), 'INSUFFICIENT_ASSET_BALANCE');
  const r = ex(A.buyer, 'RETIRE', {asset_id: id, quantity: '5', beneficiary_note: '合成 サンドボックス償却'});
  assert.equal(r.retirement.status, 'SIMULATED_RETIREMENT_NOT_REGISTRY_RETIREMENT');
  assert.equal(market.getAsset(id).retirement_status, 'PARTIALLY_RETIRED');
  ingest(event(0));
  assert.equal(codeOf(() => ex(A.buyer, 'RETIRE', {asset_id: id, quantity: '1', beneficiary_note: 'sandbox'})), 'RETIREMENT_BLOCKED');
  assert.equal(market.invariants().ok, true);
});

test('journal: deterministic replay reproduces state; tampering and divergence are detected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-replay-'));
  let now = T0;
  const m1 = new MarketService({clock: () => now, tenants: TENANTS, journal: new FileJournal(dir)});
  const {assets} = seedSandbox(m1, {level: 'demo'});
  m1.execute(A.buyer, {type: 'PLACE_ORDER', payload: {asset_id: assets[0].asset_id, side: 'BUY', currency: 'SIM-USDC', price: '14.5', quantity: '7'}, idempotency_key: 'replay-key-0001'});
  try { m1.execute(A.buyer, {type: 'PLACE_ORDER', payload: {asset_id: assets[0].asset_id, side: 'BUY', currency: 'SIM-USDC', price: '99999', quantity: '60'}, idempotency_key: 'replay-key-0002'}); } catch {}
  const snapshot = {wallet: m1.wallet(A.buyer), assets: m1.listAssets(), head: m1.s.audit.head, ledger: m1.s.ledger.trialBalance()};
  m1.journal.close();
  const m2 = new MarketService({clock: () => now, tenants: TENANTS, journal: new FileJournal(dir)});
  assert.deepEqual({wallet: m2.wallet(A.buyer), assets: m2.listAssets(), head: m2.s.audit.head, ledger: m2.s.ledger.trialBalance()}, snapshot);
  m2.journal.close();
  const j = new MemoryJournal();
  const m3 = new MarketService({clock: () => now, tenants: TENANTS, journal: j});
  seedSandbox(m3, {level: 'base'});
  j.records[3].command.payload.value = '0.50';                          // edit a peg in place, re-sealing the line
  const {line_hash, ...body} = j.records[3]; void line_hash;
  assert.ok(codeOf(() => new MarketService({clock: () => now, tenants: TENANTS, journal: {read: () => j.records, append() {}}})).startsWith('JOURNAL_REPLAY_DIVERGED'), 'edited command diverges on replay');
  void body;
});

test('a caller mutating its payload after a command changes neither the journal nor later commands', () => {
  const j = new MemoryJournal(), m = new MarketService({clock: () => T0, tenants: TENANTS, journal: j});
  const peg = {currency: 'SIM-USDC', value: '1.00', source: 'USER_ASSUMPTION_NOT_MARKET_DATA', ttl_ms: 3600000, confidence: 'LOW'};
  m.execute(A.admin, {type: 'SET_PEG', payload: peg, idempotency_key: 'mutation-key-0001'});
  peg.value = '0.10';
  assert.equal(j.records[0].command.payload.value, '1.00');
  assert.equal(m.marketStatus().feeds.pegs[0].value_text, '1.00');
});

test('production settlement cannot be enabled by configuration or environment', () => {
  process.env.NFTM_SETTLEMENT_MODE = 'PRODUCTION'; process.env.NFTM_PRODUCTION = 'true'; process.env.NODE_ENV = 'production';
  try {
    const m = new MarketService({tenants: TENANTS});
    assert.equal(m.settlement.mode, 'SIMULATED');
    assert.equal(codeOf(() => new MarketService({tenants: TENANTS, settlementMode: 'PRODUCTION'})), 'PRODUCTION_SETTLEMENT_NOT_IMPLEMENTED');
    assert.equal(codeOf(() => new MarketService({tenants: TENANTS, settlementMode: 'TESTNET'})), 'ONLY_SIMULATED_SETTLEMENT_IS_ENABLED');
    assert.equal(m.marketStatus().real_value_transfer, false);
  } finally { delete process.env.NFTM_SETTLEMENT_MODE; delete process.env.NFTM_PRODUCTION; delete process.env.NODE_ENV; }
});

test('randomised trading keeps ledger conservation, supply and audit integrity (property check)', () => {
  const {market, ex, assets} = newMarket();
  let s = 12345;
  const rnd = n => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 16) % n; };   // high bits: the low bits of an LCG are periodic
  const actors = [A.buyer, A.buyer2, A.seller], tradable = [assets[0], assets[2], assets[3], assets[4]];
  let ok = 0, rejected = 0;
  for (let i = 0; i < 1500; i++) {
    const actor = actors[rnd(3)], asset = tradable[rnd(4)], side = rnd(2) ? 'BUY' : 'SELL', currency = asset.asset_id === assets[2].asset_id || asset.asset_id === assets[4].asset_id ? 'SIM-JPYC' : 'SIM-USDC';
    const price = currency === 'SIM-JPYC' ? String(2700 + rnd(600)) : (10 + rnd(8)) + '.' + rnd(100);
    const quantity = asset.quantity_decimals ? (1 + rnd(5)) + '.' + rnd(10) : String(1 + rnd(6));
    try {
      if (rnd(5) === 0) { const open = market.portfolio(actor).orders.filter(o => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED'); if (open.length) ex(actor, 'CANCEL_ORDER', {order_id: open[rnd(open.length)].order_id}); }
      else ex(actor, 'PLACE_ORDER', {asset_id: asset.asset_id, side, currency, price, quantity});
      ok++;
    } catch (e) { if (!e.code) throw e; rejected++; }
  }
  const inv = market.invariants();
  assert.equal(inv.ok, true, JSON.stringify(inv));
  assert.ok(ok > 300 && market.tradesList({limit: 1000}).length > 10, 'non-vacuous: ' + ok + ' accepted, ' + rejected + ' rejected, ' + market.tradesList({limit: 1000}).length + ' trades');
});
