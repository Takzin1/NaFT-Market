// Market simulation (research): reproducibility, trade and supply invariants, evidence quality entering only through
// the assumed buyer rules, SIMULATION prices that the valuation engine never uses as a market price, config checks and
// a seeded property run. The simulation shares no state with the sandbox market.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {simulate, normalizeConfig, evidenceQualityExperiment, simulationObservations, createRandom, SIMULATION_BOUNDARY} from '../../packages/market-simulation/simulation.mjs';
import {valuate} from '../../packages/valuation-engine/valuation.mjs';

const codeOf = fn => { try { fn(); } catch (e) { return e.code; } return null; };
const n = s => Number(s);

function checkRun(r, config) {
  for (const lot of r.lots) {
    const supply = config.lots.find(l => l.lot_id === lot.lot_id).supply_units;
    assert.equal(lot.price_kind, 'SIMULATION');
    let volume = 0;
    for (const t of lot.trade_log) {
      // Every trade is at the resting (maker) order's price, between the two limits.
      assert.ok(n(t.buyer_limit) >= n(t.price) && n(t.price) >= n(t.seller_limit), JSON.stringify(t));
      assert.equal(t.price, t.aggressor === 'BUY' ? t.seller_limit : t.buyer_limit);
      assert.ok(n(t.quantity) > 0 && n(t.explicit_cost) > 0);
      volume += n(t.quantity);
    }
    assert.equal(volume, n(lot.volume_units));
    // Units are conserved: supply left + sold + still offered = initial supply.
    const end = lot.quotes.at(-1);
    assert.equal(n(lot.supply_left_units) + volume + n(end.ask_depth), supply);
    for (const q of lot.quotes) if (q.bid !== null && q.ask !== null) assert.ok(n(q.bid) < n(q.ask), 'the book is never crossed after a tick');
    for (const k of ['buy_fill_ratio_units', 'sell_fill_ratio_units']) if (lot.fills[k] !== null) assert.ok(n(lot.fills[k]) >= 0 && n(lot.fills[k]) <= 1);
  }
}

test('market simulation: a run is reproducible from its config, and every price is labelled SIMULATION', () => {
  const a = simulate({seed: 7}), b = simulate({seed: 7}), c = simulate({seed: 8});
  assert.equal(a.result_hash, b.result_hash);
  assert.deepEqual(a, b);
  assert.notEqual(a.result_hash, c.result_hash);
  assert.equal(a.boundary, SIMULATION_BOUNDARY);
  assert.match(a.boundary, /not observed on any market, not quotes, not prices on the sandbox market and not forecasts/);
  assert.equal(a.assumptions.reference_price.kind, 'ASSUMPTION_NOT_MARKET_DATA');
  assert.ok(a.lots[0].trades > 0);
  checkRun(a, normalizeConfig({seed: 7}));
  // The generator draws integers without modulo bias and stays in range.
  const r = createRandom(1), seen = new Set();
  for (let i = 0; i < 2000; i++) { const x = r.between(-3, 3); assert.ok(x >= -3 && x <= 3); seen.add(x); }
  assert.equal(seen.size, 7);
});

test('market simulation: evidence quality has no effect unless the assumed buyer rules give it one', () => {
  const off = {quality: {discount_bps_per_point: 0, min_quality: {min: 0, max: 0}}};
  const strip = r => r.lots.map(({lot_id, evidence_quality, ...rest}) => rest);
  for (const seed of [1, 2, 3]) {
    const low = simulate({...off, seed, lots: [{lot_id: 'LOT-A', evidence_quality: 40, supply_units: 2000}]});
    const high = simulate({...off, seed, lots: [{lot_id: 'LOT-A', evidence_quality: 95, supply_units: 2000}]});
    assert.deepEqual(strip(low), strip(high), 'with both rules off the quality of a lot changes nothing');
  }
  // With the assumed discount, mean VWAP and trade count rise with quality (a check of the implementation of the
  // assumption, not a finding about real buyers).
  const e = evidenceQualityExperiment({qualities: [40, 70, 95], seeds: [1, 2, 3, 4, 5]});
  assert.equal(e.question, 'EVIDENCE_QUALITY_UNDER_ASSUMED_BUYER_RULES');
  const [q40, q70, q95] = e.rows;
  assert.ok(q40.vwap.mean < q70.vwap.mean && q70.vwap.mean < q95.vwap.mean);
  assert.ok(q40.trades.mean < q70.trades.mean && q70.trades.mean < q95.trades.mean);
  assert.equal(e.rows.every(r => r.result_hashes.length === 5), true);
  // With a per-buyer minimum, buyers abstain from a low-quality lot; above every minimum nobody abstains.
  const m = evidenceQualityExperiment({base: {quality: {min_quality: {min: 50, max: 90}}}, qualities: [40, 95], seeds: [1, 2]});
  assert.equal(m.rows[0].trades.max, 0);
  assert.ok(m.rows[0].buyers_abstained.min > 0);
  assert.equal(m.rows[1].buyers_abstained.max, 0);
});

