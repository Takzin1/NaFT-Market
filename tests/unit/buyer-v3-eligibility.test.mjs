// The market eligibility rule of Buyer Verification v3, checked on every combination of dimension statuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {decideEligibility, DIMENSIONS, STATUSES} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';

const RANK = {FAIL: 0, STALE: 1, UNKNOWN: 2, NOT_APPLICABLE: 3, PASS: 4};
const STATES = ['LISTED', 'ISSUED', 'TRANSFERRED', 'VERIFIED', 'DISPUTED', 'RETIRED', 'INVALIDATED'];
function* vectors() {
  const n = DIMENSIONS.length, k = STATUSES.length;
  for (let i = 0; i < k ** n; i++) { const v = {}; let x = i; for (const d of DIMENSIONS) { v[d] = STATUSES[x % k]; x = Math.floor(x / k); } yield v; }
}

test('eligibility: PASS only when all seven dimensions pass and the record is listed; RETIRED and INVALIDATED never pass', t => {
  let combos = 0, passes = 0;
  for (const v of vectors()) {
    for (const state of STATES) {
      const never = state === 'RETIRED' || state === 'INVALIDATED';
      const e = decideEligibility(v, {state, neverPurchasable: never});
      combos++;
      const allPass = DIMENSIONS.every(d => v[d] === 'PASS');
      assert.equal(e.status === 'PASS', allPass && state === 'LISTED' && !never, JSON.stringify({v, state}));
      if (e.status === 'PASS') passes++;
      if (never) { assert.equal(e.status, 'FAIL'); assert.equal(e.never_purchasable, true); }
      // No single PASS decides: with any other dimension not PASS, eligibility is not PASS.
      if (DIMENSIONS.some(d => v[d] !== 'PASS')) assert.notEqual(e.status, 'PASS');
      // An unknown value is not turned into a refusal: without FAIL and STALE, the result is UNKNOWN, not FAIL.
      const statuses = DIMENSIONS.map(d => v[d]);
      if (!never && !statuses.includes('FAIL') && !statuses.includes('STALE') && statuses.some(s => s === 'UNKNOWN' || s === 'NOT_APPLICABLE')) assert.equal(e.status, 'UNKNOWN');
      if (!never && statuses.includes('FAIL')) assert.equal(e.status, 'FAIL');
      if (!never && !statuses.includes('FAIL') && statuses.includes('STALE')) assert.equal(e.status, 'STALE');
      // Every dimension that is not PASS is named.
      for (const d of DIMENSIONS) if (v[d] !== 'PASS') assert.ok(e.blocking.includes(d + ':' + v[d]));
    }
  }
  assert.equal(combos, 5 ** 7 * STATES.length);
  assert.equal(passes, 1);
  t.diagnostic(combos + ' combinations of seven dimension statuses and ' + STATES.length + ' record states; ' + passes + ' gives PASS');
});

test('eligibility is monotone: making one dimension worse never makes the result better', () => {
  const order = s => ({FAIL: 0, STALE: 1, UNKNOWN: 2, PASS: 3})[s];
  let pairs = 0;
  for (const v of vectors()) {
    const base = decideEligibility(v, {state: 'LISTED'}).status;
    for (const d of DIMENSIONS) for (const s of STATUSES) {
      if (RANK[s] >= RANK[v[d]]) continue;
      const worse = decideEligibility({...v, [d]: s}, {state: 'LISTED'}).status;
      assert.ok(order(worse) <= order(base), JSON.stringify({v, d, s, base, worse}));
      pairs++;
    }
  }
  assert.ok(pairs > 500000);
});
