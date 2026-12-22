// Phase IV environmental value: research valuation V = Q x P, costs and risks, price kinds kept apart, missing prices stay missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {valuate, evidenceQualityIndex, checkObservation} from '../../packages/valuation-engine/valuation.mjs';

const code = fn => { try { fn(); return null; } catch (e) { return e.code; } };
const Q = {point: '2.565', low: '2.565', high: '3.848', unit: 'tCO2e', kind: 'RESEARCH_ESTIMATE'};
const costs = {verification_fixed: '1000', verification_per_unit: '100', registration_fixed: '500', registration_per_unit: '20', transaction_rate: '0.02'};
const risks = {liquidity_discount_rate: '0.05', price_volatility_rate: '0.1'};
// A test-only observation. example.invalid is a reserved name: this is not a market price of anything.
const fixtureMarket = (id, price) => ({observation_id: id, kind: 'MARKET_OBSERVED', currency: 'JPY', unit: 'tCO2e', price_per_unit: price, observed_on: '2026-11-30',
  source: {title: 'Test fixture (not a market price)', url: 'https://example.invalid/test-fixture', document_sha256: 'a'.repeat(64), retrieved_on: '2026-12-01'}});
const sim = (id, price) => ({observation_id: id, kind: 'SIMULATION', currency: 'JPY', unit: 'tCO2e', price_per_unit: price, observed_on: '2026-12-01', simulation: {run_id: 'SIM-T', seed: 7}});
const model = (id, price) => ({observation_id: id, kind: 'MODEL_ESTIMATE', currency: 'JPY', unit: 'tCO2e', price_per_unit: price, observed_on: '2026-12-01', model: {model_id: 'nftm-break-even', model_version: '1'}});

test('valuation: without a market observation every headline value is null; model and simulation prices are shown apart', () => {
  const v = valuate({quantity: Q, currency: 'JPY', observations: [sim('OBS-S1', '2500'), model('OBS-M1', '4100')], costs, risks});
  assert.equal(v.market_price_status, 'MISSING');
  assert.deepEqual(v.headline, {total_value: null, estimated_net_value: null, price_range: null, net_value_range: null, reason: 'MARKET_PRICE_MISSING'});
  assert.equal(v.by_kind.MARKET_OBSERVED.status, 'PRICE_MISSING');
  assert.equal(v.by_kind.MARKET_OBSERVED.gross_value, null);
  assert.equal(v.by_kind.SIMULATION.status, 'VALUED');
  assert.equal(v.by_kind.SIMULATION.gross_value.point, '6412', '2.565 x 2500 = 6412.5, rounded down');
  assert.equal(v.by_kind.MODEL_ESTIMATE.gross_value.point, '10516', '2.565 x 4100 = 10516.5, rounded down');
  assert.match(v.boundary, /missing market price stays missing/i);
  assert.equal(valuate({quantity: Q, currency: 'JPY', observations: [], costs, risks}).headline.total_value, null);
});

test('valuation: hand-computed totals, net value and ranges; values round down, costs round up', () => {
  const v = valuate({quantity: Q, currency: 'JPY', observations: [fixtureMarket('OBS-T1', '3000'), fixtureMarket('OBS-T2', '3400')], costs, risks,
    evidence_quality: evidenceQualityIndex({required_types: 3, present_types: 3, evidence_items: 3, hash_verified_items: 2, attested: false, reconciliation: 'MATCHED'})});
  const m = v.by_kind.MARKET_OBSERVED;
  assert.deepEqual(m.price, {point: '3200', low: '2700', high: '3740', basis: 'MEDIAN_AND_RANGE_OF_OBSERVATIONS_WIDENED_BY_PRICE_VOLATILITY_RATE'});
  assert.deepEqual([m.gross_value.point, m.gross_value.low, m.gross_value.high], ['8208', '6925', '14392']);
  assert.deepEqual(m.costs, {verification: '1257', registration: '552', transaction: '165', total: '1972'});
  assert.equal(m.liquidity_discount, '411');
  assert.deepEqual(m.net_value, {point: '5825', low: '4329', high: '12446'});
  assert.deepEqual(v.headline, {total_value: '8208', estimated_net_value: '5825', price_range: {low: '2700', high: '3740'}, net_value_range: {low: '4329', high: '12446'}});
  assert.equal(v.evidence_quality.index, 75);
  assert.equal(v.market_price_status, 'OBSERVED');
  // A simulation price added next to it changes nothing in the market headline.
  const w = valuate({quantity: Q, currency: 'JPY', observations: [fixtureMarket('OBS-T1', '3000'), fixtureMarket('OBS-T2', '3400'), sim('OBS-S1', '99999')], costs, risks});
  assert.deepEqual(w.headline, v.headline);
});

