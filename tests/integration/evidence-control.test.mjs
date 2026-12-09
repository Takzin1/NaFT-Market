// P83: node-level evidence control (method D) through MarketService — selective stop, provenance
// follow-up without suspension, fail-safe on incomplete input, evidence epochs (fencing), exposure
// window notices, decision records that match the applied effects, and replay.
import test from 'node:test';
import assert from 'node:assert/strict';
import {newMarket, A, codeOf, REASON, fixtures, nodeScenario, nodeSuccessor, setupDistribution} from '../helpers.mjs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {TENANTS} from '../../apps/market-api/sandbox-config.mjs';
import {toImpactEvent} from '../../adapters/naft-core/evidence-bundle.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';

const ok = market => { const inv = market.invariants(); assert.equal(inv.ok, true, JSON.stringify(inv.problems.slice(0, 8))); return inv; };
const status = (market, id) => market.s.assets.get(id).market_status;
const liveOrders = (market, assetId) => [...market.s.orders.values()].filter(o => o.asset_id === assetId && (o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED')).map(o => o.order_id);
const openRequests = (market, assetId) => [...market.s.reverifications.values()].filter(r => r.asset_id === assetId && r.status === 'OPEN');
const buy = (m, asset, qty, price, currency = 'SIM-USDC', who = A.buyer, extra = {}) => m.ex(who, 'PLACE_ORDER', Object.assign({asset_id: asset, side: 'BUY', currency, price, quantity: qty}, extra));

test('fixture: node-delta bundle is pinned to the same NaFT commit and the same v1 packages as the P81 bundle', () => {
  const nd = fixtures.nodeDelta;
  assert.equal(nd.source_commit, fixtures.bundle.source_commit);
  assert.deepEqual(nd.packages.map(p => p.envelope.package_hash), fixtures.bundle.packages.map(p => p.envelope.package_hash));
  assert.equal(nd.scenarios.length, 10);
  for (const s of nd.scenarios) {
    assert.equal(s.event.schema, 'naft-node-delta-event/1');
    assert.equal(s.event.analysis.complete, true);
    assert.equal(s.event.analysis.covered_claim_ids.length, 8);
    // Market-facing events carry identifiers and hashes, never raw evidence content.
    assert.ok(!JSON.stringify(s.event).includes('engineering fixture'), s.scenario_id);
  }
});

test('revocation (S01): only the asset behind the withdrawn evidence stops; the decision record explains the path and matches the effects', () => {
  const m = newMarket(), {market} = m;
  const before = liveOrders(market, 'AST-000001');
  assert.equal(before.length, 1);
  const r = m.ingestNode(m.nodeEvent('S01-withdraw'));
  assert.equal(r.status, 'APPLIED');
  assert.deepEqual(r.affected_assets, ['AST-000001']);
  assert.deepEqual(r.follow_up_assets, []);
  assert.deepEqual(r.continued_assets, ['AST-000002', 'AST-000003', 'AST-000004']);
  assert.equal(status(market, 'AST-000001'), 'SUSPENDED');
  for (const id of ['AST-000002', 'AST-000003', 'AST-000004', 'AST-000005']) assert.equal(status(market, id), 'LISTABLE', id);
  assert.deepEqual(r.cancelled_orders, before);
  assert.equal(market.s.evidence.get(market.s.assets.get('AST-000001').evidence.package_hash).status, 'REVOKED');
  const rec = market.controlDecision(r.decision_id);
  assert.equal(rec.record_hash, r.decision_hash);
  const {record_hash, ...rest} = rec;
  assert.equal(hashObject(rest), record_hash, 'record hash covers the stored record');
  const applied = rec.applied.find(x => x.asset_id === 'AST-000001');
  assert.deepEqual(applied.reasons, ['EVIDENCE_REVOKED']);
  assert.deepEqual(applied.effects.cancelled_orders, applied.expected.open_orders, 'preview equals what suspendAsset did');
  assert.deepEqual(applied.effects.held_settlements, applied.expected.open_settlements);
  assert.equal(applied.path[0], 'naft:evidence_content:NFTM-CLM-0001:NFTM-CLM-0001-record');
  assert.deepEqual(applied.path.slice(-3).map(x => x.split(':')[0]), ['claim', 'package', 'asset']);
  assert.equal(applied.epoch_after, applied.epoch_before + 1);
  assert.ok(rec.decision.assets.find(x => x.asset_id === 'AST-000001').resume_conditions.includes('HUMAN_DECISION_RECORDED'));
  // Unrelated assets keep trading during the stop.
  assert.equal(buy(m, 'AST-000003', '1', '2800', 'SIM-JPYC').trades.length, 1);
  assert.equal(codeOf(() => buy(m, 'AST-000001', '1', '14.20')), 'ASSET_NOT_TRADABLE');
  ok(market);
});

test('provenance-only change (S02): method D keeps the asset trading with a follow-up; method C on the same change suspends it', () => {
  const d = newMarket();
  const before = liveOrders(d.market, 'AST-000002');
  const r = d.ingestNode(d.nodeEvent('S02-metadata'));
  assert.deepEqual(r.affected_assets, []);
  assert.deepEqual(r.follow_up_assets, ['AST-000002']);
  assert.equal(status(d.market, 'AST-000002'), 'LISTABLE');
  assert.deepEqual(liveOrders(d.market, 'AST-000002'), before, 'no order cancelled');
  assert.equal(d.market.tradabilityOf(d.market.s.assets.get('AST-000002'), d.clock.now).tradable, true);
  const [req] = openRequests(d.market, 'AST-000002');
  assert.equal(req.kind, 'PROVENANCE_FOLLOW_UP'); assert.equal(req.suspending, false);
  assert.equal(d.market.epochOf('AST-000002'), 0, 'eligibility epoch unchanged');
  assert.equal(d.market.provenanceEpochOf('AST-000002'), 1);
  ok(d.market);
  // The verified successor closes the follow-up automatically and relinks the asset.
  const succ = nodeSuccessor('S02-metadata', 'NFTM-CLM-0002');
  const imp = d.importPackage(succ.envelope);
  assert.equal(imp.progressed_reverifications.length, 1);
  assert.equal(d.market.s.assets.get('AST-000002').evidence.package_hash, succ.envelope.package_hash);
  assert.equal(openRequests(d.market, 'AST-000002').length, 0);
  assert.equal(status(d.market, 'AST-000002'), 'LISTABLE');
  assert.equal(buy(d, 'AST-000002', '40', '56.00').trades.length, 1, 'still tradable after the relink');
  ok(d.market);

  // Method C (P81/P82 claim-level path) on the same change: NaFT analyzeImpact marks the Claim for re-verification.
  const c = newMarket(), sc = nodeScenario('S02-metadata');
  const cEvent = toImpactEvent({event_id: 'c-' + sc.scenario_id, sequence: 1, type: sc.event.type, change: {type: 'evidence'}, analysis: 'analyzeImpact',
    claims: sc.claim_level.rows.map(row => ({claim_id: row.claim_id, classification: row.classification, previous_package_hash: fixtures.bundle.packages.find(p => p.claim_id === row.claim_id).envelope.package_hash}))},
  {source_commit: fixtures.bundle.source_commit, sequence: 1});
  const rc = c.ingest(cEvent);
  assert.deepEqual(rc.affected_assets, ['AST-000002'], 'claim-level control stops it (over-stop against the ground truth)');
  assert.equal(sc.ground_truth.labels.find(l => l.claim_id === 'NFTM-CLM-0002').label, 'PROVENANCE');
  ok(c.market);
});

test('global provenance-only change (S08, unused parameter): nothing is suspended; every asset gets a follow-up', () => {
  const m = newMarket(), {market} = m;
  const r = m.ingestNode(m.nodeEvent('S08-unused-param'));
  assert.deepEqual(r.affected_assets, []);
  assert.deepEqual(r.follow_up_assets, ['AST-000001', 'AST-000002', 'AST-000003', 'AST-000004']);
  for (const id of ['AST-000001', 'AST-000002', 'AST-000003', 'AST-000004', 'AST-000005']) assert.equal(status(market, id), 'LISTABLE');
  assert.equal(buy(m, 'AST-000001', '2', '14.20').trades.length, 1);
  ok(market);
});

test('mixed change (S10, synthetic methodology v1 -> v2): semantic claims stop, provenance-only claims continue; a held settlement stays held', () => {
  const m = newMarket(), {market, ex} = m;
  ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-JPYC', count: 1});
  const t3 = buy(m, 'AST-000003', '2', '2800', 'SIM-JPYC').trades[0];
  assert.equal(market.s.settlements.get(t3.settlement_id).status, 'FAILED_RETRYABLE');
  const r = m.ingestNode(m.nodeEvent('S10-methodology'));
  assert.deepEqual(r.affected_assets, ['AST-000003', 'AST-000004']);
  assert.deepEqual(r.follow_up_assets, ['AST-000001', 'AST-000002']);
  assert.deepEqual(r.held_settlements, [t3.settlement_id]);
  assert.equal(codeOf(() => ex(A.buyer, 'RETRY_SETTLEMENT', {settlement_id: t3.settlement_id})), 'SETTLEMENT_NOT_RETRYABLE');
  assert.equal(buy(m, 'AST-000001', '1', '14.20').trades.length, 1, 'provenance-only asset keeps trading');
  ok(market);
});

test('fail-safe: incomplete analysis, uncovered claim, base mismatch, unknown classification or engine, sequence gap never narrow a stop', () => {
  const variants = {
    incomplete: b => { b.analysis.complete = false; },
    engine: b => { b.analysis.engine_version = 'naft-ei-engine-99'; },
    uncovered: b => { b.analysis.covered_claim_ids = b.analysis.covered_claim_ids.filter(c => c !== 'NFTM-CLM-0003'); },
    base: b => { b.analysis.base_packages = b.analysis.base_packages.map(([c, h]) => c === 'NFTM-CLM-0004' ? [c, 'e'.repeat(64)] : [c, h]); },
    unknownClass: b => { b.analysis.claims[0].classification = 'MAYBE'; }
  };
  const expect = {incomplete: ['AST-000001', 'AST-000002', 'AST-000003', 'AST-000004'], engine: ['AST-000001', 'AST-000002', 'AST-000003', 'AST-000004'], uncovered: ['AST-000003'], base: ['AST-000004'], unknownClass: ['AST-000002']};
  for (const [name, mutate] of Object.entries(variants)) {
    const m = newMarket(), body = m.nodeEvent('S02-metadata');
    mutate(body);
    const r = m.ingestNode(body);
    assert.deepEqual(r.affected_assets, expect[name], name);
    if (name === 'incomplete' || name === 'engine') assert.ok(r.safe_mode, name);
    assert.equal(status(m.market, 'AST-000005'), 'LISTABLE', name + ': assets of another source are untouched');
    ok(m.market);
  }
  // Gap: sequence 3 arrives while 1 and 2 are missing.
  const g = newMarket();
  const r = g.ingestNode(g.nodeEvent('S02-metadata', {sequence: 3}));
  assert.equal(r.safe_mode, 'EVENT_SEQUENCE_GAP');
  assert.deepEqual(r.affected_assets, ['AST-000001', 'AST-000002', 'AST-000003', 'AST-000004']);
  ok(g.market);
});

test('duplicate delivery is ignored; the same event id with different content is refused', () => {
  const m = newMarket(), {market} = m, body = m.nodeEvent('S01-withdraw');
  m.ingestNode(body);
  const fp = hashObject(JSON.parse(JSON.stringify([...market.s.assets.entries()], (k, v) => typeof v === 'bigint' ? v.toString() : v)));
  const again = market.execute(A.relay, {type: 'INGEST_NODE_DELTA_EVENT', payload: {body: Object.assign({}, body, {sequence: 2})}, idempotency_key: 'resend-0000000001'});
  assert.equal(again.status, 'DUPLICATE_EVENT_IGNORED');
  const changed = structuredClone(body); changed.reason = 'different content under the same id';
  assert.equal(codeOf(() => market.execute(A.relay, {type: 'INGEST_NODE_DELTA_EVENT', payload: {body: changed}, idempotency_key: 'resend-0000000002'})), 'EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT');
  assert.equal(hashObject(JSON.parse(JSON.stringify([...market.s.assets.entries()], (k, v) => typeof v === 'bigint' ? v.toString() : v))), fp);
  assert.equal(codeOf(() => m.ingestNode(m.nodeEvent('S02-metadata', {sequence: 1}))), 'EVENT_SEQUENCE_CONFLICT', 'a replayed sequence number is refused');
  ok(market);
});

test('epoch fence: an unexpired quote taken before a stop-and-resume is refused; a stale human decision is refused', () => {
  const m = newMarket(), {market, ex, clock} = m;
  const q = ex(A.buyer, 'REQUEST_QUOTE', {asset_id: 'AST-000002', side: 'BUY', currency: 'SIM-USDC', quantity: '40'});
  assert.equal(q.evidence_epoch, 0);
  m.ingestNode(m.nodeEvent('S06-field-area'));                          // semantic: AST-000002 stops (epoch 1)
  const [req] = openRequests(market, 'AST-000002');
  const seenEpoch = market.epochOf('AST-000002');
  m.importPackage(nodeSuccessor('S06-field-area', 'NFTM-CLM-0002').envelope);
  ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'RESUME', reason: REASON + ' Successor verified.', expected_epoch: seenEpoch});
  assert.equal(status(market, 'AST-000002'), 'LISTABLE');
  assert.equal(market.epochOf('AST-000002'), 2);
  clock.now += 1000;                                                    // the quote is still within its TTL
  assert.equal(codeOf(() => buy(m, 'AST-000002', '40', '56.00', 'SIM-USDC', A.buyer, {quote_id: q.quote_id})), 'QUOTE_STALE_EPOCH');
  // The suspension cancelled the seller's listing; the seller lists again after the resumption.
  ex(A.seller, 'PLACE_ORDER', {asset_id: 'AST-000002', side: 'SELL', currency: 'SIM-USDC', price: '56.00', quantity: '40'});
  const fresh = ex(A.buyer, 'REQUEST_QUOTE', {asset_id: 'AST-000002', side: 'BUY', currency: 'SIM-USDC', quantity: '40'});
  assert.equal(buy(m, 'AST-000002', '40', '56.00', 'SIM-USDC', A.buyer, {quote_id: fresh.quote_id}).trades.length, 1);

  // Late stale decision: the officer looked at epoch e, then another change stopped the asset again.
  const n = newMarket();
  n.ingestNode(n.nodeEvent('S07-days'));                               // AST-000004 stops (epoch 1)
  const [r4] = openRequests(n.market, 'AST-000004');
  const looked = n.market.epochOf('AST-000004');
  n.ingestNode(n.nodeEvent('S09-factor'));                             // stops again (epoch 2)
  assert.equal(codeOf(() => n.ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: r4.request_id, decision: 'DELIST', reason: REASON + ' Decided on an older view.', expected_epoch: looked})), 'STALE_EVIDENCE_EPOCH');
  ok(market); ok(n.market);
});

