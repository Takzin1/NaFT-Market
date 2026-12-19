/**
 * Carbon Valuation Engine (research): V = Q × P, with costs and risks kept as separate lines.
 *
 * Pure and exact (BigInt rationals; values rounded down and costs rounded up, once, in the minor unit
 * of the currency). Three price kinds are never mixed:
 *
 *   MARKET_OBSERVED  a price observed on a real market, with a pinned source (URL, SHA-256 of the
 *                    retrieved document, observation and retrieval dates). Only this kind gives the
 *                    headline total value, estimated net value and price range.
 *   MODEL_ESTIMATE   the output of a named, versioned model.
 *   SIMULATION       a price from a seeded simulation run.
 *
 * When there is no MARKET_OBSERVED observation the market price is MISSING and every headline value is
 * null. The engine never fills the gap with a model or simulation price and never invents a price.
 * The evidence quality index is an indicator shown next to the value; it is not applied to the price.
 */
import {fail} from '../shared/errors.mjs';
import {hashObject, HEX64} from '../shared/canonical.mjs';
import {parseRational, add, sub, mul, div, cmp, max, ZERO, ONE, rat, toDecimal, toFraction, isNegative} from '../shared/rational.mjs';

export const VALUATION_SCHEMA = 'nftm-research-valuation/1';
export const VALUATION_VERSION = 'nftm-valuation/1';
export const PRICE_KINDS = Object.freeze(['MARKET_OBSERVED', 'MODEL_ESTIMATE', 'SIMULATION']);
export const VALUATION_CURRENCIES = Object.freeze({JPY: 0, USD: 2});
export const VALUATION_BOUNDARY = 'Research valuation. Not an offer, a quote, a price on this market or an appraisal. A missing market price stays missing.';
const DATE = /^\d{4}-\d{2}-\d{2}$/, OBS_ID = /^OBS-[A-Z0-9-]{1,60}$/;
const COST_KEYS = Object.freeze(['verification_fixed', 'verification_per_unit', 'registration_fixed', 'registration_per_unit', 'transaction_rate']);
const RISK_KEYS = Object.freeze(['liquidity_discount_rate', 'price_volatility_rate']);

const unitRate = (text, code) => { const r = parseRational(text, code); if (isNegative(r) || cmp(r, ONE) > 0) fail(code, 400); return r; };
const nonNeg = (text, code) => { const r = parseRational(text, code); if (isNegative(r)) fail(code, 400); return r; };

/** Checks one observation. A market observation without a pinned source is refused. */
export function checkObservation(o, unit, currency) {
  if (!o || !OBS_ID.test(o.observation_id || '') || !PRICE_KINDS.includes(o.kind)) fail('OBSERVATION_INVALID', 400);
  if (o.unit !== unit) fail('OBSERVATION_UNIT_MISMATCH:' + o.observation_id, 400);
  if (o.currency !== currency) fail('OBSERVATION_CURRENCY_MISMATCH:' + o.observation_id, 400);
  nonNeg(o.price_per_unit, 'OBSERVATION_PRICE_INVALID:' + o.observation_id);
  if (!DATE.test(o.observed_on || '')) fail('OBSERVATION_DATE_INVALID:' + o.observation_id, 400);
  if (o.kind === 'MARKET_OBSERVED') {
    const s = o.source || {};
    if (!/^https:\/\/[\x21-\x7e]{4,400}$/.test(s.url || '') || !HEX64.test(s.document_sha256 || '') || !DATE.test(s.retrieved_on || '') || typeof s.title !== 'string' || !s.title)
      fail('OBSERVATION_SOURCE_REQUIRED:' + o.observation_id, 400);
  }
  if (o.kind === 'MODEL_ESTIMATE' && !(o.model && typeof o.model.model_id === 'string' && typeof o.model.model_version === 'string')) fail('OBSERVATION_MODEL_REQUIRED:' + o.observation_id, 400);
  if (o.kind === 'SIMULATION' && !(o.simulation && typeof o.simulation.run_id === 'string' && Number.isSafeInteger(o.simulation.seed))) fail('OBSERVATION_SIMULATION_REQUIRED:' + o.observation_id, 400);
}

