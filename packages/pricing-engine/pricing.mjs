/**
 * Pricing and valuation: reference feeds, conversions, pricing health and quotes.
 *
 * Price kinds are kept apart and labelled: MARKET_TRADE (a fill on this sandbox),
 * LISTING (a seller's limit), BID/ASK (resting orders), REFERENCE_USER_ASSUMPTION
 * (a value typed in by a participant) and FEED_USER_ASSUMPTION (FX / peg values typed in
 * by the market admin). No external price feed is connected and no research estimate is
 * ever converted into a price.
 */
import {fail} from '../shared/errors.mjs';
import {CURRENCIES, currency, RATE_SCALE, mulDiv, parseRate, formatScaled, RATE_DECIMALS} from '../shared/money.mjs';
export {quoteSimulatedStableUnits} from '../../src/market.mjs';

export const PRICING_DEFAULTS = Object.freeze({
  max_peg_deviation_bps: 50,      // |peg - 1| above 0.50% halts new settlement in that currency
  max_fx_jump_bps: 2000,          // a jump above 20% versus the previous value is an anomaly until confirmed
  quote_ttl_ms: 60_000,
  feed_ttl_ms_max: 7 * 24 * 3600 * 1000
});
export const FEED_SOURCES = Object.freeze(['USER_ASSUMPTION_NOT_MARKET_DATA']);

export function newPricingState() { return {fx: new Map(), pegs: new Map()}; }

/** FX feed: JPY per 1 USD. */
export function prepareFx(state, {rate, source, ttl_ms, confidence}, nowMs, config = PRICING_DEFAULTS) {
  if (!FEED_SOURCES.includes(source)) fail('LIVE_FEEDS_NOT_SUPPORTED', 400);
  if (!Number.isSafeInteger(ttl_ms) || ttl_ms < 1000 || ttl_ms > config.feed_ttl_ms_max) fail('INVALID_FEED_TTL', 400);
  if (!['LOW', 'MEDIUM', 'HIGH'].includes(confidence)) fail('INVALID_FEED_CONFIDENCE', 400);
  const value = parseRate(rate, 'INVALID_FX_RATE'), previous = state.fx.get('USD/JPY');
  let anomaly = false;
  if (previous) {
    const diff = value > previous.rate ? value - previous.rate : previous.rate - value;
    anomaly = diff * 10000n > previous.rate * BigInt(config.max_fx_jump_bps);
  }
  return {pair: 'USD/JPY', rate: value, rate_text: rate, source, confidence, observed_at: nowMs, expires_at: nowMs + ttl_ms, anomaly, anomaly_confirmed: false,
    previous_rate_text: previous ? previous.rate_text : null};
}
/** Peg feed: value of 1 simulated unit in its reference fiat (USD for SIM-USDC, JPY for SIM-JPYC). */
export function preparePeg(state, {currency: code, value, source, ttl_ms, confidence}, nowMs, config = PRICING_DEFAULTS) {
  const c = currency(code);
  if (!c.settlement) fail('NOT_A_SETTLEMENT_CURRENCY', 400);
  if (!FEED_SOURCES.includes(source)) fail('LIVE_FEEDS_NOT_SUPPORTED', 400);
  if (!Number.isSafeInteger(ttl_ms) || ttl_ms < 1000 || ttl_ms > config.feed_ttl_ms_max) fail('INVALID_FEED_TTL', 400);
  if (!['LOW', 'MEDIUM', 'HIGH'].includes(confidence)) fail('INVALID_FEED_CONFIDENCE', 400);
  const scaled = parseRate(value, 'INVALID_PEG_VALUE');
  const deviation = scaled > RATE_SCALE ? scaled - RATE_SCALE : RATE_SCALE - scaled;
  const deviationBps = Number(mulDiv(deviation, 10000n, RATE_SCALE, 'UP'));
  return {currency: code, reference: c.peg_reference, value: scaled, value_text: value, source, confidence, observed_at: nowMs, expires_at: nowMs + ttl_ms, deviation_bps: deviationBps};
}

/** OK only when every feed needed to value and settle `code` is present, fresh, not anomalous and within the peg band. */
export function pricingHealth(state, code, nowMs, config = PRICING_DEFAULTS) {
  const c = currency(code), reasons = [];
  if (!c.settlement) return {currency: code, status: 'NOT_SETTLEMENT_CURRENCY', reasons: []};
  const peg = state.pegs.get(code), fx = state.fx.get('USD/JPY');
  if (!peg) reasons.push('PEG_FEED_MISSING');
  else {
    if (nowMs > peg.expires_at) reasons.push('PEG_FEED_EXPIRED');
    if (peg.deviation_bps > config.max_peg_deviation_bps) reasons.push('PEG_DEVIATION');
  }
  if (!fx) reasons.push('FX_FEED_MISSING');
  else {
    if (nowMs > fx.expires_at) reasons.push('FX_FEED_EXPIRED');
    if (fx.anomaly && !fx.anomaly_confirmed) reasons.push('FX_ANOMALY_UNCONFIRMED');
  }
  return {currency: code, status: reasons.length ? 'HALTED' : 'OK', reasons, peg_deviation_bps: peg ? peg.deviation_bps : null, checked_at: nowMs};
}

/**
 * Exact conversion between any two known currencies through the feeds, rounded once at the
 * end with the target currency's declared rule (override with `mode`).
 */
export function convert(state, minor, from, to, mode) {
  const f = currency(from), t = currency(to);
  if (from === to) return minor;
  let num = 1n, den = 1n, fiat = from;
  if (f.settlement) {
    const peg = state.pegs.get(from);
    if (!peg) fail('PEG_FEED_MISSING', 409);
    num *= peg.value; den *= RATE_SCALE; fiat = f.peg_reference;
  }
  let targetFiat = t.settlement ? t.peg_reference : to;
  if (fiat !== targetFiat) {
    const fx = state.fx.get('USD/JPY');
    if (!fx) fail('FX_FEED_MISSING', 409);
    if (fiat === 'USD' && targetFiat === 'JPY') { num *= fx.rate; den *= RATE_SCALE; }
    else { num *= RATE_SCALE; den *= fx.rate; }
  }
  if (t.settlement) {
    const peg = state.pegs.get(to);
    if (!peg) fail('PEG_FEED_MISSING', 409);
    num *= RATE_SCALE; den *= peg.value;
  }
  return mulDiv(minor * num * 10n ** BigInt(t.decimals), 1n, den * 10n ** BigInt(f.decimals), mode || t.rounding);
}
/** Values of an amount in every display currency. Estimates; never offers. */
export function displayValues(state, minor, code) {
  const out = {};
  for (const target of Object.keys(CURRENCIES)) {
    try { out[target] = formatScaled(convert(state, minor, code, target), CURRENCIES[target].decimals); }
    catch (error) { out[target] = null; }
  }
  return out;
}
export function feedView(feed) {
  if (!feed) return null;
  const out = Object.assign({}, feed);
  for (const k of ['rate', 'value']) if (typeof out[k] === 'bigint') out[k] = formatScaled(out[k], RATE_DECIMALS);
  out.observed_at = new Date(feed.observed_at).toISOString(); out.expires_at = new Date(feed.expires_at).toISOString();
  return out;
}