test('epoch fence: a settlement matched before a stop is released only by a recorded decision under the current epoch', () => {
  const m = newMarket(), {market, ex} = m;
  ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const t = buy(m, 'AST-000002', '40', '56.00').trades[0];
  assert.equal(market.s.settlements.get(t.settlement_id).asset_epoch, 0);
  m.ingestNode(m.nodeEvent('S06-field-area'));
  assert.equal(market.s.settlements.get(t.settlement_id).status, 'ON_HOLD');
  const [req] = openRequests(market, 'AST-000002');
  m.importPackage(nodeSuccessor('S06-field-area', 'NFTM-CLM-0002').envelope);
  ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'RESUME', reason: REASON + ' Successor verified.'});
  assert.equal(codeOf(() => ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: t.settlement_id, action: 'RELEASE', reason: REASON + ' Release after review.', expected_epoch: 1})), 'STALE_EVIDENCE_EPOCH');
  const rel = ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: t.settlement_id, action: 'RELEASE', reason: REASON + ' Release after review.', expected_epoch: market.epochOf('AST-000002')});
  assert.equal(rel.settlement.status, 'SETTLED');
  assert.equal(market.s.settlements.get(t.settlement_id).asset_epoch, 2);
  ok(market);
  // Defence in depth: a settlement whose epoch no longer matches is held even if the asset is listable.
  const n = newMarket();
  n.ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const t2 = buy(n, 'AST-000001', '1', '14.20').trades[0];
  const st2 = n.market.s.settlements.get(t2.settlement_id);
  n.market.s.settlements.set(t2.settlement_id, Object.assign({}, st2, {asset_epoch: 7}));   // simulate a missed fence (state tampering in the test only)
  const retry = n.ex(A.buyer, 'RETRY_SETTLEMENT', {settlement_id: t2.settlement_id});
  assert.equal(retry.settlement.status, 'ON_HOLD');
  assert.equal(retry.settlement.attempts.at(-1).reason, 'EVIDENCE_EPOCH_CHANGED');
});

