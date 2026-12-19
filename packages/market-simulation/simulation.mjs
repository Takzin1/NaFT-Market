/**
 * Market simulation (research): a seeded limit order book for synthetic credit lots with synthetic agents.
 *
 * It answers "what follows from these assumed rules", not "what will a market do". Every price it produces is a
 * SIMULATION price: not observed on any market, not a quote, not a price on the sandbox market and not a forecast. It
 * shares no state with MarketService and never writes to it; it reuses only the pure order-book planner
 * (packages/matching-engine), so matching follows the same price-time priority and self-trade prevention.
 *
 * The model, with every parameter explicit in the config:
 *   - one book per lot; integer units; prices in the minor unit of the currency (BigInt, never floating point);
 *   - each tick, a seller arrives with probability seller_per_mille/1000 and a buyer with buyer_per_mille/1000;
 *   - reservation values are the assumed reference price times a uniform noise of +-valuation_noise_bps;
 *     sellers ask above, buyers bid below, by a uniform markup;
 *   - evidence quality enters ONLY through two assumed buyer rules: a discount of discount_bps_per_point for every
 *     point below 100, and a minimum quality drawn per buyer (a buyer below its minimum does not bid). With both set
 *     to zero, the quality of a lot has no effect at all (a test checks this);
 *   - sellers draw from the lot's primary supply; units bought leave the simulation (no resale); orders expire after
 *     order_ttl_ticks and unfilled seller units go back to supply;
 *   - costs: a taker and a maker fee in basis points, a fixed settlement fee per trade, and verification and
 *     registration costs per unit, all rounded up; the implicit cost is half the quoted spread before the trade.
 *
 * The random source is a 32-bit generator (mulberry32) seeded from the config, and integers are drawn by rejection
 * so that a run is exactly reproducible from its config. result_hash pins a run.
 */
import {fail} from '../shared/errors.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {parseScaled, formatScaled, mulDiv} from '../shared/money.mjs';
import {newBook, planMatch, insertionIndex, sideList} from '../matching-engine/order-book.mjs';

export const SIMULATION_SCHEMA = 'nftm-market-simulation/1';
export const SIMULATION_VERSION = 'nftm-market-sim/1';
export const SIMULATION_BOUNDARY = 'Seeded simulation with synthetic agents and assumed behaviour rules. Its prices are SIMULATION prices: '
  + 'not observed on any market, not quotes, not prices on the sandbox market and not forecasts. It shares no state with the sandbox market.';
export const SIMULATION_CURRENCIES = Object.freeze({JPY: 0, USD: 2});
export const SIMULATION_LIMITS = Object.freeze({ticks: 20000, lots: 10, supply_units: 1_000_000_000, order_size: 1_000_000, seeds: 200});

export const SIMULATION_DEFAULTS = Object.freeze({
  seed: 1, ticks: 500, currency: 'JPY', reference_price: '3000',
  lots: [{lot_id: 'LOT-A', evidence_quality: 90, supply_units: 2000}],
  arrivals: {buyer_per_mille: 300, seller_per_mille: 300},
  order_size: {min: 1, max: 20},
  valuation_noise_bps: 800,
  markup_bps: {min: 0, max: 300},
  order_ttl_ticks: 30,
  quality: {discount_bps_per_point: 20, min_quality: {min: 0, max: 0}},
  costs: {taker_fee_bps: 30, maker_fee_bps: 10, settlement_fixed: '200', verification_per_unit: '50', registration_per_unit: '20'},
});

