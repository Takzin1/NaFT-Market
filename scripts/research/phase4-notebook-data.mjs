#!/usr/bin/env node
/**
 * Data for the Phase IV research notebooks (notebooks/*.ipynb). Each topic runs the market's own engines on synthetic
 * data and prints one JSON document; the notebooks analyse it. Nothing here reads a real market, a real registry or
 * a real measurement, and nothing writes to MarketService state outside the in-process environments it creates.
 *
 *   node scripts/research/phase4-notebook-data.mjs <quantification|valuation|simulation|costs|rights> [--seeds N]
 *
 * Every topic is deterministic for its arguments (seeded generators, fixed clocks). A result_hash or valuation_hash
 * in the output pins a computation.
 */
import {readFileSync} from 'node:fs';
import {loadMethodologyRegistry} from '../../packages/quantification-engine/packs.mjs';
import {quantify} from '../../packages/quantification-engine/quantify.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {valuate, evidenceQualityIndex, EVIDENCE_QUALITY_WEIGHTS, PRICE_KINDS} from '../../packages/valuation-engine/valuation.mjs';
import {simulate, evidenceQualityExperiment, simulationObservations, SIMULATION_DEFAULTS} from '../../packages/market-simulation/simulation.mjs';
import {RIGHTS_STATES, TERMINAL_STATES, REGISTRY_STATES, TRANSITIONS, CONDITIONS, DISPUTE_CODES} from '../../packages/rights-engine/rights-model.mjs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMockCreditRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, actorOf, loadNaftFixtures, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {rightsWalk} from './rights-walk.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const registry = loadMethodologyRegistry();
const arg = name => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const leaves = docs => docs.map(d => ({evidence_id: d.evidence_id, type: d.type, sha256: hashObject(d)}));
const docsOf = id => DOCS.filter(d => d.activity_id === id);
const record = (a, patch = {}) => ({activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring, evidence: leaves(docsOf(a.activity_id)), ...patch});
const fixture = id => ACTIVITIES.find(a => a.activity_id === id);
const brief = q => ({status: q.status, reasons: q.reasons, quantity: q.quantity ? q.quantity.value : null, exact: q.quantity ? q.quantity.exact : null, unit: q.quantity ? q.quantity.unit : null,
  range: q.range || null, result_hash: q.result_hash});