test('distribution: revocation freezes only the unpaid allocations of the stopped asset; a paid payout stays sealed', () => {
  const m = newMarket(), {market, ex} = m;
  setupDistribution(m);
  m.ex(A.seller, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2100', quantity: '20'});
  const t1 = m.ex(A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPYC', price: '2100', quantity: '5'}).trades[0];
  const t3 = buy(m, 'AST-000003', '5', '2800', 'SIM-JPYC').trades[0];
  const prep = ex(A.coop, 'PREPARE_PAYOUTS', {});
  const pay1 = prep.created.filter(p => p.asset_id === 'AST-000001'), pay3 = prep.created.filter(p => p.asset_id === 'AST-000003');
  assert.ok(pay1.length && pay3.length);
  // Pay AST-000003 completely before any change: these are irrevocable in this sandbox.
  ex(A.admin, 'SET_PAYOUT_FAILURE', {rail: 'SIM-ZENGIN-TRANSFER', count: 0});
  const exec = ex(A.coop, 'EXECUTE_DUE_PAYOUTS', {});
  for (const r of exec.results) ex(A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: r.payout_id});
  const paid = pay3.map(p => market.s.payouts.get(p.payout_id));
  assert.ok(paid.every(p => p.status === 'PAID' && p.sealed_hash));
  const seals = paid.map(p => p.sealed_hash);
  // Now a scheduled payout exists for AST-000001 only if not executed: create a fresh trade and instruction.
  const t1b = m.ex(A.buyer2, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPYC', price: '2100', quantity: '3'}).trades[0];
  const prep2 = ex(A.coop, 'PREPARE_PAYOUTS', {});
  assert.ok(prep2.created.every(p => p.asset_id === 'AST-000001'));
  const r = m.ingestNode(m.nodeEvent('S01-withdraw'));
  assert.deepEqual(r.affected_assets, ['AST-000001']);
  const applied = market.controlDecision(r.decision_id).applied[0];
  assert.deepEqual(applied.effects.held_payouts.slice().sort(), prep2.created.map(p => p.payout_id).sort());
  assert.deepEqual(applied.effects.held_payouts.slice().sort(), applied.expected.holdable_payouts);
  for (const p of paid) assert.equal(market.s.payouts.get(p.payout_id).sealed_hash, seals.shift(), 'paid records unchanged');
  const runOf = stl => market.s.runs.get(market.s.runBySettlement.get(stl));
  assert.ok(runOf(t1b.settlement_id).allocation_ids.every(id => market.s.allocations.get(id).status === 'FROZEN'));
  assert.ok(runOf(t3.settlement_id).allocation_ids.every(id => market.s.allocations.get(id).status === 'RELEASED'));
  void t1;
  ok(market);
});

test('exposure window: trades after the external fact but before receipt get a notice; the trade record is unchanged', () => {
  const m = newMarket(), {market, clock} = m;
  const occurred = clock.now;
  clock.now += 5000;
  const t = buy(m, 'AST-000001', '2', '14.20').trades[0];
  const tradeBefore = JSON.stringify(market.s.trades.get(t.trade_id), (k, v) => typeof v === 'bigint' ? v.toString() : v);
  clock.now += 5000;
  const r = m.ingestNode(m.nodeEvent('S01-withdraw', {occurred_at: new Date(occurred).toISOString()}));
  assert.equal(r.exposure_notices.length, 1);
  const notice = market.s.alerts.get(r.exposure_notices[0]);
  assert.equal(notice.kind, 'EXPOSURE_WINDOW_TRADE'); assert.equal(notice.trade_id, t.trade_id);
  assert.equal(JSON.stringify(market.s.trades.get(t.trade_id), (k, v) => typeof v === 'bigint' ? v.toString() : v), tradeBefore);
  // An event that occurred after the trade creates no notice (the market order is respected).
  const n = newMarket();
  buy(n, 'AST-000001', '2', '14.20');
  n.clock.now += 1000;
  assert.equal(n.ingestNode(n.nodeEvent('S01-withdraw', {occurred_at: new Date(n.clock.now - 10).toISOString()})).exposure_notices.length, 0);
  ok(market);
});

test('competing successors: the second successor of the same package is refused; a follow-up only closes for its own successor', () => {
  const m = newMarket(), {market} = m;
  m.ingestNode(m.nodeEvent('S05-field-note'));                         // follow-up on AST-000002, expecting the S05 successor
  const [req] = openRequests(market, 'AST-000002');
  m.importPackage(nodeSuccessor('S06-field-area', 'NFTM-CLM-0002').envelope);   // a different successor arrives first
  assert.equal(market.s.reverifications.get(req.request_id).status, 'OPEN', 'not closed by someone else\'s successor');
  assert.equal(codeOf(() => m.importPackage(nodeSuccessor('S05-field-note', 'NFTM-CLM-0002').envelope)), 'PREDECESSOR_ALREADY_SUPERSEDED');
  ok(market);
});

test('impact preview is read-only and HTTP-visible to staff only (checked in the authz suite); it lists the graph and decisions', () => {
  const m = newMarket(), {market} = m;
  buy(m, 'AST-000001', '1', '14.20');
  const fp = hashObject(JSON.parse(JSON.stringify([...market.s.assets.entries(), ...market.s.orders.entries()], (k, v) => typeof v === 'bigint' ? v.toString() : v)));
  const p = market.impactPreview('AST-000001');
  assert.equal(p.read_only, true);
  assert.ok(p.graph.nodes.some(n => n.id === 'asset:AST-000001'));
  assert.ok(p.graph.edges.some(e => e.to === 'asset:AST-000001' && e.type === 'verifies'));
  assert.deepEqual(p.would_touch.open_orders, liveOrders(market, 'AST-000001'));
  assert.equal(hashObject(JSON.parse(JSON.stringify([...market.s.assets.entries(), ...market.s.orders.entries()], (k, v) => typeof v === 'bigint' ? v.toString() : v))), fp);
  m.ingestNode(m.nodeEvent('S01-withdraw'));
  assert.equal(market.impactPreview('AST-000001').decisions[0].decision, 'STOP');
});

test('replay: a fresh service rebuilt from the journal reproduces control decisions, epochs and follow-ups', () => {
  const journal = new MemoryJournal(), m = newMarket({journal});
  m.ingestNode(m.nodeEvent('S02-metadata'));
  m.ingestNode(m.nodeEvent('S06-field-area'));
  m.importPackage(nodeSuccessor('S06-field-area', 'NFTM-CLM-0002').envelope);
  m.ingestNode(m.nodeEvent('S01-withdraw'));
  const fp = market => hashObject(JSON.parse(JSON.stringify({e: [...market.s.epochs.entries()], d: [...market.s.controlDecisions.entries()], r: [...market.s.reverifications.entries()], a: [...market.s.assets.entries()]},
    (k, v) => typeof v === 'bigint' ? v.toString() : v)));
  const again = new MarketService({clock: () => m.clock.now, tenants: TENANTS, journal});
  assert.equal(fp(again), fp(m.market));
  ok(again);
});