const TOP = ['seed', 'ticks', 'currency', 'reference_price', 'lots', 'arrivals', 'order_size', 'valuation_noise_bps', 'markup_bps', 'order_ttl_ticks', 'quality', 'costs', 'run_id'];
const LOT_ID = /^LOT-[A-Z0-9-]{1,30}$/, RUN_ID = /^SIM-[A-Z0-9-]{1,40}$/;
const int = (v, lo, hi, code) => { if (!Number.isSafeInteger(v) || v < lo || v > hi) fail('SIMULATION_CONFIG_INVALID:' + code, 400); return v; };
const keys = (o, allowed, code) => { if (!o || typeof o !== 'object' || Array.isArray(o)) fail('SIMULATION_CONFIG_INVALID:' + code, 400); for (const k of Object.keys(o)) if (!allowed.includes(k)) fail('SIMULATION_CONFIG_UNKNOWN_KEY:' + code + '.' + k, 400); return o; };
const range = (o, lo, hi, code) => { keys(o, ['min', 'max'], code); int(o.min, lo, hi, code + '.min'); int(o.max, o.min, hi, code + '.max'); return {min: o.min, max: o.max}; };

/** Validates a config against the defaults. Unknown keys, fractions where integers are expected and floats are refused. */
export function normalizeConfig(input = {}) {
  keys(input, TOP, 'config');
  // Nested groups merge one level deep, so a config can change one parameter of a group.
  const d = structuredClone(SIMULATION_DEFAULTS), x = structuredClone(input), c = {...d, ...x};
  for (const k of ['arrivals', 'order_size', 'markup_bps', 'costs']) if (x[k] && typeof x[k] === 'object' && !Array.isArray(x[k])) c[k] = {...d[k], ...x[k]};
  if (x.quality && typeof x.quality === 'object' && !Array.isArray(x.quality)) c.quality = {...d.quality, ...x.quality};
  const currency = c.currency;
  if (!Object.hasOwn(SIMULATION_CURRENCIES, currency)) fail('SIMULATION_CONFIG_INVALID:currency', 400);
  const dec = SIMULATION_CURRENCIES[currency];
  const money = (text, code) => { try { return parseScaled(text, dec); } catch { fail('SIMULATION_CONFIG_INVALID:' + code, 400); } };
  if (!Array.isArray(c.lots) || !c.lots.length || c.lots.length > SIMULATION_LIMITS.lots) fail('SIMULATION_CONFIG_INVALID:lots', 400);
  const ids = new Set();
  const lots = c.lots.map((l, i) => {
    keys(l, ['lot_id', 'evidence_quality', 'supply_units'], 'lots.' + i);
    if (!LOT_ID.test(l.lot_id || '') || ids.has(l.lot_id)) fail('SIMULATION_CONFIG_INVALID:lots.' + i + '.lot_id', 400);
    ids.add(l.lot_id);
    return {lot_id: l.lot_id, evidence_quality: int(l.evidence_quality, 0, 100, 'lots.' + i + '.evidence_quality'), supply_units: int(l.supply_units, 0, SIMULATION_LIMITS.supply_units, 'lots.' + i + '.supply_units')};
  });
  keys(c.arrivals, ['buyer_per_mille', 'seller_per_mille'], 'arrivals');
  keys(c.quality, ['discount_bps_per_point', 'min_quality'], 'quality');
  keys(c.costs, ['taker_fee_bps', 'maker_fee_bps', 'settlement_fixed', 'verification_per_unit', 'registration_per_unit'], 'costs');
  if (c.run_id !== undefined && !RUN_ID.test(c.run_id)) fail('SIMULATION_CONFIG_INVALID:run_id', 400);
  const reference = money(c.reference_price, 'reference_price');
  if (reference <= 0n) fail('SIMULATION_CONFIG_INVALID:reference_price', 400);
  return {
    seed: int(c.seed, 0, 2 ** 32 - 1, 'seed'), ticks: int(c.ticks, 1, SIMULATION_LIMITS.ticks, 'ticks'), currency, decimals: dec, reference_price: reference, lots,
    run_id: c.run_id || 'SIM-' + String(c.seed),
    arrivals: {buyer_per_mille: int(c.arrivals.buyer_per_mille, 0, 1000, 'arrivals.buyer_per_mille'), seller_per_mille: int(c.arrivals.seller_per_mille, 0, 1000, 'arrivals.seller_per_mille')},
    order_size: range(c.order_size, 1, SIMULATION_LIMITS.order_size, 'order_size'),
    valuation_noise_bps: int(c.valuation_noise_bps, 0, 5000, 'valuation_noise_bps'),
    markup_bps: range(c.markup_bps, 0, 5000, 'markup_bps'),
    order_ttl_ticks: int(c.order_ttl_ticks, 1, SIMULATION_LIMITS.ticks, 'order_ttl_ticks'),
    quality: {discount_bps_per_point: int(c.quality.discount_bps_per_point, 0, 100, 'quality.discount_bps_per_point'), min_quality: range(c.quality.min_quality, 0, 100, 'quality.min_quality')},
    costs: {taker_fee_bps: int(c.costs.taker_fee_bps, 0, 1000, 'costs.taker_fee_bps'), maker_fee_bps: int(c.costs.maker_fee_bps, 0, 1000, 'costs.maker_fee_bps'),
      settlement_fixed: money(c.costs.settlement_fixed, 'costs.settlement_fixed'), verification_per_unit: money(c.costs.verification_per_unit, 'costs.verification_per_unit'),
      registration_per_unit: money(c.costs.registration_per_unit, 'costs.registration_per_unit')},
  };
}