function quantification() {
  const packs = registry.list().map(p => {
    const pack = registry.get(p.methodology_id, p.methodology_version).pack;
    return {...p, inputs: Object.keys(pack.inputs), conditions: pack.applicable_conditions.map(c => c.id), formulas: pack.formulas, uncertainty: pack.uncertainty || null, output: pack.output,
      source_reference: pack.source_reference, parameters: Object.entries(pack.parameters).map(([name, x]) => ({name, value: x.value, unit: x.unit, role: x.role, status: x.status, source: x.source}))};
  });
  const fixtures = ACTIVITIES.map(a => {
    const q = quantify(registry, a.methodology, record(a));
    return {activity_id: a.activity_id, methodology: a.methodology.methodology_id + '@' + a.methodology.methodology_version, inputs: a.inputs, monitoring: q.monitoring,
      documents: docsOf(a.activity_id).length, ...brief(q), conditions: q.conditions, components: q.components, trace: q.trace, dependencies: q.dependencies};
  });
  const rice = fixture('ACT-RICE-A1');
  // Sensitivity of the research estimate to one declared input and to the monitoring period (synthetic values).
  const area = ['0.5', '1.0', '2.5', '5.0', '10.0', '20.0'].map(v => ({area_ha: v, ...brief(quantify(registry, rice.methodology, record(rice, {inputs: {...rice.inputs, area_ha: v}})))}));
  const period = [['2026-06-01', '2026-06-30'], ['2026-06-01', '2026-07-30'], ['2026-06-01', '2026-08-29'], ['2026-05-01', '2026-09-27']]
    .map(([start, end]) => ({start, end, ...brief(quantify(registry, rice.methodology, record(rice, {monitoring: {start, end}})))}));
  // Version 2 of the rice research protocol needs drainage_days and adds a minimum: the threshold decides applicability.
  const v2 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '2'};
  const drainage = ['0', '3', '5', '6', '7', '8', '10', '20'].map(v => ({drainage_days: v, ...brief(quantify(registry, v2, record(rice, {methodology: v2, inputs: {...rice.inputs, drainage_days: v}})))}));
  const versions = ACTIVITIES.filter(a => a.methodology.methodology_id === 'NFTM-RES-RICE-WM').map(a => ({activity_id: a.activity_id,
    v1: brief(quantify(registry, a.methodology, record(a))),
    v2_without_drainage_days: brief(quantify(registry, v2, record(a, {methodology: v2}))),
    v2_with_drainage_days_7: brief(quantify(registry, v2, record(a, {methodology: v2, inputs: {...a.inputs, drainage_days: '7'}})))}));
  // Refusals: what quantify() returns instead of a number.
  const without = (o, k) => { const c = {...o}; delete c[k]; return c; };
  const edge = [
    {case: 'declared input missing (area_ha)', ...brief(quantify(registry, rice.methodology, record(rice, {inputs: without(rice.inputs, 'area_ha')})))},
    {case: 'declared input not a decimal (area_ha = "2,5")', ...brief(quantify(registry, rice.methodology, record(rice, {inputs: {...rice.inputs, area_ha: '2,5'}})))},
    {case: 'monitoring period ends before it starts', ...brief(quantify(registry, rice.methodology, record(rice, {monitoring: {start: '2026-08-29', end: '2026-06-01'}})))},
    {case: 'one required evidence document absent', ...brief(quantify(registry, rice.methodology, record(rice, {evidence: leaves(docsOf('ACT-RICE-A1').slice(1))})))},
    {case: 'baseline regime outside the applicability conditions (ACT-RICE-A3)', ...brief(quantify(registry, fixture('ACT-RICE-A3').methodology, record(fixture('ACT-RICE-A3'))))},
    {case: 'public methodology without configured coefficients (JCR-AG-005@3.1-reference)', ...brief(quantify(registry, fixture('ACT-AG005-X1').methodology, record(fixture('ACT-AG005-X1'))))},
    {case: 'unknown methodology version', ...(() => { try { return brief(quantify(registry, {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '9'}, record(rice))); } catch (e) { return {status: 'REFUSED', reasons: [e.code]}; } })()}
  ];
  // The same inputs give the same result hash; a one-character change of an evidence document changes the evidence root.
  const again = quantify(registry, rice.methodology, record(rice)).result_hash === fixtures[0].result_hash;
  const changedDoc = {...docsOf('ACT-RICE-A1')[0], content: {...docsOf('ACT-RICE-A1')[0].content, area_ha: '2.6'}};
  const changed = quantify(registry, rice.methodology, record(rice, {evidence: leaves([changedDoc, ...docsOf('ACT-RICE-A1').slice(1)])}));
  return {topic: 'quantification', data: 'SYNTHETIC', packs, fixtures, sensitivity: {area, period, drainage}, versions, edge_cases: edge,
    determinism: {same_inputs_same_result_hash: again, evidence_change_changes_root: changed.evidence_root !== fixtures[0].evidence_root ? true : false, changed_result_hash: changed.result_hash, original_result_hash: fixtures[0].result_hash,
      changed_document: {evidence_id: changedDoc.evidence_id, content: changedDoc.content}, declared_area_ha: rice.inputs.area_ha, changed_quantity: changed.quantity ? changed.quantity.value : null, original_quantity: fixtures[0].quantity}};
}

