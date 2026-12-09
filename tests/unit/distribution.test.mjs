// P82: pure distribution engine — exact conservation, largest remainder, determinism, refusal of
// invalid policies, and agreement with the independent Python `fractions` oracle.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {computeDistribution, largestRemainder, normalisePolicyTerms, distributionDigestInput, distributionHash, assertConservation} from '../../packages/distribution-engine/distribution.mjs';

const ORACLE = fileURLToPath(new URL('../oracle/distribution_oracle.py', import.meta.url));
const codeOf = fn => { try { fn(); return null; } catch (e) { return e.code || e.message; } };
/** Small deterministic PRNG (mulberry32) so failures are reproducible from the seed. */
export function prng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const ref = n => 'PRD-' + String(n).padStart(6, '0');
/** Random bps vector summing to exactly 10,000 with every share >= 1. */
function randomShares(r, n) {
  const cuts = new Set();
  while (cuts.size < n - 1) cuts.add(1 + Math.floor(r() * 9999));
  const points = [0, ...[...cuts].sort((a, b) => a - b), 10000];
  const refs = new Set();
  while (refs.size < n) refs.add(1 + Math.floor(r() * 1e6));
  return [...refs].map((x, i) => ({producer_ref: ref(x), bps: points[i + 1] - points[i]}));
}
function randomCase(r) {
  const decimals = [0, 2, 6, 18][Math.floor(r() * 4)];
  const unit = decimals === 18 && r() < 0.5 ? 10n ** 18n : 1n;
  const digits = 1 + Math.floor(r() * (decimals + 10));
  let receipt = 0n;
  for (let i = 0; i < digits; i++) receipt = receipt * 10n + BigInt(Math.floor(r() * 10));
  receipt += 1n;
  const fee = BigInt(Math.floor(r() * 1000));
  const a = Math.floor(r() * 3000), b = Math.floor(r() * 3000), c = Math.floor(r() * 3000);
  return {gross: receipt + fee, market_fee: fee, seller_receipt: receipt, unit, deductions: {mrv_cost_bps: a, coop_fee_bps: b, holdback_bps: c}, shares: randomShares(r, 1 + Math.floor(r() * (r() < 0.1 ? 400 : 12)))};
}

test('three producers: exact split, deductions rounded down, remainder by largest fraction then producer_ref', () => {
  const d = computeDistribution({gross: 100000n, market_fee: 300n, seller_receipt: 99700n, deductions: {mrv_cost_bps: 500, coop_fee_bps: 300, holdback_bps: 1000},
    shares: [{producer_ref: 'PRD-000003', bps: 3333}, {producer_ref: 'PRD-000001', bps: 3334}, {producer_ref: 'PRD-000002', bps: 3333}]});
  // 99700 * 5% = 4985, 3% = 2991, 10% = 9970 ; pool = 81754
  assert.deepEqual([d.mrv_cost, d.coop_fee, d.holdback, d.rounding_residual, d.producer_pool], [4985n, 2991n, 9970n, 0n, 81754n]);
  // quotas: 27256.78..., 27248.60..., 27248.60... -> floors 27256 + 27248 + 27248 = 81752, two leftover units
  assert.deepEqual(d.allocations.map(a => [a.producer_ref, a.amount]), [['PRD-000001', 27257n], ['PRD-000002', 27249n], ['PRD-000003', 27248n]]);
  assertConservation(d);
});

test('ties in the fractional remainder go to the smaller producer_ref', () => {
  const out = largestRemainder(2n, [{producer_ref: 'PRD-000009', bps: 2500}, {producer_ref: 'PRD-000002', bps: 2500}, {producer_ref: 'PRD-000005', bps: 2500}, {producer_ref: 'PRD-000001', bps: 2500}]);
  assert.deepEqual(out.map(a => [a.producer_ref, a.amount]), [['PRD-000001', 1n], ['PRD-000002', 1n], ['PRD-000005', 0n], ['PRD-000009', 0n]]);
  // Code-unit order, not numeric order: PRD-1000000 sorts before PRD-999999.
  const wide = largestRemainder(1n, [{producer_ref: 'PRD-999999', bps: 5000}, {producer_ref: 'PRD-1000000', bps: 5000}]);
  assert.deepEqual(wide.map(a => [a.producer_ref, a.amount]), [['PRD-1000000', 1n], ['PRD-999999', 0n]]);
});

test('whole-yen payout unit from an 18-decimal unit keeps the sub-yen remainder with the seller', () => {
  const unit = 10n ** 18n, receipt = 2791n * unit + 600000000000000000n;      // 2,791.6 yen-equivalent
  const d = computeDistribution({gross: receipt + 8n * unit + 400000000000000000n, market_fee: 8n * unit + 400000000000000000n, seller_receipt: receipt, unit,
    deductions: {mrv_cost_bps: 300, coop_fee_bps: 200, holdback_bps: 0}, shares: [{producer_ref: 'PRD-000001', bps: 5000}, {producer_ref: 'PRD-000002', bps: 5000}]});
  assert.equal(d.rounding_residual, 600000000000000000n);
  for (const k of ['mrv_cost', 'coop_fee', 'holdback', 'producer_pool']) assert.equal(d[k] % unit, 0n, k + ' is whole yen');
  for (const a of d.allocations) assert.equal(a.amount % unit, 0n);
  assertConservation(d);
});

