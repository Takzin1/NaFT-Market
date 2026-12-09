/**
 * Producer revenue distribution — pure calculation (no state, no clock, no I/O).
 *
 * The weights come only from a distribution policy declared by the seller (a producer group
 * such as a cooperative) and approved by a different person. No research estimate, emission
 * reduction or NaFT calculation result is ever used as a weight or turned into an amount.
 *
 * All amounts are BigInt minor units of the settlement currency. Rules:
 *   gross          = market_fee + seller_receipt                       (from the settled trade)
 *   seller_receipt = mrv_cost + coop_fee + holdback + rounding_residual + Σ producer allocations
 * Deductions are basis points of the seller receipt, each rounded DOWN (towards producers).
 * The producer pool is split by declared basis points (sum 10,000) with the largest remainder
 * method; leftover units go to the largest fractional remainders, ties broken by producer_ref
 * in ascending code-unit order. When a payout unit is larger than the minor unit (e.g. whole yen
 * paid out from an 18-decimal unit), every component is a multiple of the unit and the
 * sub-unit remainder of the seller receipt is kept as `rounding_residual` by the seller.
 */
import {fail} from '../shared/errors.mjs';
import {hashObject} from '../shared/canonical.mjs';

export const BPS_TOTAL = 10000n;
export const POLICY_LIMITS = Object.freeze({max_shares: 10000, max_hold_period_days: 90});
export const DEDUCTION_KEYS = Object.freeze(['mrv_cost_bps', 'coop_fee_bps', 'holdback_bps']);
export const METHOD = 'LARGEST_REMAINDER_TIES_BY_PRODUCER_REF_ASC';
const REF = /^PRD-[0-9]{6,}$/;

const byRef = (a, b) => a.producer_ref < b.producer_ref ? -1 : a.producer_ref > b.producer_ref ? 1 : 0;

/** Validate declared deductions and shares. Returns a normalised copy (shares sorted by producer_ref). */
export function normalisePolicyTerms({deductions, shares}) {
  if (!deductions || typeof deductions !== 'object') fail('POLICY_DEDUCTIONS_REQUIRED', 400);
  const d = {};
  let total = 0;
  for (const k of DEDUCTION_KEYS) {
    const v = deductions[k];
    if (!Number.isSafeInteger(v) || v < 0 || v > 10000) fail('POLICY_DEDUCTION_INVALID:' + k, 400);
    d[k] = v; total += v;
  }
  // A guard of this sandbox, not an industry standard: producers must receive a positive share.
  if (total >= 10000) fail('POLICY_DEDUCTIONS_LEAVE_NOTHING_FOR_PRODUCERS', 400);
  if (!Array.isArray(shares) || shares.length < 1) fail('POLICY_SHARES_REQUIRED', 400);
  if (shares.length > POLICY_LIMITS.max_shares) fail('POLICY_TOO_MANY_SHARES', 400);
  const seen = new Set();
  let sum = 0;
  const out = shares.map(s => {
    if (!s || typeof s.producer_ref !== 'string' || !REF.test(s.producer_ref)) fail('POLICY_SHARE_INVALID_PRODUCER_REF', 400);
    if (!Number.isSafeInteger(s.bps) || s.bps <= 0 || s.bps > 10000) fail('POLICY_SHARE_BPS_INVALID', 400);  // zero or negative shares are refused
    if (seen.has(s.producer_ref)) fail('POLICY_DUPLICATE_PRODUCER', 400);
    seen.add(s.producer_ref); sum += s.bps;
    return {producer_ref: s.producer_ref, bps: s.bps};
  }).sort(byRef);
  if (sum !== 10000) fail('POLICY_SHARES_MUST_SUM_TO_10000_BPS', 400);
  return {deductions: d, shares: out};
}

/**
 * Split `total` (BigInt >= 0) by `shares` ([{producer_ref, bps}], bps sum 10,000).
 * Returns [{producer_ref, bps, amount}] sorted by producer_ref; Σ amount === total exactly.
 */