const COSTS = {verification_fixed: '150000', verification_per_unit: '50', registration_fixed: '10000', registration_per_unit: '20', transaction_rate: '0.004'};
function valuation() {
  const computed = ACTIVITIES.map(a => ({a, q: quantify(registry, a.methodology, record(a))})).filter(x => x.q.status === 'COMPUTED');
  const quantityOf = q => ({point: q.quantity.value, low: q.range.low, high: q.range.high, unit: q.quantity.unit, kind: q.quantity.kind});
  const sim = simulate({seed: 1});
  const simObs = simulationObservations(sim, {observed_on: '2026-12-01'});
  const modelObs = [{observation_id: 'OBS-MODEL-ASSUMED-1', kind: 'MODEL_ESTIMATE', unit: 'tCO2e', currency: 'JPY', price_per_unit: '3000', observed_on: '2026-12-01',
    model: {model_id: 'NFTM-RES-ASSUMED-PRICE', model_version: '1'}}];
  const rows = computed.map(({a, q}) => {
    const none = valuate({quantity: quantityOf(q), currency: 'JPY', observations: [], costs: COSTS});
    const withSim = valuate({quantity: quantityOf(q), currency: 'JPY', observations: simObs, costs: COSTS});
    const withModel = valuate({quantity: quantityOf(q), currency: 'JPY', observations: modelObs, costs: COSTS});
    return {activity_id: a.activity_id, methodology: a.methodology.methodology_id + '@' + a.methodology.methodology_version, quantity: none.quantity,
      no_observation: {market_price_status: none.market_price_status, headline: none.headline, valuation_hash: none.valuation_hash},
      simulation_price: {market_price_status: withSim.market_price_status, headline: withSim.headline, by_kind: withSim.by_kind.SIMULATION, valuation_hash: withSim.valuation_hash},
      model_price: {market_price_status: withModel.market_price_status, headline: withModel.headline, by_kind: withModel.by_kind.MODEL_ESTIMATE, valuation_hash: withModel.valuation_hash}};
  });
  // Risk lines on the largest estimate: liquidity discount and price volatility widen or cut the SIMULATION line only.
  const big = computed.reduce((m, x) => Number(x.q.quantity.value) > Number(m.q.quantity.value) ? x : m);
  const risk = [];
  for (const liquidity of ['0', '0.05', '0.1', '0.2']) for (const volatility of ['0', '0.1', '0.2']) {
    const v = valuate({quantity: quantityOf(big.q), currency: 'JPY', observations: simObs, costs: COSTS, risks: {liquidity_discount_rate: liquidity, price_volatility_rate: volatility}});
    risk.push({liquidity_discount_rate: liquidity, price_volatility_rate: volatility, price: v.by_kind.SIMULATION.price, gross_value: v.by_kind.SIMULATION.gross_value, costs: v.by_kind.SIMULATION.costs,
      liquidity_discount: v.by_kind.SIMULATION.liquidity_discount, net_value: v.by_kind.SIMULATION.net_value});
  }
  // Rules of the engine shown on inputs that must be refused.
  const refusals = [];
  const attempt = (label, input) => { try { valuate(input); refusals.push({case: label, refused: false}); } catch (e) { refusals.push({case: label, refused: true, code: e.code}); } };
  attempt('MARKET_OBSERVED price without a pinned source', {quantity: quantityOf(big.q), currency: 'JPY', observations: [{observation_id: 'OBS-NO-SOURCE', kind: 'MARKET_OBSERVED', unit: 'tCO2e', currency: 'JPY', price_per_unit: '3000', observed_on: '2026-12-01'}]});
  attempt('SIMULATION price without run id and seed', {quantity: quantityOf(big.q), currency: 'JPY', observations: [{observation_id: 'OBS-SIM-BARE', kind: 'SIMULATION', unit: 'tCO2e', currency: 'JPY', price_per_unit: '3000', observed_on: '2026-12-01'}]});
  attempt('price in another unit', {quantity: quantityOf(big.q), currency: 'JPY', observations: [{...modelObs[0], unit: 'tCO2'}]});
  attempt('quantity range with point above high', {quantity: {...quantityOf(big.q), point: '999'}, currency: 'JPY', observations: []});
  attempt('liquidity discount above 1', {quantity: quantityOf(big.q), currency: 'JPY', observations: [], risks: {liquidity_discount_rate: '1.5'}});
  const quality = [
    {case: 'all required types present, all hashes verified, attested, reconciled', ...evidenceQualityIndex({required_types: 3, present_types: 3, evidence_items: 3, hash_verified_items: 3, attested: true, reconciliation: 'MATCHED'})},
    {case: 'all present and verified, not attested, not reconciled', ...evidenceQualityIndex({required_types: 3, present_types: 3, evidence_items: 3, hash_verified_items: 3})},
    {case: 'two of three types, one hash differs, attested', ...evidenceQualityIndex({required_types: 3, present_types: 2, evidence_items: 3, hash_verified_items: 2, attested: true})},
    {case: 'no evidence', ...evidenceQualityIndex({required_types: 3})}
  ];
  return {topic: 'valuation', data: 'SYNTHETIC', price_kinds: PRICE_KINDS, cost_assumptions: {...COSTS, kind: 'ASSUMPTION_FOR_THE_NOTEBOOK_NOT_SOURCED'},
    simulation_observation: simObs, model_observation: modelObs, rows, risk_activity: big.a.activity_id, risk, refusals, quality_weights: EVIDENCE_QUALITY_WEIGHTS, quality};
}