test('market simulation: SIMULATION observations never become a market price in the valuation engine', () => {
  const r = simulate({seed: 3});
  const obs = simulationObservations(r, {observed_on: '2026-12-19'});
  assert.deepEqual(obs.map(o => o.kind), ['SIMULATION']);
  assert.equal(obs[0].simulation.result_hash, r.result_hash);
  const v = valuate({quantity: {point: '10', low: '8', high: '12', unit: 'tCO2e'}, currency: 'JPY', observations: obs});
  assert.equal(v.market_price_status, 'MISSING');
  assert.deepEqual(v.headline, {total_value: null, estimated_net_value: null, price_range: null, net_value_range: null, reason: 'MARKET_PRICE_MISSING'});
  assert.equal(v.by_kind.SIMULATION.status, 'VALUED');
  assert.equal(v.by_kind.SIMULATION.price.point, r.lots[0].vwap);
});

test('market simulation: costs are explicit and rounded up; the implicit cost is half the quoted spread', () => {
  const r = simulate({seed: 5, costs: {taker_fee_bps: 0, maker_fee_bps: 0, settlement_fixed: '0', verification_per_unit: '50', registration_per_unit: '20'}});
  const lot = r.lots[0];
  for (const t of lot.trade_log) assert.equal(n(t.explicit_cost), 70 * n(t.quantity));
  assert.equal(lot.costs.explicit_per_unit, '70');
  const fees = simulate({seed: 5, costs: {taker_fee_bps: 1, maker_fee_bps: 0, settlement_fixed: '0', verification_per_unit: '0', registration_per_unit: '0'}}).lots[0];
  // One basis point of a trade is a fraction of a yen; each trade's fee is rounded up to at least 1.
  assert.ok(fees.trade_log.every(t => n(t.explicit_cost) === Math.ceil(n(t.price) * n(t.quantity) / 10000)));
  assert.ok(lot.trade_log.some(t => t.implicit_cost !== null));
});

test('market simulation: configs are checked; floats, unknown keys and out-of-range values are refused', () => {
  assert.equal(codeOf(() => simulate({ticks: 1.5})), 'SIMULATION_CONFIG_INVALID:ticks');
  assert.equal(codeOf(() => simulate({ticks: 20001})), 'SIMULATION_CONFIG_INVALID:ticks');
  assert.equal(codeOf(() => simulate({speed: 1})), 'SIMULATION_CONFIG_UNKNOWN_KEY:config.speed');
  assert.equal(codeOf(() => simulate({reference_price: '3000.5'})), 'SIMULATION_CONFIG_INVALID:reference_price');
  assert.equal(codeOf(() => simulate({reference_price: 3000})), 'SIMULATION_CONFIG_INVALID:reference_price');
  assert.equal(codeOf(() => simulate({currency: 'SIM-USDC'})), 'SIMULATION_CONFIG_INVALID:currency');
  assert.equal(codeOf(() => simulate({lots: [{lot_id: 'A', evidence_quality: 90, supply_units: 1}]})), 'SIMULATION_CONFIG_INVALID:lots.0.lot_id');
  assert.equal(codeOf(() => simulate({lots: [{lot_id: 'LOT-A', evidence_quality: 101, supply_units: 1}]})), 'SIMULATION_CONFIG_INVALID:lots.0.evidence_quality');
  assert.equal(codeOf(() => simulate({lots: [{lot_id: 'LOT-A', evidence_quality: 90, supply_units: 1}, {lot_id: 'LOT-A', evidence_quality: 90, supply_units: 1}]})), 'SIMULATION_CONFIG_INVALID:lots.1.lot_id');
  assert.equal(codeOf(() => simulate({order_size: {min: 5, max: 4}})), 'SIMULATION_CONFIG_INVALID:order_size.max');
  assert.equal(codeOf(() => simulate({quality: {discount_bps_per_point: 0, extra: 1}})), 'SIMULATION_CONFIG_UNKNOWN_KEY:quality.extra');
  assert.equal(codeOf(() => evidenceQualityExperiment({seeds: []})), 'SIMULATION_CONFIG_INVALID:seeds');
  // One parameter of a group can change without restating the group.
  assert.equal(normalizeConfig({costs: {taker_fee_bps: 5}}).costs.maker_fee_bps, 10);
});

test('market simulation: a seeded property run over random configs keeps every invariant', () => {
  const r = createRandom(20261219);
  for (let i = 0; i < 25; i++) {
    const lots = Array.from({length: r.between(1, 3)}, (_, k) => ({lot_id: 'LOT-' + k, evidence_quality: r.between(0, 100), supply_units: r.between(0, 3000)}));
    const config = {seed: r.between(0, 1e9), ticks: r.between(1, 400), currency: r.chance(500) ? 'JPY' : 'USD', reference_price: String(r.between(1, 9000)), lots,
      arrivals: {buyer_per_mille: r.between(0, 1000), seller_per_mille: r.between(0, 1000)}, order_size: {min: 1, max: r.between(1, 60)}, valuation_noise_bps: r.between(0, 3000),
      markup_bps: {min: 0, max: r.between(0, 1000)}, order_ttl_ticks: r.between(1, 60), quality: {discount_bps_per_point: r.between(0, 50), min_quality: {min: 0, max: r.between(0, 100)}}};
    const run = simulate(config);
    checkRun(run, normalizeConfig(config));
    assert.equal(simulate(config).result_hash, run.result_hash);
  }
});

test('market simulation: the module reads no market state (imports only pure engines and shared helpers)', () => {
  const src = readFileSync(new URL('../../packages/market-simulation/simulation.mjs', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]).sort();
  assert.deepEqual(imports, ['../matching-engine/order-book.mjs', '../shared/canonical.mjs', '../shared/errors.mjs', '../shared/money.mjs']);
});