test('valuation: a market observation without a pinned source, a wrong unit or currency, or a duplicate is refused', () => {
  const noSource = {...fixtureMarket('OBS-X1', '3000'), source: {title: 'somewhere', url: 'http://insecure.example', document_sha256: 'a'.repeat(64), retrieved_on: '2026-12-01'}};
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [noSource]})), 'OBSERVATION_SOURCE_REQUIRED:OBS-X1');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [{...fixtureMarket('OBS-X2', '3000'), source: undefined}]})), 'OBSERVATION_SOURCE_REQUIRED:OBS-X2');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [{...sim('OBS-X3', '1'), unit: 'unit'}]})), 'OBSERVATION_UNIT_MISMATCH:OBS-X3');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [{...sim('OBS-X4', '1'), currency: 'USD'}]})), 'OBSERVATION_CURRENCY_MISMATCH:OBS-X4');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [sim('OBS-X5', '1'), sim('OBS-X5', '2')]})), 'OBSERVATION_DUPLICATE');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [{...sim('OBS-X6', '1'), simulation: undefined}]})), 'OBSERVATION_SIMULATION_REQUIRED:OBS-X6');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [{...model('OBS-X7', '1'), model: undefined}]})), 'OBSERVATION_MODEL_REQUIRED:OBS-X7');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [sim('OBS-X8', '1.5e3')]})), 'OBSERVATION_PRICE_INVALID:OBS-X8');
  assert.equal(code(() => valuate({quantity: Q, currency: 'EUR', observations: []})), 'VALUATION_CURRENCY_UNSUPPORTED');
  assert.equal(code(() => valuate({quantity: {...Q, low: '3'}, currency: 'JPY', observations: []})), 'QUANTITY_RANGE_INVALID');
  assert.equal(code(() => valuate({quantity: Q, currency: 'JPY', observations: [], risks: {liquidity_discount_rate: '1.5'}})), 'RISK_INVALID:liquidity_discount_rate');
  assert.equal(code(() => checkObservation({...sim('OBS-X9', '1'), kind: 'GUESS'}, 'tCO2e', 'JPY')), 'OBSERVATION_INVALID');
});

test('valuation: deterministic and exact; USD keeps two decimals', () => {
  const input = {quantity: {point: '0.1', low: '0.1', high: '0.2', unit: 'tCO2e'}, currency: 'USD', observations: [{...sim('OBS-U1', '0.2'), currency: 'USD'}], costs: {}, risks: {}};
  const a = valuate(input), b = valuate(structuredClone(input));
  assert.equal(a.valuation_hash, b.valuation_hash);
  assert.equal(a.by_kind.SIMULATION.gross_value.exact_point, '1/50', '0.1 x 0.2 is exactly 0.02');
  assert.equal(a.by_kind.SIMULATION.gross_value.point, '0.02');
});

test('evidence quality index: declared weights, integer result, an indicator only', () => {
  assert.equal(evidenceQualityIndex({required_types: 3, present_types: 3, evidence_items: 4, hash_verified_items: 4, attested: true, reconciliation: 'MATCHED'}).index, 100);
  assert.equal(evidenceQualityIndex({required_types: 3, present_types: 0, evidence_items: 0, hash_verified_items: 0}).index, 0);
  const q = evidenceQualityIndex({required_types: 3, present_types: 2, evidence_items: 3, hash_verified_items: 1, attested: true, reconciliation: 'MISMATCH'});
  assert.equal(q.index, 51, '40 x 2/3 + 30 x 1/3 + 15 = 51.67, rounded down');
  assert.equal(q.kind, 'EVIDENCE_QUALITY_INDEX_RESEARCH');
  assert.equal(code(() => evidenceQualityIndex({required_types: -1})), 'QUALITY_INPUT_INVALID');
});