function simulation() {
  const seeds = Number(arg('--seeds') || 20);
  const lotRow = (res, l) => ({seed: res.seed, run_id: res.run_id, result_hash: res.result_hash, evidence_quality: l.evidence_quality, trades: l.trades, volume_units: l.volume_units, vwap: l.vwap,
    price_low: l.price_low, price_high: l.price_high, spread_bps: l.quoted_spread.mean_bps, two_sided_share: l.quoted_spread.two_sided_share, buy_fill_ratio: l.fills.buy_fill_ratio_units,
    sell_fill_ratio: l.fills.sell_fill_ratio_units, ticks_to_fill_p50: l.fills.ticks_to_fill_p50, abstained: l.buyers_abstained_on_quality, volatility_bps_per_tick: l.volatility_bps_per_tick, supply_left_units: l.supply_left_units});
  const base = [];
  for (let s = 1; s <= seeds; s++) { const res = simulate({seed: s}); base.push(lotRow(res, res.lots[0])); }
  const first = simulate({seed: 1});
  const repeat = {seed: 1, result_hash_first: first.result_hash, result_hash_second: simulate({seed: 1}).result_hash};
  // Price path of one run (tick, trade price) and its quotes, for the notebook's description of one run.
  const path = {seed: 1, trades: first.lots[0].trade_log.map(t => ({tick: t.tick, price: t.price, quantity: t.quantity, aggressor: t.aggressor})), quotes: first.lots[0].quotes.filter((_, i) => i % 10 === 0)};
  const seedList = Array.from({length: Math.min(seeds, 20)}, (_, i) => i + 1);
  const quality = evidenceQualityExperiment({qualities: [20, 40, 60, 80, 95, 100], seeds: seedList});
  // Null control: with both assumed buyer rules at zero the evidence quality has no effect.
  const control = evidenceQualityExperiment({base: {quality: {discount_bps_per_point: 0, min_quality: {min: 0, max: 0}}}, qualities: [20, 60, 100], seeds: seedList.slice(0, 5)});
  // Minimum quality drawn per buyer between 30 and 90: buyers abstain below their minimum.
  const minimum = evidenceQualityExperiment({base: {quality: {discount_bps_per_point: 20, min_quality: {min: 30, max: 90}}}, qualities: [20, 40, 60, 80, 95], seeds: seedList.slice(0, 10)});
  // Two lots in one run share arrivals: a high-quality lot next to a low-quality one.
  const two = simulate({seed: 1, lots: [{lot_id: 'LOT-HIGH', evidence_quality: 95, supply_units: 2000}, {lot_id: 'LOT-LOW', evidence_quality: 40, supply_units: 2000}]});
  return {topic: 'simulation', data: 'SYNTHETIC_SIMULATION', defaults: SIMULATION_DEFAULTS, assumptions: first.assumptions, boundary: first.boundary, base, repeat, path,
    quality_experiment: quality, null_control: control, minimum_quality: minimum, two_lots: two.lots.map(l => lotRow(two, l))};
}