function median(values) {
  const v = values.slice().sort(cmp), m = v.length >> 1;
  return v.length % 2 ? v[m] : div(add(v[m - 1], v[m]), rat(2n));
}

/**
 * input: {quantity: {point, low, high, unit, kind}, currency, observations: [...],
 *         costs: {verification_fixed, verification_per_unit, registration_fixed, registration_per_unit, transaction_rate},
 *         risks: {liquidity_discount_rate, price_volatility_rate}, evidence_quality: <result of evidenceQualityIndex> | null}
 */
export function valuate(input) {
  if (!input || !input.quantity) fail('VALUATION_INPUT_INVALID', 400);
  const {quantity: qIn, currency} = input;
  if (!Object.hasOwn(VALUATION_CURRENCIES, currency)) fail('VALUATION_CURRENCY_UNSUPPORTED', 400);
  const dec = VALUATION_CURRENCIES[currency];
  const Q = {point: nonNeg(qIn.point, 'QUANTITY_INVALID'), low: nonNeg(qIn.low, 'QUANTITY_INVALID'), high: nonNeg(qIn.high, 'QUANTITY_INVALID')};
  if (cmp(Q.low, Q.point) > 0 || cmp(Q.point, Q.high) > 0) fail('QUANTITY_RANGE_INVALID', 400);
  const observations = input.observations || [];
  if (!Array.isArray(observations) || observations.length > 1000) fail('OBSERVATIONS_INVALID', 400);
  const seen = new Set();
  for (const o of observations) { checkObservation(o, qIn.unit, currency); if (seen.has(o.observation_id)) fail('OBSERVATION_DUPLICATE', 400); seen.add(o.observation_id); }
  const costs = {}, risks = {};
  for (const k of COST_KEYS) costs[k] = k === 'transaction_rate' ? unitRate((input.costs || {})[k] ?? '0', 'COST_INVALID:' + k) : nonNeg((input.costs || {})[k] ?? '0', 'COST_INVALID:' + k);
  for (const k of RISK_KEYS) risks[k] = unitRate((input.risks || {})[k] ?? '0', 'RISK_INVALID:' + k);
  const money = (r, mode) => toDecimal(r, dec, mode);

  const costAt = (q, gross) => {
    const verification = add(costs.verification_fixed, mul(costs.verification_per_unit, q));
    const registration = add(costs.registration_fixed, mul(costs.registration_per_unit, q));
    const transaction = mul(costs.transaction_rate, gross);
    return {verification, registration, transaction, total: add(add(verification, registration), transaction)};
  };
  const byKind = {};
  for (const kind of PRICE_KINDS) {
    const obs = observations.filter(o => o.kind === kind);
    if (!obs.length) { byKind[kind] = {kind, status: 'PRICE_MISSING', observation_ids: [], price: null, gross_value: null, costs: null, liquidity_discount: null, net_value: null}; continue; }
    const prices = obs.map(o => parseRational(o.price_per_unit));
    const P = {point: median(prices), low: prices.reduce((a, b) => cmp(a, b) <= 0 ? a : b), high: prices.reduce((a, b) => cmp(a, b) >= 0 ? a : b)};
    const v = risks.price_volatility_rate;
    const Plow = max(mul(P.low, sub(ONE, v)), ZERO), Phigh = mul(P.high, add(ONE, v));
    const gross = {point: mul(Q.point, P.point), low: mul(Q.low, Plow), high: mul(Q.high, Phigh)};
    const cPoint = costAt(Q.point, gross.point), cHigh = costAt(Q.high, gross.high), cLow = costAt(Q.low, gross.low);
    const liq = risks.liquidity_discount_rate, keep = sub(ONE, liq);
    const net = {point: sub(mul(gross.point, keep), cPoint.total), low: sub(mul(gross.low, keep), cHigh.total), high: sub(gross.high, cLow.total)};
    byKind[kind] = {kind, status: 'VALUED', observation_ids: obs.map(o => o.observation_id).sort(),
      price: {point: money(P.point, 'FLOOR'), low: money(Plow, 'FLOOR'), high: money(Phigh, 'CEIL'), basis: 'MEDIAN_AND_RANGE_OF_OBSERVATIONS_WIDENED_BY_PRICE_VOLATILITY_RATE'},
      gross_value: {point: money(gross.point, 'FLOOR'), low: money(gross.low, 'FLOOR'), high: money(gross.high, 'CEIL'), exact_point: toFraction(gross.point)},
      costs: {verification: money(cPoint.verification, 'CEIL'), registration: money(cPoint.registration, 'CEIL'), transaction: money(cPoint.transaction, 'CEIL'), total: money(cPoint.total, 'CEIL')},
      liquidity_discount: money(mul(gross.point, liq), 'CEIL'),
      net_value: {point: money(net.point, 'FLOOR'), low: money(net.low, 'FLOOR'), high: money(net.high, 'CEIL')}};
  }
  const market = byKind.MARKET_OBSERVED;
  const out = {schema: VALUATION_SCHEMA, valuation_version: VALUATION_VERSION, boundary: VALUATION_BOUNDARY, currency, unit: qIn.unit,
    quantity: {point: qIn.point, low: qIn.low, high: qIn.high, kind: qIn.kind || 'UNSPECIFIED'},
    market_price_status: market.status === 'VALUED' ? 'OBSERVED' : 'MISSING',
    headline: market.status === 'VALUED'
      ? {total_value: market.gross_value.point, estimated_net_value: market.net_value.point, price_range: {low: market.price.low, high: market.price.high}, net_value_range: {low: market.net_value.low, high: market.net_value.high}}
      : {total_value: null, estimated_net_value: null, price_range: null, net_value_range: null, reason: 'MARKET_PRICE_MISSING'},
    by_kind: byKind,
    risks: {methodology_uncertainty: {quantity_low: qIn.low, quantity_high: qIn.high}, liquidity_discount_rate: (input.risks || {}).liquidity_discount_rate ?? '0', price_volatility_rate: (input.risks || {}).price_volatility_rate ?? '0'},
    cost_assumptions: Object.fromEntries(COST_KEYS.map(k => [k, (input.costs || {})[k] ?? '0'])),
    evidence_quality: input.evidence_quality || null};
  out.valuation_hash = hashObject(out);
  return out;
}