export function largestRemainder(total, shares) {
  if (typeof total !== 'bigint' || total < 0n) fail('INTERNAL_ALLOCATION_TOTAL', 500);
  const sorted = shares.slice().sort(byRef);
  let weight = 0n;
  for (const s of sorted) weight += BigInt(s.bps);
  if (weight !== BPS_TOTAL) fail('INTERNAL_ALLOCATION_WEIGHT', 500);
  const rows = sorted.map((s, i) => { const n = total * BigInt(s.bps); return {i, producer_ref: s.producer_ref, bps: s.bps, amount: n / weight, rem: n % weight}; });
  let leftover = total;
  for (const r of rows) leftover -= r.amount;
  // leftover < number of shares, because it is Σ rem / weight with every rem < weight.
  const order = rows.slice().sort((a, b) => a.rem === b.rem ? a.i - b.i : (a.rem > b.rem ? -1 : 1));
  for (let k = 0n; k < leftover; k++) order[Number(k)].amount += 1n;
  return rows.map(r => ({producer_ref: r.producer_ref, bps: r.bps, amount: r.amount}));
}

/**
 * Distribution of one settled trade.
 * @param gross           notional of the trade (BigInt minor units)
 * @param market_fee      seller-side market fee withheld at settlement
 * @param seller_receipt  what the seller received (= gross - market_fee)
 * @param unit            minor units per payout unit (1n, or 10n**18n for whole yen from an 18-decimal unit)
 */
export function computeDistribution({gross, market_fee, seller_receipt, unit = 1n, deductions, shares}) {
  for (const v of [gross, market_fee, seller_receipt, unit]) if (typeof v !== 'bigint') fail('INTERNAL_DISTRIBUTION_INPUT', 500);
  if (market_fee < 0n || seller_receipt <= 0n || unit <= 0n) fail('DISTRIBUTION_INPUT_OUT_OF_RANGE', 409);
  if (gross !== market_fee + seller_receipt) fail('DISTRIBUTION_GROSS_MISMATCH', 409);
  const terms = normalisePolicyTerms({deductions, shares});
  const units = seller_receipt / unit, rounding_residual = seller_receipt - units * unit;
  const part = bps => units * BigInt(bps) / BPS_TOTAL;              // DOWN
  const mrvU = part(terms.deductions.mrv_cost_bps), coopU = part(terms.deductions.coop_fee_bps), holdU = part(terms.deductions.holdback_bps);
  const poolU = units - mrvU - coopU - holdU;
  if (poolU < 0n) fail('INTERNAL_NEGATIVE_POOL', 500);
  const allocations = largestRemainder(poolU, terms.shares).map(a => ({producer_ref: a.producer_ref, bps: a.bps, amount: a.amount * unit}));
  const out = {gross, market_fee, seller_receipt, unit, mrv_cost: mrvU * unit, coop_fee: coopU * unit, holdback: holdU * unit, rounding_residual,
    producer_pool: poolU * unit, allocations, method: METHOD, rounding: {deductions: 'DOWN', residual: 'KEPT_BY_SELLER_BELOW_PAYOUT_UNIT'}};
  assertConservation(out);
  return out;
}

/** Throws unless both conservation equations hold exactly and no allocation is negative. */
export function assertConservation(d) {
  let sum = 0n;
  for (const a of d.allocations) { if (a.amount < 0n) fail('DISTRIBUTION_NEGATIVE_ALLOCATION', 500); sum += a.amount; }
  if (d.gross !== d.market_fee + d.seller_receipt) fail('DISTRIBUTION_CONSERVATION_GROSS', 500);
  if (sum !== d.producer_pool) fail('DISTRIBUTION_CONSERVATION_POOL', 500);
  if (d.seller_receipt !== d.mrv_cost + d.coop_fee + d.holdback + d.rounding_residual + sum) fail('DISTRIBUTION_CONSERVATION_RECEIPT', 500);
  for (const k of ['mrv_cost', 'coop_fee', 'holdback', 'rounding_residual']) if (d[k] < 0n) fail('DISTRIBUTION_NEGATIVE_COMPONENT', 500);
}

/** Canonical, string-only form for hashing and for the oracle. */
export function distributionDigestInput(d) {
  return {gross: d.gross.toString(), market_fee: d.market_fee.toString(), seller_receipt: d.seller_receipt.toString(), unit: d.unit.toString(),
    mrv_cost: d.mrv_cost.toString(), coop_fee: d.coop_fee.toString(), holdback: d.holdback.toString(), rounding_residual: d.rounding_residual.toString(),
    producer_pool: d.producer_pool.toString(), allocations: d.allocations.map(a => ({producer_ref: a.producer_ref, bps: a.bps, amount: a.amount.toString()})), method: d.method};
}
export function distributionHash(d) { return hashObject(distributionDigestInput(d)); }
