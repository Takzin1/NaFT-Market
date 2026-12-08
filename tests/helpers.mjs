// Shared test fixtures. Not a test file.
import {MarketService} from '../packages/market-core/market-service.mjs';
import {TENANTS, actorOf, RELAY_ACTOR, seedSandbox, loadNaftFixtures} from '../apps/market-api/sandbox-config.mjs';
import {toImpactEvent} from '../adapters/naft-core/evidence-bundle.mjs';
import {toNodeDeltaEvent} from '../adapters/naft-core/node-delta.mjs';

export const T0 = Date.parse('2026-11-30T00:00:00Z');
export const fixtures = loadNaftFixtures();
export const A = {seller: actorOf('u-seller-farm'), buyer: actorOf('u-buyer-food'), buyer2: actorOf('u-buyer-trade'), risk: actorOf('u-risk'), admin: actorOf('u-admin'), relay: RELAY_ACTOR,
  coop: actorOf('u-coop-admin'), approver: actorOf('u-coop-approver'), prodA: actorOf('u-producer-a'), prodB: actorOf('u-producer-b'), prodC: actorOf('u-producer-c')};
export const REASON = 'Synthetic sandbox decision recorded for the test run.';
/**
 * P82 fixture: three synthetic producers linked to their own login tenants, one approved policy
 * (A 50%, B 30%, C 20%; MRV 3%, coop 2%, holdback 5%; T+0; no hold period) over the given assets.
 */
export function setupDistribution(m, {assets = ['AST-000001', 'AST-000003', 'AST-000004'], shares = [5000, 3000, 2000], deductions = {mrv_cost_bps: 300, coop_fee_bps: 200, holdback_bps: 500},
  hold_period_days = 0, value_date_rule = 'T0', payout_rails, approve = true} = {}) {
  const refs = ['A', 'B', 'C'].map((x, i) => m.ex(A.coop, 'REGISTER_PRODUCER', {display_name: '合成 生産者 ' + x, account_tenant: 'T-PRD-' + x,
    ...(i === 0 ? {field_refs: [m.market.s.assets.get('AST-000001').permanent_field_ref]} : {})}).producer.producer_ref);
  const policy = m.ex(A.coop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: assets, deductions, shares: refs.map((r, i) => ({producer_ref: r, bps: shares[i]})), hold_period_days, value_date_rule,
    ...(payout_rails ? {payout_rails} : {})}).policy;
  if (approve) m.ex(A.approver, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: policy.policy_id, reason: REASON});
  return {refs, policy_id: policy.policy_id};
}

export function newMarket({level = 'demo', config, journal} = {}) {
  const clock = {now: T0};
  const market = new MarketService({clock: () => clock.now, tenants: TENANTS, config, journal});
  let n = 0;
  const ex = (actor, type, payload, key) => market.execute(actor, {type, payload, idempotency_key: key || 'test-key-' + String(++n).padStart(6, '0')});
  const seeded = seedSandbox(market, {level, fixtures});
  let seq = 0;
  const event = (bundleIndex, overrides = {}) => Object.assign(toImpactEvent(fixtures.bundle.impact_events[bundleIndex], {source_commit: fixtures.bundle.source_commit, sequence: overrides.sequence || ++seq}), overrides);
  const ingest = body => ex(A.relay, 'INGEST_IMPACT_EVENT', {body});
  const importPackage = (envelope, actor = A.seller) => ex(actor, 'IMPORT_EVIDENCE', {kind: 'NAFT_COMPILER_PACKAGE', envelope, source_repository: fixtures.bundle.source_repository, source_commit: fixtures.bundle.source_commit});
  // P83: node-level events share the source sequence with claim-level events (one relay, one source).
  const nodeEvent = (scenarioId, overrides = {}) => Object.assign(toNodeDeltaEvent(nodeScenario(scenarioId), {sequence: overrides.sequence || ++seq}), overrides);
  const ingestNode = body => ex(A.relay, 'INGEST_NODE_DELTA_EVENT', {body});
  return {market, clock, ex, assets: seeded.assets, event, ingest, importPackage, nodeEvent, ingestNode, setSeq: v => { seq = v; }};
}
export function codeOf(fn) { try { fn(); return null; } catch (e) { return e.code || e.message; } }
export function successorOf(claimId, methodologyKey) {
  const prev = fixtures.bundle.packages.find(p => p.claim_id === claimId).envelope.package_hash;
  return fixtures.bundle.successors.find(s => s.supersedes === prev && s.methodology_key === methodologyKey);
}
/** P83 node-delta fixture helpers. */
export function nodeScenario(id) { const s = fixtures.nodeDelta.scenarios.find(x => x.scenario_id === id); if (!s) throw new Error('NO_SCENARIO:' + id); return s; }
export function nodeSuccessor(id, claimId) { return nodeScenario(id).successors.find(s => s.claim_id === claimId); }