/** mulberry32: a small 32-bit generator. Not for cryptography; enough to make a run reproducible from its seed. */
export function createRandom(seed) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6D2B79F5) >>> 0; let x = s; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return (x ^ (x >>> 14)) >>> 0; };
  /** Uniform integer in [lo, hi], by rejection (no modulo bias). */
  const between = (lo, hi) => {
    const n = hi - lo + 1;
    if (n <= 1) return lo;
    const limit = Math.floor(4294967296 / n) * n;
    let x;
    do x = next(); while (x >= limit);
    return lo + (x % n);
  };
  return {next, between, chance: perMille => between(0, 999) < perMille};
}

const bps = (value, points) => mulDiv(value, BigInt(10000 + points), 10000n, 'DOWN');
const pct = (values, p) => { if (!values.length) return null; const v = values.slice().sort((a, b) => a - b); return v[Math.min(v.length - 1, Math.ceil(p / 100 * v.length) - 1)]; };
const ratio = (n, d) => d === 0 ? null : (Math.round(n / d * 10000) / 10000).toFixed(4);

/** Runs one simulation. Returns metrics per lot, the trades and the per-tick quotes, and result_hash. */
export function simulate(input = {}) {
  const c = normalizeConfig(input), rand = createRandom(c.seed), fmt = v => v === null ? null : formatScaled(v, c.decimals);
  const lots = c.lots.map(l => ({...l, supply: BigInt(l.supply_units), book: newBook(l.lot_id, c.currency), orders: new Map(), trades: [], quotes: [], abstained: 0,
    placed: {BUY: 0, SELL: 0}, units: {BUY: 0n, SELL: 0n}, filled_units: {BUY: 0n, SELL: 0n}, fill_ticks: [], unfilled_supply: 0n}));
  let seq = 0, agent = 0;
  const best = lot => ({bid: lot.book.bids.length ? lot.book.bids[0].price : null, ask: lot.book.asks.length ? lot.book.asks[0].price : null});
  const remove = (lot, order) => { const list = sideList(lot.book, order.side), i = list.findIndex(e => e.order_id === order.order_id); if (i >= 0) list.splice(i, 1); };

  function place(lot, tick, side, price, quantity) {
    const id = 'O' + (++seq), tenant = 'AGENT-' + (++agent);
    const order = {order_id: id, side, price, quantity, remaining: quantity, tenant, seq, placed_tick: tick, expires_tick: tick + c.order_ttl_ticks, status: 'OPEN'};
    lot.orders.set(id, order); lot.placed[side]++; lot.units[side] += quantity;
    const quote = best(lot), plan = planMatch(order, lot.book, oid => lot.orders.get(oid), true);
    const halfSpread = quote.bid !== null && quote.ask !== null ? (quote.ask - quote.bid) / 2n : null;
    for (const f of plan.fills) {
      const maker = lot.orders.get(f.maker_order_id), q = f.quantity, gross = f.price * q;
      const buyer = side === 'BUY' ? order : maker, seller = side === 'BUY' ? maker : order;
      const explicit = mulDiv(gross, BigInt(c.costs.taker_fee_bps), 10000n, 'UP') + mulDiv(gross, BigInt(c.costs.maker_fee_bps), 10000n, 'UP') + c.costs.settlement_fixed
        + c.costs.verification_per_unit * q + c.costs.registration_per_unit * q;
      lot.trades.push({tick, price: f.price, quantity: q, gross, aggressor: side, buyer_limit: buyer.price, seller_limit: seller.price, explicit_cost: explicit,
        implicit_cost: halfSpread === null ? null : halfSpread * q});
      maker.remaining -= q; order.remaining -= q;
      lot.filled_units.BUY += q; lot.filled_units.SELL += q;
      if (maker.remaining === 0n) { maker.status = 'FILLED'; remove(lot, maker); lot.fill_ticks.push(tick - maker.placed_tick); }
    }
    if (order.remaining === 0n) { order.status = 'FILLED'; lot.fill_ticks.push(0); return; }
    const list = sideList(lot.book, side);
    list.splice(insertionIndex(list, side, {price, seq}), 0, {order_id: id, price, seq});
  }

  for (let tick = 1; tick <= c.ticks; tick++) {
    for (const lot of lots) {
      const noise = () => rand.between(-c.valuation_noise_bps, c.valuation_noise_bps), markup = () => rand.between(c.markup_bps.min, c.markup_bps.max);
      if (rand.chance(c.arrivals.seller_per_mille)) {
        const want = BigInt(rand.between(c.order_size.min, c.order_size.max)), q = want < lot.supply ? want : lot.supply;
        const reservation = bps(c.reference_price, noise()), ask = bps(reservation, markup());
        if (q > 0n && ask > 0n) { lot.supply -= q; place(lot, tick, 'SELL', ask, q); }
      }
      if (rand.chance(c.arrivals.buyer_per_mille)) {
        const minimum = rand.between(c.quality.min_quality.min, c.quality.min_quality.max);
        const q = BigInt(rand.between(c.order_size.min, c.order_size.max));
        const discount = (100 - lot.evidence_quality) * c.quality.discount_bps_per_point;
        const reservation = bps(bps(c.reference_price, -Math.min(discount, 9999)), noise()), bid = bps(reservation, -markup());
        if (lot.evidence_quality < minimum) lot.abstained++;
        else if (bid > 0n) place(lot, tick, 'BUY', bid, q);
      }
      // Orders expire at the end of their last tick; a seller's unfilled units go back to supply.
      for (const o of lot.orders.values()) {
        if (o.status !== 'OPEN' || o.expires_tick > tick) continue;
        o.status = o.remaining === o.quantity ? 'EXPIRED' : 'PARTIALLY_FILLED_EXPIRED';
        remove(lot, o);
        if (o.side === 'SELL') lot.supply += o.remaining;
      }
      const q = best(lot);
      if (q.bid !== null && q.ask !== null && q.bid >= q.ask) fail('SIMULATION_INTERNAL_BOOK_CROSSED', 500);
      const depth = side => sideList(lot.book, side).reduce((n, e) => n + lot.orders.get(e.order_id).remaining, 0n);
      lot.quotes.push({tick, bid: q.bid, ask: q.ask, bid_depth: depth('BUY'), ask_depth: depth('SELL')});
    }
  }

  const perLot = lots.map(lot => {
    const t = lot.trades, volume = t.reduce((n, x) => n + x.quantity, 0n), notional = t.reduce((n, x) => n + x.gross, 0n);
    const vwap = volume ? notional / volume : null;
    const two = lot.quotes.filter(q => q.bid !== null && q.ask !== null);
    const spreadSum = two.reduce((n, q) => n + (q.ask - q.bid), 0n);
    const spreadBpsSum = two.reduce((n, q) => n + mulDiv(q.ask - q.bid, 20000n, q.ask + q.bid, 'DOWN'), 0n);
    const explicit = t.reduce((n, x) => n + x.explicit_cost, 0n), implicitTrades = t.filter(x => x.implicit_cost !== null);
    const implicit = implicitTrades.reduce((n, x) => n + x.implicit_cost, 0n), implicitUnits = implicitTrades.reduce((n, x) => n + x.quantity, 0n);
    // Realised volatility of tick-to-tick changes of the last trade price, in basis points (a statistic, not money).
    const closes = []; let last = null, ti = 0;
    for (let tick = 1; tick <= c.ticks; tick++) { while (ti < t.length && t[ti].tick === tick) last = t[ti++].price; if (last !== null) closes.push(Number(last)); }
    const returns = closes.slice(1).map((p, i) => Math.log(p / closes[i]));
    const mean = returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
    const sd = returns.length > 1 ? Math.sqrt(returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1)) : null;
    return {
      lot_id: lot.lot_id, evidence_quality: lot.evidence_quality, price_kind: 'SIMULATION',
      trades: t.length, volume_units: volume.toString(), notional: fmt(notional), vwap: fmt(vwap), first_price: t.length ? fmt(t[0].price) : null, last_price: t.length ? fmt(t[t.length - 1].price) : null,
      price_low: t.length ? fmt(t.reduce((m, x) => x.price < m ? x.price : m, t[0].price)) : null, price_high: t.length ? fmt(t.reduce((m, x) => x.price > m ? x.price : m, t[0].price)) : null,
      quoted_spread: {mean: two.length ? fmt(spreadSum / BigInt(two.length)) : null, mean_bps: two.length ? (spreadBpsSum / BigInt(two.length)).toString() : null, two_sided_share: ratio(two.length, c.ticks)},
      fills: {buy_orders: lot.placed.BUY, sell_orders: lot.placed.SELL, buy_fill_ratio_units: ratio(Number(lot.filled_units.BUY), Number(lot.units.BUY)),
        sell_fill_ratio_units: ratio(Number(lot.filled_units.SELL), Number(lot.units.SELL)), ticks_to_fill_p50: pct(lot.fill_ticks, 50), ticks_to_fill_p95: pct(lot.fill_ticks, 95)},
      buyers_abstained_on_quality: lot.abstained,
      costs: {explicit_total: fmt(explicit), explicit_per_unit: volume ? fmt(mulDiv(explicit, 1n, volume, 'UP')) : null,
        explicit_bps_of_notional: notional ? mulDiv(explicit, 10000n, notional, 'UP').toString() : null,
        implicit_half_spread_total: fmt(implicit), implicit_per_unit: implicitUnits ? fmt(mulDiv(implicit, 1n, implicitUnits, 'UP')) : null,
        implicit_bps_of_notional: notional && implicitUnits ? mulDiv(implicit, 10000n, implicitTrades.reduce((n, x) => n + x.gross, 0n), 'UP').toString() : null},
      volatility_bps_per_tick: sd === null ? null : Math.round(sd * 10000),
      supply_left_units: lot.supply.toString(),
      trade_log: t.map(x => ({tick: x.tick, price: fmt(x.price), quantity: x.quantity.toString(), aggressor: x.aggressor, buyer_limit: fmt(x.buyer_limit), seller_limit: fmt(x.seller_limit),
        explicit_cost: fmt(x.explicit_cost), implicit_cost: x.implicit_cost === null ? null : fmt(x.implicit_cost)})),
      quotes: lot.quotes.map(q => ({tick: q.tick, bid: fmt(q.bid), ask: fmt(q.ask), bid_depth: q.bid_depth.toString(), ask_depth: q.ask_depth.toString()})),
    };
  });
  const out = {schema: SIMULATION_SCHEMA, simulation_version: SIMULATION_VERSION, boundary: SIMULATION_BOUNDARY, run_id: c.run_id, seed: c.seed, currency: c.currency,
    assumptions: assumptionsOf(c), lots: perLot};
  out.result_hash = hashObject(out);
  return out;
}

