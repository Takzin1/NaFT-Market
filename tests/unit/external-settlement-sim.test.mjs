// P83/P84: simulated asynchronous external settlement. The tracker follows the outside world and
// never rolls a posted outcome back; the simulator produces late, repeated, reordered and
// contradicting notices. Nothing here sends, signs or connects.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createExternalSettlementTracker, simulateExternalChain, runExternalScenario, PROFILES, NOTICE_KINDS, prng} from '../../adapters/stablecoin/external-settlement-sim.mjs';

const codeOf = fn => { try { fn(); return null; } catch (e) { return e.code || e.message; } };
const INS = {instruction_id: 'XST-000001', amount_minor: 1000n, unit: 'SIM-JPYC', beneficiary_ref: 'BEN-000001'};
let nid = 0;
const n = (kind, block, extra) => Object.assign({notice_id: 'T' + (++nid), kind, instruction_id: 'XST-000001'}, block ? {block} : {}, extra || {});

test('explicit finality: funds stay in clearing until FINALIZED, the outcome is posted once, and nothing rolls it back', () => {
  const t = createExternalSettlementTracker();
  assert.equal(t.instruct(INS).effect, 'HOLD_IN_CLEARING');
  assert.equal(t.apply(n('INCLUDED', 'B1', {depth: 1, execution: 'SUCCESS'})).effect, 'NONE');
  assert.equal(t.apply(n('CONFIRMED', 'B1', {depth: 5, execution: 'SUCCESS'})).internal, 'HELD_IN_CLEARING');
  const fin = n('FINALIZED', 'B1');
  assert.equal(t.apply(fin).effect, 'POST_FINAL_SETTLEMENT');
  assert.equal(t.apply(fin).effect, 'DUPLICATE_IGNORED');                         // redelivery, same notice id
  assert.equal(t.apply(n('FINALIZED', 'B1')).effect, 'STALE_IGNORED');           // same fact from a second notifier
  assert.equal(t.apply(n('CONFIRMED', 'B0', {depth: 1})).effect, 'STALE_IGNORED');   // late notice about an abandoned block
  for (const contra of [n('REORGED_OUT', 'B1'), n('REVERTED_FINAL', 'B1'), n('FINALIZED', 'B9'), n('CONFIRMED', 'B1', {depth: 9, execution: 'REVERTED'})]) {
    const r = t.apply(contra);
    assert.equal(r.effect, 'REVIEW_REQUIRED');
    assert.equal(r.status, 'FINAL'); assert.equal(r.internal, 'POSTED_FINAL');       // recorded for a person, not applied
  }
  assert.equal(t.reviews().length, 4);
  assert.ok(t.reviews().every(v => v.status_kept === 'FINAL' && v.internal_kept === 'POSTED_FINAL'));
  assert.equal(t.counts().POST_FINAL_SETTLEMENT, 1);
  assert.deepEqual(t.invariantProblems(), []);
  // There is no operation that undoes a posted outcome.
  assert.deepEqual(Object.keys(t).filter(k => /roll|undo|revert|reverse|cancel|delete/i.test(k)), []);
  assert.ok(Object.isFrozen(t));
});

test('reorganisations before finality never post anything, in either delivery order', () => {
  for (const order of ['in-order', 'reorg-first']) {
    const t = createExternalSettlementTracker();
    t.instruct(INS);
    const inc1 = n('INCLUDED', 'B1', {depth: 1, execution: 'SUCCESS'}), reorg1 = n('REORGED_OUT', 'B1');
    for (const x of order === 'in-order' ? [inc1, reorg1] : [reorg1, inc1]) t.apply(x);
    assert.equal(t.record(INS.instruction_id).status, 'INSTRUCTED');
    assert.equal(t.record(INS.instruction_id).internal, 'HELD_IN_CLEARING');
    assert.equal(t.apply(n('CONFIRMED', 'B1', {depth: 4})).effect, 'STALE_IGNORED');      // the dead block stays dead
    assert.equal(t.apply(n('FINALIZED', 'B1')).effect, 'REVIEW_REQUIRED');               // finality claimed for a reorganised block
    assert.equal(t.record(INS.instruction_id).internal, 'HELD_IN_CLEARING');
    t.apply(n('INCLUDED', 'B2', {depth: 1, execution: 'SUCCESS'}));
    assert.equal(t.apply(n('FINALIZED', 'B2')).effect, 'POST_FINAL_SETTLEMENT');
    assert.equal(t.record(INS.instruction_id).block, 'B2');
    assert.deepEqual(t.invariantProblems(), []);
  }
});