function costs() {
  const seeds = Array.from({length: Number(arg('--seeds') || 10)}, (_, i) => i + 1);
  const row = (label, config) => seeds.map(seed => {
    const l = simulate({seed, ...config}).lots[0];
    return {case: label, seed, evidence_quality: l.evidence_quality, trades: l.trades, volume_units: l.volume_units, notional: l.notional, vwap: l.vwap, ...l.costs, spread_bps: l.quoted_spread.mean_bps};
  });
  const rows = [
    ...row('defaults (taker 30 bps, maker 10 bps, settlement 200 JPY per trade)', {}),
    ...row('no exchange fees', {costs: {taker_fee_bps: 0, maker_fee_bps: 0}}),
    ...row('high exchange fees (taker 100 bps, maker 50 bps)', {costs: {taker_fee_bps: 100, maker_fee_bps: 50}}),
    ...row('settlement 1000 JPY per trade', {costs: {settlement_fixed: '1000'}}),
    ...row('no settlement fee', {costs: {settlement_fixed: '0'}}),
    ...row('small orders (1 to 5 units)', {order_size: {min: 1, max: 5}}),
    ...row('large orders (20 to 100 units)', {order_size: {min: 20, max: 100}}),
    ...row('evidence quality 40', {lots: [{lot_id: 'LOT-A', evidence_quality: 40, supply_units: 2000}]}),
    ...row('evidence quality 100', {lots: [{lot_id: 'LOT-A', evidence_quality: 100, supply_units: 2000}]}),
    ...row('narrow markups (0 to 50 bps)', {markup_bps: {min: 0, max: 50}}),
    ...row('wide markups (0 to 800 bps)', {markup_bps: {min: 0, max: 800}})
  ];
  return {topic: 'costs', data: 'SYNTHETIC_SIMULATION', defaults: SIMULATION_DEFAULTS.costs, note: 'The explicit cost of a trade is the taker and maker fees (each rounded up), the fixed settlement fee, and the verification and registration costs '
    + 'per unit; the implicit cost is half the quoted spread before the trade. All of them are assumptions of the simulation config.', seeds, rows};
}

async function rights() {
  const model = {states: RIGHTS_STATES, terminal_states: TERMINAL_STATES, registry_states: REGISTRY_STATES, conditions: CONDITIONS, dispute_codes: DISPUTE_CODES,
    transitions: Object.entries(TRANSITIONS).map(([name, t]) => ({name, from: t.from, to: t.to, by: t.by, roles: t.roles || null, approvals: t.approvals || 1, conditions: t.conditions || [], evidence: t.evidence || []}))};
  const scenarios = await scriptedScenarios();
  const seeds = Number(arg('--seeds') || 10), walks = [];
  for (let s = 1; s <= seeds; s++) walks.push(await rightsWalk({seed: s}));
  return {topic: 'rights', data: 'SYNTHETIC', model, scenarios, walks};
}