function assumptionsOf(c) {
  const f = v => formatScaled(v, c.decimals);
  return {ticks: c.ticks, reference_price: {value: f(c.reference_price), kind: 'ASSUMPTION_NOT_MARKET_DATA'}, lots: c.lots, arrivals: c.arrivals, order_size: c.order_size, valuation_noise_bps: c.valuation_noise_bps,
    markup_bps: c.markup_bps, order_ttl_ticks: c.order_ttl_ticks,
    quality: {...c.quality, channel: 'ASSUMED_BUYER_RULES_ONLY: a discount per point below 100 and a per-buyer minimum quality'},
    costs: {...c.costs, settlement_fixed: f(c.costs.settlement_fixed), verification_per_unit: f(c.costs.verification_per_unit), registration_per_unit: f(c.costs.registration_per_unit)},
    not_modelled: ['resale and secondary holders', 'information and learning', 'market makers and inventory risk', 'registry and settlement delays', 'real buyer behaviour']};
}

/** The run's VWAP per lot as valuation observations of kind SIMULATION (never MARKET_OBSERVED). */
export function simulationObservations(result, {unit = 'tCO2e', observed_on}) {
  return result.lots.filter(l => l.vwap !== null).map(l => ({observation_id: 'OBS-' + result.run_id + '-' + l.lot_id, kind: 'SIMULATION', unit, currency: result.currency,
    price_per_unit: l.vwap, observed_on, simulation: {run_id: result.run_id, seed: result.seed, result_hash: result.result_hash}}));
}