test('a final reversal releases the clearing account; a later success notice is a contradiction for review', () => {
  const t = createExternalSettlementTracker();
  t.instruct(INS);
  t.apply(n('INCLUDED', 'B1', {depth: 1, execution: 'REVERTED'}));
  assert.equal(t.apply(n('REVERTED_FINAL', 'B1')).effect, 'RELEASE_CLEARING');
  const r = t.apply(n('FINALIZED', 'B2'));
  assert.equal(r.effect, 'REVIEW_REQUIRED'); assert.equal(r.status, 'REVERTED'); assert.equal(r.internal, 'RELEASED');
  assert.match(t.reviews()[0].reason, /^CONTRADICTS_REVERSAL:FINALIZED$/);
  // DROPPED is not final: funds stay in clearing.
  const u = createExternalSettlementTracker();
  u.instruct(INS);
  assert.equal(u.apply(n('DROPPED')).internal, 'HELD_IN_CLEARING');
  assert.equal(u.record(INS.instruction_id).dropped, true);
});

test('payment final outside while the asset is suspended: the payment is posted, the delivery is held, a person decides', () => {
  const t = createExternalSettlementTracker();
  t.instruct(INS);
  const r = t.apply(n('FINALIZED', 'B1'), {deliverable: () => false});
  assert.equal(r.effect, 'POST_FINAL_PAYMENT_HOLD_DELIVERY');
  assert.equal(r.internal, 'POSTED_PAYMENT_DELIVERY_HELD');
  assert.equal(t.reviews()[0].reason, 'DELIVERY_HELD_AFTER_EXTERNAL_FINALITY');
  assert.equal(t.apply(n('REORGED_OUT', 'B1')).internal, 'POSTED_PAYMENT_DELIVERY_HELD');
  assert.deepEqual(t.invariantProblems(), []);
});

test('depth finality posts earlier and can be contradicted by a deeper reorganisation, which is reported', () => {
  const t = createExternalSettlementTracker({finality: {kind: 'DEPTH', depth: 3}});
  t.instruct(INS);
  t.apply(n('INCLUDED', 'B1', {depth: 1, execution: 'SUCCESS'}));
  assert.equal(t.apply(n('CONFIRMED', 'B1', {depth: 2, execution: 'SUCCESS'})).effect, 'NONE');
  assert.equal(t.apply(n('CONFIRMED', 'B1', {depth: 3, execution: 'SUCCESS'})).effect, 'POST_FINAL_SETTLEMENT');
  const r = t.apply(n('REORGED_OUT', 'B1'));
  assert.equal(r.effect, 'REVIEW_REQUIRED'); assert.equal(r.internal, 'POSTED_FINAL');
  const u = createExternalSettlementTracker({finality: {kind: 'DEPTH', depth: 2}});
  u.instruct(INS);
  u.apply(n('INCLUDED', 'B1', {depth: 1, execution: 'REVERTED'}));
  assert.equal(u.apply(n('CONFIRMED', 'B1', {depth: 2, execution: 'REVERTED'})).effect, 'RELEASE_CLEARING');
});

test('malformed input fails closed; real submission is refused', () => {
  const t = createExternalSettlementTracker();
  t.instruct(INS);
  assert.equal(codeOf(() => t.instruct(INS)), 'EXTERNAL_INSTRUCTION_DUPLICATE');
  assert.equal(codeOf(() => t.instruct(Object.assign({}, INS, {instruction_id: 'XST-000002', amount_minor: 10}))), 'EXTERNAL_INSTRUCTION_INVALID');
  assert.equal(codeOf(() => t.instruct(Object.assign({}, INS, {instruction_id: 'XST-000003', amount_minor: 0n}))), 'EXTERNAL_INSTRUCTION_INVALID');
  assert.equal(codeOf(() => t.apply({notice_id: 'x', kind: 'SETTLED', instruction_id: 'XST-000001', block: 'B1'})), 'EXTERNAL_NOTICE_INVALID');
  assert.equal(codeOf(() => t.apply({notice_id: 'x', kind: 'FINALIZED', instruction_id: 'XST-000001'})), 'EXTERNAL_NOTICE_INVALID');
  assert.equal(t.apply({notice_id: 'o1', kind: 'FINALIZED', instruction_id: 'XST-999999', block: 'B1'}).effect, 'ORPHAN_NOTICE');
  assert.equal(t.apply(n('FINALIZED', 'B1', {amount_minor: 999n})).effect, 'MISMATCH_REJECTED');
  assert.equal(t.apply(n('FINALIZED', 'B1', {unit: 'SIM-USDC'})).effect, 'MISMATCH_REJECTED');
  assert.equal(t.record(INS.instruction_id).internal, 'HELD_IN_CLEARING');
  assert.equal(codeOf(() => t.submit()), 'REAL_TRANSFER_FORBIDDEN');
  assert.equal(codeOf(() => createExternalSettlementTracker({finality: {kind: 'DEPTH', depth: 0}})), 'EXTERNAL_FINALITY_POLICY_INVALID');
  assert.equal(codeOf(() => createExternalSettlementTracker({finality: {kind: 'TIME'}})), 'EXTERNAL_FINALITY_POLICY_INVALID');
  assert.deepEqual([...NOTICE_KINDS].sort(), ['CONFIRMED', 'DROPPED', 'FINALIZED', 'INCLUDED', 'REORGED_OUT', 'REVERTED_FINAL']);
});