/** Short scripted runs that show one refusal or detection each, with the codes the market returns. */
async function scriptedScenarios() {
  const T0 = Date.parse('2026-12-01T00:00:00Z'), MOCK = 'NFTM-MOCK-CREDIT-REGISTRY', REASON = 'Synthetic sandbox decision recorded for the notebook.';
  const A = {seller: actorOf('u-seller-farm'), buyer: actorOf('u-buyer-food'), risk: actorOf('u-risk'), admin: actorOf('u-admin')};
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal: new MemoryJournal(), clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures: loadNaftFixtures()});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'notebook-' + String(++n).padStart(6, '0')});
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const outcome = fn => { try { const r = fn(); return {refused: false, state: r && r.state, status: r && r.status}; } catch (e) { return {refused: true, code: e.code, detail: e.detail || null}; } };
  const submit = (id, suffix = '') => ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: (({activity_id, methodology, inputs, monitoring}) => ({activity_id, methodology, inputs, monitoring}))(fixture(id)),
    documents: docsOf(id).map(d => ({...d, evidence_id: d.evidence_id + suffix}))}).subject;
  const party = (cid, transition, evidence, actor = A.seller) => ex(actor, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition, ...(evidence ? {evidence} : {})});
  const staff = (cid, transition, evidence, actor = A.risk) => ex(actor, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition, reason: REASON, ...(evidence ? {evidence} : {})});
  const verified = cid => { party(cid, 'QUANTIFY'); party(cid, 'REQUEST_VERIFICATION'); return staff(cid, 'VERIFY', {statement_sha256: 'c'.repeat(64), attested_result_hash: market.s.credits.get(cid).quantification.result_hash}); };
  const reconcile = () => ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(clock.now)}).reconciliation;
  const rows = [];
  const first = submit('ACT-RICE-A1');
  rows.push({scenario: 'the registrant verifies its own credit', ...(party(first, 'QUANTIFY'), party(first, 'REQUEST_VERIFICATION'), outcome(() => staff(first, 'VERIFY', {statement_sha256: 'c'.repeat(64), attested_result_hash: market.s.credits.get(first).quantification.result_hash}, A.seller)))});
  rows.push({scenario: 'verification attests a hash that is not the current result', ...outcome(() => staff(first, 'VERIFY', {statement_sha256: 'c'.repeat(64), attested_result_hash: 'd'.repeat(64)}))});
  staff(first, 'VERIFY', {statement_sha256: 'c'.repeat(64), attested_result_hash: market.s.credits.get(first).quantification.result_hash});
  rows.push({scenario: 'issuance requested above the research estimate (flagged, not changed)', ...outcome(() => party(first, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '60'})),
    review_flags: market.s.credits.get(first).review_flags});
  relay.step();
  rows.push({scenario: 'listing before a reconciliation after the registry change', ...outcome(() => party(first, 'LIST', {asset_id: 'AST-000004'}))});
  reconcile();
  rows.push({scenario: 'listing on an asset larger than the issued quantity (120 > 60)', ...outcome(() => party(first, 'LIST', {asset_id: 'AST-000001'}))});
  rows.push({scenario: 'the same documents submitted again', ...outcome(() => submit('ACT-RICE-A1'))});
  const again = submit('ACT-RICE-A1', '-2');
  verified(again);
  rows.push({scenario: 'the same claim under new evidence ids requests issuance (double issuance)', ...outcome(() => party(again, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '1'}))});
  rows.push({scenario: 'listing on the matching asset', ...outcome(() => party(first, 'LIST', {asset_id: 'AST-000004'}))});
  mock.alterEntry(market.s.credits.get(first).registry.registry_reference, {holder_tenant: 'T-TRADE'});
  const run = reconcile();
  rows.push({scenario: 'the registry shows another holder (changed on the registry side only)', refused: false, findings: run.findings.map(f => f.code + (f.disputing ? ' (disputing)' : '')),
    state: market.s.credits.get(first).state, disputed_from: market.s.credits.get(first).disputed_from, asset_market_status: market.s.assets.get('AST-000004').market_status});
  rows.push({scenario: 'a buyer orders the suspended asset', ...outcome(() => ex(A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '1'}))});
  rows.push({scenario: 'restore proposed by one staff member', ...outcome(() => staff(first, 'RESTORE'))});
  rows.push({scenario: 'the same staff member approves again', ...outcome(() => staff(first, 'RESTORE'))});
  rows.push({scenario: 'a second staff member approves while the finding is open', ...outcome(() => staff(first, 'RESTORE', undefined, A.admin))});
  mock.alterEntry(market.s.credits.get(first).registry.registry_reference, {holder_tenant: 'T-FARM'});
  rows.push({scenario: 'the registry is corrected and reconciled again', refused: false, matched: reconcile().matched, state: market.s.credits.get(first).state});
  rows.push({scenario: 'the second staff member approves after the finding is resolved', ...outcome(() => staff(first, 'RESTORE', undefined, A.admin))});
  const doc = structuredClone(market.s.creditEvidence.get('EVD-RICE-A1-W').versions.at(-1).doc);
  doc.content = {...doc.content, note_revision: '2'};
  rows.push({scenario: 'an evidence document changes after verification', ...outcome(() => ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: first, document: doc, reason: REASON})),
    state_after: market.s.credits.get(first).state, dispute_code: market.s.credits.get(first).dispute ? market.s.credits.get(first).dispute.code : null});
  const inv = market.invariants();
  return {rows, invariants_ok: inv.ok, problems: inv.problems};
}

const topics = {quantification, valuation, simulation, costs, rights};
const topic = process.argv[2];
if (!topics[topic]) { console.error('usage: phase4-notebook-data.mjs <' + Object.keys(topics).join('|') + '> [--seeds N]'); process.exit(2); }
console.log(JSON.stringify(await topics[topic](), null, 1));
