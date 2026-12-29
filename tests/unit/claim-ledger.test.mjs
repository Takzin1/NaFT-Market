// PROJECT VERITAS Gate B-1: double issuance, double counting and double transfer are three separate checks over
// synthetic registry data. Every case below is synthetic; registry names are the sandbox's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import {checkClaimLedger} from '../../packages/rights-engine/claim-ledger.mjs';

const R = 'NFTM-MOCK-CREDIT-REGISTRY', R2 = 'NFTM-MANUAL-REGISTRY';
const block = (id, over = {}) => ({registry_id: R, block_id: id, serial_start: 1, serial_end: 100, holder: 'T-FARM', activity_id: 'ACT-' + id, field_id: 'FLD-' + id,
  methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1', monitoring: {start: '2026-04-01', end: '2026-09-30'}, evidence_root: [...id].map(c => c.charCodeAt(0).toString(16)).join('').padStart(64, '0'), ...over});
let n = 0;
const tr = (seq, from, to, s, e, over = {}) => ({registry_id: R, event_id: 'EV-' + (over.id || ++n), seq, type: 'TRANSFER', serial_start: s, serial_end: e, from, to, at: '2026-10-0' + Math.min(9, seq) + 'T00:00:00.000Z', ...over});
const ret = (seq, from, s, e, over = {}) => ({registry_id: R, event_id: 'EV-' + (over.id || ++n), seq, type: 'RETIREMENT', serial_start: s, serial_end: e, from, at: '2026-10-0' + Math.min(9, seq) + 'T00:00:00.000Z', ...over});
const status = (out, check) => out.checks.find(c => c.check === check).status;
const codes = (out, check) => out.checks.find(c => c.check === check).findings.map(f => f.code);
const verdicts = out => Object.fromEntries(out.checks.map(c => [c.check, c.status]));

test('three checks pass on consistent data and never share a verdict', () => {
  const ok = checkClaimLedger({blocks: [block('A'), block('B', {serial_start: 101, serial_end: 200})], events: [tr(1, 'T-FARM', 'T-FOOD', 1, 40), ret(2, 'T-FOOD', 1, 40)]});
  assert.deepEqual(verdicts(ok), {DOUBLE_ISSUANCE: 'PASS', DOUBLE_COUNTING: 'PASS', DOUBLE_TRANSFER: 'PASS'});
  assert.ok(ok.checks.every(c => c.human_review_required === false));
  // A double issuance does not change the transfer or counting verdicts.
  const di = checkClaimLedger({blocks: [block('A'), block('B', {serial_start: 50, serial_end: 150})], events: [tr(1, 'T-FARM', 'T-FOOD', 1, 40)]});
  assert.deepEqual(verdicts(di), {DOUBLE_ISSUANCE: 'FAIL', DOUBLE_COUNTING: 'PASS', DOUBLE_TRANSFER: 'PASS'});
  assert.deepEqual(di.checks[0].findings[0].serials, {serial_start: 50, serial_end: 100});
  assert.match(ok.boundary, /not a registry statement, a certification or a legal right/);
});

test('double issuance: the same serials or the same claim issued twice, also across registries and methodology versions', () => {
  const same = checkClaimLedger({blocks: [block('A'), block('B', {serial_start: 101, serial_end: 200, activity_id: 'ACT-A', methodology_version: '2', monitoring: {start: '2026-09-01', end: '2027-02-28'}})]});
  assert.deepEqual(codes(same, 'DOUBLE_ISSUANCE'), ['SAME_CLAIM_ISSUED_TWICE']);
  assert.deepEqual(same.checks[0].findings[0].period, {start: '2026-09-01', end: '2026-09-30'});
  assert.deepEqual(same.checks[0].findings[0].methodology_versions, ['1', '2']);
  const across = checkClaimLedger({blocks: [block('A'), block('B', {registry_id: R2, activity_id: 'ACT-A'})]});
  assert.equal(status(across, 'DOUBLE_ISSUANCE'), 'FAIL');
  assert.deepEqual(across.checks[0].findings[0].registries, [R, R2].sort());
  // Serials of different registries are different numbers: no SERIALS_ISSUED_TWICE.
  assert.ok(!codes(across, 'DOUBLE_ISSUANCE').includes('SERIALS_ISSUED_TWICE'));
  // Next season of the same activity: no overlap.
  const next = checkClaimLedger({blocks: [block('A'), block('B', {serial_start: 101, serial_end: 200, activity_id: 'ACT-A', monitoring: {start: '2026-10-01', end: '2027-03-31'}})]});
  assert.equal(status(next, 'DOUBLE_ISSUANCE'), 'PASS');
});

test('double counting: one reduction under two methodologies, one field, one evidence root, or units retired twice', () => {
  const other = checkClaimLedger({blocks: [block('A'), block('B', {serial_start: 101, serial_end: 200, activity_id: 'ACT-A', methodology_id: 'NFTM-RES-SOIL-C'})]});
  assert.deepEqual(codes(other, 'DOUBLE_COUNTING'), ['SAME_REDUCTION_OTHER_METHODOLOGY']);
  assert.equal(status(other, 'DOUBLE_ISSUANCE'), 'PASS');
  const field = checkClaimLedger({blocks: [block('A'), block('B', {serial_start: 101, serial_end: 200, field_id: 'FLD-A', methodology_id: 'NFTM-RES-SOIL-C'})]});
  assert.equal(field.checks[1].findings[0].on, 'field');
  const root = checkClaimLedger({blocks: [block('A', {evidence_root: 'f'.repeat(64)}), block('B', {serial_start: 101, serial_end: 200, evidence_root: 'f'.repeat(64)})]});
  assert.deepEqual(codes(root, 'DOUBLE_COUNTING'), ['SAME_EVIDENCE_ROOT']);
  const twice = checkClaimLedger({blocks: [block('A')], events: [ret(1, 'T-FARM', 1, 10), ret(2, 'T-FARM', 5, 15)]});
  assert.deepEqual(codes(twice, 'DOUBLE_COUNTING'), ['UNITS_RETIRED_TWICE']);
  assert.deepEqual(twice.checks[1].findings[0].retired_ranges, [{serial_start: 5, serial_end: 10}]);
});

test('double transfer: partial transfers, competing transfers, transfer after retirement and after validity', () => {
  // Partial: 1-40 to T-FOOD, then the farm still holds 41-100 and may transfer that; 30-50 overlaps units it no longer holds.
  const partial = checkClaimLedger({blocks: [block('A')], events: [tr(1, 'T-FARM', 'T-FOOD', 1, 40), tr(2, 'T-FARM', 'T-TRADE', 41, 100), tr(3, 'T-FARM', 'T-TRADE', 30, 50)]});
  assert.deepEqual(codes(partial, 'DOUBLE_TRANSFER'), ['TRANSFER_BY_NON_HOLDER']);
  assert.deepEqual(partial.checks[2].findings[0].holders.sort(), ['T-FOOD', 'T-TRADE']);
  assert.deepEqual(partial.holdings.A.map(r => [r.serial_start, r.serial_end, r.holder]), [[1, 40, 'T-FOOD'], [41, 100, 'T-TRADE']]);
  // Competing: the same units sent to two buyers; the first in registry order wins, the second is the finding.
  const rivals = [tr(1, 'T-FARM', 'T-FOOD', 1, 100), tr(2, 'T-FARM', 'T-TRADE', 1, 100)];
  const competing = checkClaimLedger({blocks: [block('A')], events: rivals});
  assert.deepEqual(codes(competing, 'DOUBLE_TRANSFER'), ['TRANSFER_BY_NON_HOLDER']);
  assert.equal(competing.checks[2].findings[0].event_id, rivals[1].event_id);
  assert.deepEqual(competing.holdings.A.map(r => r.holder), ['T-FOOD']);
  const after = checkClaimLedger({blocks: [block('A')], events: [ret(1, 'T-FARM', 1, 100), tr(2, 'T-FARM', 'T-FOOD', 90, 100)]});
  assert.deepEqual(codes(after, 'DOUBLE_TRANSFER'), ['TRANSFER_AFTER_RETIREMENT']);
  assert.equal(status(after, 'DOUBLE_COUNTING'), 'PASS');
  const expired = checkClaimLedger({blocks: [block('A', {valid_until: '2026-10-02'})], events: [tr(1, 'T-FARM', 'T-FOOD', 1, 10), tr(3, 'T-FOOD', 'T-TRADE', 1, 10, {seq: 2, at: '2026-10-03T00:00:00.000Z'})]});
  assert.deepEqual(codes(expired, 'DOUBLE_TRANSFER'), ['TRANSFER_AFTER_VALIDITY']);
  const stranger = checkClaimLedger({blocks: [block('A')], events: [ret(1, 'T-TRADE', 1, 1)]});
  assert.deepEqual(codes(stranger, 'DOUBLE_TRANSFER'), ['RETIREMENT_BY_NON_HOLDER']);
});

test('registry delay, duplicates and reordering: unknown stays unknown, repeats are idempotent, order is the registry sequence', () => {
  const events = [tr(1, 'T-FARM', 'T-FOOD', 1, 40), tr(3, 'T-FOOD', 'T-TRADE', 1, 40)];
  const delayed = checkClaimLedger({blocks: [block('A')], events});
  assert.equal(status(delayed, 'DOUBLE_TRANSFER'), 'UNKNOWN');
  assert.deepEqual(delayed.checks[2].findings.map(f => [f.code, f.missing_seq]), [['REGISTRY_SEQUENCE_GAP', 2]]);
  assert.deepEqual(delayed.undecided_events.map(e => e.event_id), [events[1].event_id]);
  assert.equal(delayed.checks[2].findings[0].verdict, 'UNKNOWN');
  // The registry says it published 3 events; only 1 arrived.
  const head = checkClaimLedger({blocks: [block('A')], events: [events[0]], registry_heads: {[R]: 3}});
  assert.equal(status(head, 'DOUBLE_TRANSFER'), 'UNKNOWN');
  // The same event twice is ignored; the same id with other content is a finding.
  const dup = checkClaimLedger({blocks: [block('A')], events: [events[0], {...events[0]}]});
  assert.equal(status(dup, 'DOUBLE_TRANSFER'), 'PASS');
  assert.deepEqual(dup.notes.map(x => x.code), ['DUPLICATE_EVENT_IGNORED']);
  const reused = checkClaimLedger({blocks: [block('A')], events: [events[0], {...events[0], to: 'T-TRADE'}]});
  assert.deepEqual(codes(reused, 'DOUBLE_TRANSFER'), ['EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT']);
  const twoAtOne = checkClaimLedger({blocks: [block('A')], events: [events[0], {...events[1], seq: 1}]});
  assert.deepEqual(codes(twoAtOne, 'DOUBLE_TRANSFER'), ['TWO_EVENTS_WITH_ONE_SEQUENCE']);
  // Arrival order 2, 1 gives the result of order 1, 2.
  const inOrder = [tr(1, 'T-FARM', 'T-FOOD', 1, 40), tr(2, 'T-FOOD', 'T-TRADE', 1, 40)];
  const reordered = checkClaimLedger({blocks: [block('A')], events: [inOrder[1], inOrder[0]]});
  assert.deepEqual(reordered.checks, checkClaimLedger({blocks: [block('A')], events: inOrder}).checks);
  assert.deepEqual(reordered.notes.map(x => x.code), ['EVENTS_REORDERED_BY_SEQUENCE']);
  // Units outside any known block and missing periods are UNKNOWN, not FAIL.
  assert.equal(status(checkClaimLedger({blocks: [block('A')], events: [tr(1, 'T-FARM', 'T-FOOD', 150, 160)]}), 'DOUBLE_TRANSFER'), 'UNKNOWN');
  const noPeriod = checkClaimLedger({blocks: [block('A'), block('B', {serial_start: 101, serial_end: 200, activity_id: 'ACT-A', monitoring: {start: '2026-04-01'}})]});
  assert.equal(status(noPeriod, 'DOUBLE_ISSUANCE'), 'UNKNOWN');
  assert.deepEqual(codes(noPeriod, 'DOUBLE_ISSUANCE'), ['PERIOD_MISSING']);
});

test('malformed input is refused before any verdict', () => {
  assert.throws(() => checkClaimLedger({blocks: [block('A', {serial_end: 0})]}), /CLAIM_LEDGER_SERIALS_INVALID/);
  assert.throws(() => checkClaimLedger({blocks: [block('A')], events: [{...tr(1, 'T-FARM', 'T-FARM', 1, 2)}]}), /CLAIM_LEDGER_PARTY_INVALID/);
  assert.throws(() => checkClaimLedger({blocks: [block('A')], events: [{...tr(1, 'T-FARM', 'T-FOOD', 1, 2), type: 'MINT'}]}), /CLAIM_LEDGER_EVENT_INVALID/);
});

// ---- properties over random synthetic histories (seeded, reproducible)
function prng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const PARTIES = ['T-FARM', 'T-FOOD', 'T-TRADE', 'T-COOP'];
function history(rand, len) {
  const out = [];
  for (let seq = 1; seq <= len; seq++) {
    const s = 1 + Math.floor(rand() * 100), e = Math.min(100, s + Math.floor(rand() * 30)), from = PARTIES[Math.floor(rand() * 4)];
    if (rand() < 0.2) out.push(ret(seq, from, s, e, {id: 'P' + seq}));
    else { let to = PARTIES[Math.floor(rand() * 4)]; if (to === from) to = PARTIES[(PARTIES.indexOf(from) + 1) % 4]; out.push(tr(seq, from, to, s, e, {id: 'P' + seq})); }
  }
  return out;
}

test('property: holdings always partition the block; arrival order never changes a verdict; repeating every event changes nothing', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const rand = prng(seed), events = history(rand, 1 + Math.floor(rand() * 12));
    const base = checkClaimLedger({blocks: [block('A')], events});
    const ranges = base.holdings.A;
    assert.equal(ranges[0].serial_start, 1, 'seed ' + seed);
    assert.equal(ranges.at(-1).serial_end, 100, 'seed ' + seed);
    for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i].serial_start, ranges[i - 1].serial_end + 1, 'seed ' + seed);
    const shuffled = events.slice().sort(() => rand() - 0.5);
    assert.deepEqual(checkClaimLedger({blocks: [block('A')], events: shuffled}).checks, base.checks, 'seed ' + seed);
    assert.deepEqual(checkClaimLedger({blocks: [block('A')], events: events.concat(events.map(e => ({...e})))}).checks, base.checks, 'seed ' + seed);
    // Removing one event in the middle makes transfers UNKNOWN (a gap), never PASS by omission.
    if (events.length >= 3) {
      const gap = checkClaimLedger({blocks: [block('A')], events: events.filter((e, k) => k !== 1)});
      assert.ok(['UNKNOWN', 'FAIL'].includes(status(gap, 'DOUBLE_TRANSFER')), 'seed ' + seed);
      assert.equal(status(gap, 'DOUBLE_ISSUANCE'), status(base, 'DOUBLE_ISSUANCE'));
    }
  }
});

test('property: a transfer FAIL never happens when every event is sent by the current holder of every unit', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const rand = prng(seed * 7919), events = [];
    let owner = 'T-FARM';
    for (let seq = 1; seq <= 8; seq++) {
      if (rand() < 0.15) { events.push(ret(seq, owner, 1 + seq * 10, 1 + seq * 10 + 5, {id: 'H' + seq})); break; }
      const to = PARTIES.filter(p => p !== owner)[Math.floor(rand() * 3)];
      events.push(tr(seq, owner, to, 1, 100, {id: 'H' + seq})); owner = to;
    }
    assert.equal(status(checkClaimLedger({blocks: [block('A')], events}), 'DOUBLE_TRANSFER'), 'PASS', 'seed ' + seed);
  }
});