test('the simulator is deterministic per seed and produces the faults it is configured for', () => {
  const a = simulateExternalChain({seed: 11, count: 300, profile: PROFILES.adversarial});
  const b = simulateExternalChain({seed: 11, count: 300, profile: PROFILES.adversarial});
  assert.deepEqual(a, b);
  assert.notDeepEqual(simulateExternalChain({seed: 12, count: 300, profile: PROFILES.adversarial}).notices, a.notices);
  const kinds = new Set(a.notices.map(x => x.kind));
  for (const k of NOTICE_KINDS) assert.ok(kinds.has(k), 'missing ' + k);
  const ids = a.notices.map(x => x.notice_id);
  assert.ok(new Set(ids).size < ids.length, 'redelivered notices keep their id');
  const calm = simulateExternalChain({seed: 11, count: 50, profile: PROFILES.calm});
  assert.ok(!calm.notices.some(x => x.kind === 'REORGED_OUT' || x.kind === 'REVERTED_FINAL' || x.kind === 'DROPPED'));
  assert.equal(codeOf(() => simulateExternalChain({seed: 1.5, count: 1})), 'EXTERNAL_SIMULATION_INVALID');
  const r = prng(1), s = prng(1);
  assert.deepEqual([r.next(), r.next(), r.next()], [s.next(), s.next(), s.next()]);
});

test('explicit finality never posts an outcome that differs from what happened outside, under every profile and seed', () => {
  for (const [name, profile] of Object.entries(PROFILES)) {
    for (let seed = 1; seed <= 8; seed++) {
      const res = runExternalScenario({seed, count: 200, profile, finality: {kind: 'EXPLICIT'}, suspendedEvery: 7});
      assert.equal(res.posted_outcome_differs_from_truth, 0, name + ' seed ' + seed);
      assert.equal(res.posted_on_reorganised_block, 0, name + ' seed ' + seed);
      assert.deepEqual(res.invariant_problems, [], name + ' seed ' + seed);
      const again = runExternalScenario({seed, count: 200, profile, finality: {kind: 'EXPLICIT'}, suspendedEvery: 7});
      assert.equal(again.digest, res.digest);
    }
  }
});

test('depth finality can post a wrong outcome under deep reorganisations, and every such posting is reported', () => {
  let wrong = 0;
  for (let seed = 1; seed <= 8; seed++) {
    const sim = simulateExternalChain({seed, count: 200, profile: PROFILES.adversarial});
    const t = createExternalSettlementTracker({finality: {kind: 'DEPTH', depth: 3}});
    for (const ins of sim.instructions) t.instruct(ins);
    for (const x of sim.notices) t.apply(x);
    assert.deepEqual(t.invariantProblems(), []);
    const reviewed = new Set(t.reviews().map(v => v.instruction_id));
    for (const rec of t.records()) {
      if (rec.internal === 'HELD_IN_CLEARING') continue;
      const truth = sim.truth[rec.instruction_id], posted = rec.internal === 'RELEASED' ? 'REVERTED' : 'FINAL';
      if (posted !== truth.outcome || rec.block !== truth.block) { wrong++; assert.ok(reviewed.has(rec.instruction_id), 'silent wrong posting ' + rec.instruction_id); }
    }
  }
  assert.ok(wrong > 0, 'the adversarial profile is expected to expose the depth policy');
});

test('explicit finality converges to the outside outcome whatever the delivery order (no faulty notifier)', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const sim = simulateExternalChain({seed, count: 60, profile: PROFILES.noisy});
    const r = prng(seed * 7919);
    for (const order of ['generated', 'reversed', 'shuffled']) {
      const notices = order === 'generated' ? sim.notices : order === 'reversed' ? sim.notices.slice().reverse()
        : sim.notices.map(x => [r.next(), x]).sort((p, q) => p[0] - q[0]).map(p => p[1]);
      const t = createExternalSettlementTracker();
      for (const ins of sim.instructions) t.instruct(ins);
      for (const x of notices) t.apply(x);
      for (const rec of t.records()) {
        const truth = sim.truth[rec.instruction_id];
        assert.equal(rec.status, truth.outcome, order + ' ' + rec.instruction_id);
        assert.equal(rec.block, truth.block, order + ' ' + rec.instruction_id);
      }
      assert.equal(t.reviews().length, 0, order);
    }
  }
});

test('the module has no network, signing or key code, and the testnet allowlist is still empty', () => {
  const code = readFileSync(new URL('../../adapters/stablecoin/external-settlement-sim.mjs', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');     // code only, comments removed
  for (const banned of [/node:(https?|net|dgram|tls|child_process|fs)\b/, /\bfetch\(/, /\bWebSocket\b/, /\bprivateKey\b/, /\bsign\(/, /\bMath\.random\b/, /\bDate\.now\b/, /\bnew Date\(/]) {
    assert.ok(!banned.test(code), String(banned));
  }
  const list = JSON.parse(readFileSync(new URL('../../adapters/stablecoin/testnet-allowlist.json', import.meta.url), 'utf8'));
  assert.deepEqual(list.tokens, []);
});