/**
 * Evidence quality index (0–100, integer, rounded down). Research indicator with declared weights:
 * completeness 40, integrity 30, human attestation 15, registry reconciliation 15. Not a rating of
 * the asset and not applied to any price.
 */
export const EVIDENCE_QUALITY_WEIGHTS = Object.freeze({completeness: 40, integrity: 30, attestation: 15, reconciliation: 15});
export function evidenceQualityIndex({required_types = 0, present_types = 0, evidence_items = 0, hash_verified_items = 0, attested = false, reconciliation = 'NOT_RUN'}) {
  const ratio = (a, b) => b > 0 ? rat(BigInt(Math.min(a, b)), BigInt(b)) : ZERO;
  for (const n of [required_types, present_types, evidence_items, hash_verified_items]) if (!Number.isSafeInteger(n) || n < 0) fail('QUALITY_INPUT_INVALID', 400);
  const parts = {completeness: required_types ? ratio(present_types, required_types) : ONE, integrity: ratio(hash_verified_items, evidence_items),
    attestation: attested ? ONE : ZERO, reconciliation: reconciliation === 'MATCHED' ? ONE : ZERO};
  let total = ZERO;
  const components = {};
  for (const [k, w] of Object.entries(EVIDENCE_QUALITY_WEIGHTS)) { const x = mul(parts[k], rat(BigInt(w))); total = add(total, x); components[k] = {weight: w, ratio: toFraction(parts[k]), points: toDecimal(x, 2, 'FLOOR')}; }
  return {index: Number(toDecimal(total, 0, 'FLOOR')), scale: '0-100', kind: 'EVIDENCE_QUALITY_INDEX_RESEARCH', components, reconciliation};
}
