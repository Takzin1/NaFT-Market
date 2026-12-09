import { createHash } from 'node:crypto';
import { tokenizationResearchPreview } from '../../ieee/scripts/ieee-tokenization-research-preview.mjs';
export const VERSION = '1.0.0';
const UNIT = 1000000n, BPS = 10000n, DEN = UNIT * BPS * BPS;
const keys = ['quantity_micro','price_jpy_per_t','probability_bps','fee_bps','cost_jpy'];
function integer(x, key) {
  if (typeof x !== 'string' || !/^(0|[1-9][0-9]{0,23})$/.test(x)) throw new Error('INVALID_INTEGER:'+key);
  return BigInt(x);
}
function bps(x, key) {
  if (!Number.isInteger(x) || x < 0 || x > 10000) throw new Error('INVALID_BPS:'+key);
  return BigInt(x);
}
function parse(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).length !== keys.length ||
      !keys.every(k => Object.hasOwn(x,k))) throw new Error('INVALID_FIELDS');
  return [integer(x.quantity_micro,keys[0]),integer(x.price_jpy_per_t,keys[1]),bps(x.probability_bps,keys[2]),bps(x.fee_bps,keys[3]),integer(x.cost_jpy,keys[4])];
}
function round(n,d) {
  const s = n < 0n ? -1n : 1n;
  const a = n*s;
  return (s*((a+d/2n)/d)).toString();
}
function calc([q,p,prob,fee,c]) {
  const factor = q*prob*(BPS-fee);
  return Object.freeze({
    gross_jpy: round(q*p,UNIT),
    expected_net_jpy: round(factor*p-c*DEN,DEN),
    break_even_price_jpy_per_t: factor === 0n ? null : ((c*DEN+factor-1n)/factor).toString()
  });
}
export function evaluate(input) { return calc(parse(input)); }
// Cache is scoped to one batch; validation precedes lookup, all policy inputs form the key.
export function evaluateBatch(rows) {
  if (!Array.isArray(rows) || rows.length > 1000000) throw new Error('INVALID_BATCH');
  const cache = new Map();
  return rows.map(row => {
    const parsed = parse(row);
    const key = parsed.join(':');
    if (!cache.has(key)) cache.set(key,calc(parsed));
    return cache.get(key);
  });
}
// Price sensitivity compiles invariant terms once, no approximation or float rounding.
export function priceSweep(input, prices) {
  const [q,,prob,fee,c] = parse(input);
  if (!Array.isArray(prices) || prices.length > 1000000) throw new Error('INVALID_BATCH');
  const factor = q*prob*(BPS-fee), fixed = c*DEN;
  const breakeven = factor === 0n ? null : ((fixed+factor-1n)/factor).toString();
  return prices.map(v => {
    const p = integer(v,'price_jpy_per_t');
    return {gross_jpy:round(q*p,UNIT),expected_net_jpy:round(factor*p-fixed,DEN),break_even_price_jpy_per_t:breakeven};
  });
}
export function fromMRVPreview(input, assumptions) {
  const preview = tokenizationResearchPreview(input);
  const amount = preview.mode === 'RESEARCH_ESTIMATE' ? preview.research_estimate_tco2e : preview.simulated_eligible_tco2e;
  const [w,f=''] = amount.split('.');
  if (!assumptions || Object.keys(assumptions).length !== 4 || !keys.slice(1).every(k=>Object.hasOwn(assumptions,k))) throw new Error('INVALID_ASSUMPTIONS');
  const scenario = {...assumptions,quantity_micro:(BigInt(w)*UNIT+BigInt(f.padEnd(6,'0'))).toString()};
  const result = evaluate(scenario);
  const body = {schema:'naft-valuation-receipt/1',formula_version:VERSION,quantity_kind:preview.mode,
    source_package_hash:preview.source_package_hash,preview_receipt_hash:preview.receipt_hash,
    scenario,result,valuation_status:'HYPOTHETICAL_NOT_MARKET_QUOTE',formal_certification:false,
    certified_tco2e:null,production_mint_authorized:false};
  // Fixed schema and sorted scenario keys make the receipt deterministic.
  body.scenario = Object.fromEntries(keys.map(k=>[k,scenario[k]]));
  return {...body,receipt_hash:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
}