test('invalid policies are refused (negative, zero, duplicate, unknown format, wrong sum, deductions that leave nothing)', () => {
  const ok = {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0};
  const cases = [
    [{deductions: ok, shares: [{producer_ref: 'PRD-000001', bps: 10001}, {producer_ref: 'PRD-000002', bps: -1}]}, 'POLICY_SHARE_BPS_INVALID'],
    [{deductions: ok, shares: [{producer_ref: 'PRD-000001', bps: 10000}, {producer_ref: 'PRD-000002', bps: 0}]}, 'POLICY_SHARE_BPS_INVALID'],
    [{deductions: ok, shares: [{producer_ref: 'PRD-000001', bps: 5000}, {producer_ref: 'PRD-000001', bps: 5000}]}, 'POLICY_DUPLICATE_PRODUCER'],
    [{deductions: ok, shares: [{producer_ref: 'farmer-tanaka', bps: 10000}]}, 'POLICY_SHARE_INVALID_PRODUCER_REF'],
    [{deductions: ok, shares: [{producer_ref: 'PRD-000001', bps: 9999}]}, 'POLICY_SHARES_MUST_SUM_TO_10000_BPS'],
    [{deductions: ok, shares: [{producer_ref: 'PRD-000001', bps: 5000.5}, {producer_ref: 'PRD-000002', bps: 4999.5}]}, 'POLICY_SHARE_BPS_INVALID'],
    [{deductions: {mrv_cost_bps: 5000, coop_fee_bps: 5000, holdback_bps: 0}, shares: [{producer_ref: 'PRD-000001', bps: 10000}]}, 'POLICY_DEDUCTIONS_LEAVE_NOTHING_FOR_PRODUCERS'],
    [{deductions: {mrv_cost_bps: -1, coop_fee_bps: 0, holdback_bps: 0}, shares: [{producer_ref: 'PRD-000001', bps: 10000}]}, 'POLICY_DEDUCTION_INVALID:mrv_cost_bps'],
    [{deductions: ok, shares: []}, 'POLICY_SHARES_REQUIRED']
  ];
  for (const [terms, code] of cases) assert.equal(codeOf(() => normalisePolicyTerms(terms)), code, JSON.stringify(terms));
  assert.equal(codeOf(() => computeDistribution({gross: 10n, market_fee: 1n, seller_receipt: 8n, deductions: ok, shares: [{producer_ref: 'PRD-000001', bps: 10000}]})), 'DISTRIBUTION_GROSS_MISMATCH');
  assert.equal(codeOf(() => computeDistribution({gross: 10, market_fee: 0n, seller_receipt: 10n, deductions: ok, shares: [{producer_ref: 'PRD-000001', bps: 10000}]})), 'INTERNAL_DISTRIBUTION_INPUT', 'Number amounts (floating point) are refused');
});

test('property: 3,000 random cases conserve exactly, stay within one unit of the exact quota, and are deterministic', () => {
  const r = prng(820001);
  for (let n = 0; n < 3000; n++) {
    const c = randomCase(r), d = computeDistribution(c);
    assertConservation(d);
    const poolUnits = d.producer_pool / c.unit;
    for (const a of d.allocations) {
      const exactTimes10000 = poolUnits * BigInt(a.bps), units = a.amount / c.unit;   // |units - pool*bps/10000| < 1
      assert.ok(units * 10000n >= exactTimes10000 - 9999n && units * 10000n <= exactTimes10000 + 10000n, 'case ' + n);
      assert.ok(a.amount >= 0n);
    }
    // Same input in a different order gives the same output and the same hash.
    const shuffled = Object.assign({}, c, {shares: c.shares.slice().reverse()});
    assert.equal(distributionHash(computeDistribution(shuffled)), distributionHash(d));
  }
});

test('oracle: JavaScript results equal the independent Python fractions oracle on 1,500 random cases', t => {
  const py = spawnSync('python3', ['--version']);
  if (py.status !== 0) {
    if (process.env.NFTM_REQUIRE_ORACLE === '1') assert.fail('python3 is required for the oracle comparison');
    t.skip('python3 not available (set NFTM_REQUIRE_ORACLE=1 to make this a failure)');
    return;
  }
  const r = prng(820002), cases = [];
  for (let n = 0; n < 1500; n++) cases.push(randomCase(r));
  // Edge cases: one producer, a pool smaller than the number of producers, a 10,000-producer policy.
  cases.push({gross: 1n, market_fee: 0n, seller_receipt: 1n, unit: 1n, deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0}, shares: [{producer_ref: ref(1), bps: 10000}]});
  cases.push({gross: 5n, market_fee: 0n, seller_receipt: 5n, unit: 1n, deductions: {mrv_cost_bps: 0, coop_fee_bps: 0, holdback_bps: 0}, shares: randomShares(prng(3), 9)});
  cases.push({gross: 123456789n, market_fee: 0n, seller_receipt: 123456789n, unit: 1n, deductions: {mrv_cost_bps: 123, coop_fee_bps: 456, holdback_bps: 789}, shares: Array.from({length: 10000}, (_, i) => ({producer_ref: ref(i + 1), bps: 1}))});
  const input = JSON.stringify({cases: cases.map(c => ({gross: c.gross.toString(), market_fee: c.market_fee.toString(), seller_receipt: c.seller_receipt.toString(), unit: c.unit.toString(), deductions: c.deductions, shares: c.shares}))});
  const out = spawnSync('python3', ['-I', '-B', ORACLE], {input, maxBuffer: 256 * 1024 * 1024});
  assert.equal(out.status, 0, String(out.stderr));
  const results = JSON.parse(out.stdout).results;
  assert.equal(results.length, cases.length);
  cases.forEach((c, i) => assert.deepEqual(distributionDigestInput(computeDistribution(c)), results[i], 'case ' + i));
});