const stat = values => {
  const v = values.filter(x => x !== null && x !== undefined).map(Number);
  if (!v.length) return {n: 0, mean: null, min: null, max: null, sd: null};
  const mean = v.reduce((a, b) => a + b, 0) / v.length, sd = v.length > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - mean) ** 2, 0) / (v.length - 1)) : null;
  const r = x => x === null ? null : Math.round(x * 100) / 100;
  return {n: v.length, mean: r(mean), min: r(Math.min(...v)), max: r(Math.max(...v)), sd: r(sd)};
};

/**
 * Runs the same config for each evidence quality over the given seeds, one lot per run, and summarises the across-seed
 * distribution of VWAP, trades, two-sided share, spread and buyer fill. Statistics are Numbers rounded to two places;
 * they describe the simulation under its assumptions, not a market.
 */
export function evidenceQualityExperiment({base = {}, qualities = [40, 70, 95], seeds = [1, 2, 3, 4, 5], supply_units = 2000} = {}) {
  if (!Array.isArray(qualities) || !qualities.length || qualities.length > 11) fail('SIMULATION_CONFIG_INVALID:qualities', 400);
  if (!Array.isArray(seeds) || !seeds.length || seeds.length > SIMULATION_LIMITS.seeds) fail('SIMULATION_CONFIG_INVALID:seeds', 400);
  const rows = qualities.map(q => {
    const runs = seeds.map(seed => simulate({...base, seed, run_id: 'SIM-EQ-' + q + '-' + seed, lots: [{lot_id: 'LOT-Q' + q, evidence_quality: q, supply_units}]}));
    const lot = r => r.lots[0];
    return {evidence_quality: q, runs: runs.length, result_hashes: runs.map(r => r.result_hash),
      vwap: stat(runs.map(r => lot(r).vwap)), trades: stat(runs.map(r => lot(r).trades)), volume_units: stat(runs.map(r => lot(r).volume_units)),
      two_sided_share: stat(runs.map(r => lot(r).quoted_spread.two_sided_share)), spread_bps: stat(runs.map(r => lot(r).quoted_spread.mean_bps)),
      buy_fill_ratio: stat(runs.map(r => lot(r).fills.buy_fill_ratio_units)), buyers_abstained: stat(runs.map(r => lot(r).buyers_abstained_on_quality))};
  });
  const out = {schema: 'nftm-market-simulation-experiment/1', simulation_version: SIMULATION_VERSION, boundary: SIMULATION_BOUNDARY, question: 'EVIDENCE_QUALITY_UNDER_ASSUMED_BUYER_RULES',
    assumptions: assumptionsOf(normalizeConfig({...base, lots: [{lot_id: 'LOT-Q', evidence_quality: 100, supply_units}]})), seeds, rows};
  out.result_hash = hashObject(out);
  return out;
}
