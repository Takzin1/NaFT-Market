// P83-C: incremental impact engine — cutoff, provenance, cache keys, declared inputs, unknown changes, fail-safe repair.
import test from 'node:test';
import assert from 'node:assert/strict';
import {IncrementalEngine} from '../../packages/evidence-graph/incremental.mjs';
import * as W from '../../scripts/research/lib/synthetic-world.mjs';
import {prng} from '../../scripts/research/lib/naft-core.mjs';

/** Two Claims on rule R; claim c1 reads leaf a through floor10, claim c2 reads leaf b directly. */
function small({human = false} = {}) {
  return {
    leaves: [{id: 'a', value: 123, content: 'ca', uri: 'u:a', revoked: false}, {id: 'b', value: 80, content: 'cb', uri: 'u:b', revoked: false}],
    rules: [{id: 'R', version: 1, params: {factor: 100, threshold: 40, cap: 1000, unused: 0}}],
    derived: [{id: 'f', op: 'floor10', k: 0, inputs: ['a']}],
    claims: [{id: 'c1', rule: 'R', inputs: ['f'], declared: ['a', 'R'], human}, {id: 'c2', rule: 'R', inputs: ['b'], declared: ['b', 'R'], human: false}]
  };
}
const rowsById = (e, r) => Object.fromEntries([...r.rows].map(([u, v]) => [e.claimId(u), v.classification]));

test('engine: a value change absorbed by floor10 stops at the derived node (cutoff); the Claim is provenance-only', () => {
  const e = new IncrementalEngine(small());
  assert.deepEqual(e.claimState('c1'), {status: 'PASS', quantity: 120});
  const r = e.apply([{type: 'evidence_value', id: 'a', value: 127, content: 'ca2'}]);
  assert.deepEqual(rowsById(e, r), {c1: 'PROVENANCE'});
  assert.equal(r.stats.cutoff, 1, 'floor10(127) == floor10(123)');
  assert.equal(r.stats.reached, 3, 'a -> f -> c1 only; c2 is not reached');
  const r2 = e.apply([{type: 'evidence_value', id: 'a', value: 131, content: 'ca3'}]);
  assert.deepEqual(rowsById(e, r2), {c1: 'SEMANTIC'});
  assert.deepEqual(e.claimState('c1'), {status: 'PASS', quantity: 130});
});

test('engine: revocation is semantic (missing evidence); metadata is provenance; a no-op seeds nothing', () => {
  const e = new IncrementalEngine(small());
  assert.deepEqual(rowsById(e, e.apply([{type: 'evidence_meta', id: 'b', uri: 'u:b'}])), {}, 'same URI: no-op');
  assert.deepEqual(rowsById(e, e.apply([{type: 'evidence_meta', id: 'b', uri: 'u:b2'}])), {c2: 'PROVENANCE'});
  const r = e.apply([{type: 'evidence_revoke', id: 'b'}]);
  assert.deepEqual(rowsById(e, r), {c2: 'SEMANTIC'});
  assert.equal([...r.rows.values()][0].reason, 'EVIDENCE_REVOKED');
  assert.deepEqual(e.claimState('c2'), {status: 'MISSING_EVIDENCE', quantity: 0});
});

test('engine: rule changes are version-aware: an unused parameter moves provenance only, a used one is recomputed', () => {
  const e = new IncrementalEngine(small());
  const u = e.apply([{type: 'rule_param', id: 'R', param: 'unused', value: 9}]);
  assert.deepEqual(rowsById(e, u), {c1: 'PROVENANCE', c2: 'PROVENANCE'});
  assert.equal(u.stats.recomputed, 0);
  const f = e.apply([{type: 'rule_param', id: 'R', param: 'factor', value: 50}]);
  assert.deepEqual(rowsById(e, f), {c1: 'SEMANTIC', c2: 'SEMANTIC'});
  assert.deepEqual(e.claimState('c2'), {status: 'PASS', quantity: 40});
});

test('cache: keys cover the rule version and the whole dependency state; no stale value after a parameter revert', () => {
  const e = new IncrementalEngine(small(), {cache: true});
  e.apply([{type: 'rule_param', id: 'R', param: 'factor', value: 50}]);
  e.cacheStats = {hits: 0, misses: 0, evictions: 0};
  const back = e.apply([{type: 'rule_param', id: 'R', param: 'factor', value: 100}]);
  assert.equal(e.cacheStats.hits, 0, 'the reverted parameter has a new rule version: no entry may be reused');
  assert.deepEqual(rowsById(e, back), {c1: 'SEMANTIC', c2: 'SEMANTIC'});
  assert.deepEqual(e.claimState('c2'), {status: 'PASS', quantity: 80});
  // Evidence revert: same content as before -> the content-addressed entries are reused and the value is right.
  const e2 = new IncrementalEngine(small(), {cache: true});
  e2.apply([{type: 'evidence_value', id: 'b', value: 10, content: 'cb2'}]);
  e2.cacheStats = {hits: 0, misses: 0, evictions: 0};
  const rv = e2.apply([{type: 'evidence_value', id: 'b', value: 80, content: 'cb'}]);
  assert.ok(e2.cacheStats.hits >= 1);
  assert.deepEqual(rowsById(e2, rv), {c2: 'SEMANTIC'});
  assert.deepEqual(e2.claimState('c2'), {status: 'PASS', quantity: 80});
});

test('declared inputs: a missing reverse edge cannot narrow the impact when the check is on', () => {
  const spec = small();
  for (const verify of [true, false]) {
    const e = new IncrementalEngine(spec, {verifyDeclared: verify});
    e.dropReverseEdges(1, () => 0);                     // every reverse edge gone
    const r = e.apply([{type: 'evidence_value', id: 'b', value: 10, content: 'cb2'}]);
    if (verify) {
      assert.deepEqual(rowsById(e, r), {c2: 'UNKNOWN'});
      assert.equal([...r.rows.values()][0].reason, 'GRAPH_INCOMPLETE');
      assert.equal(r.stats.incomplete, 1);
      assert.deepEqual(e.claimState('c2'), {status: 'FAIL', quantity: 0}, 'state repaired by a full evaluation');
    } else assert.deepEqual(rowsById(e, r), {}, 'without the check the change is missed: the failure mode the check exists for');
  }
});

test('unknown changes go to the safe side: declared Claims for a known target, every Claim for an unknown one', () => {
  const e = new IncrementalEngine(small());
  const t = e.apply([{type: 'x_vendor_patch', id: 'a', value: 1, content: 'z'}]);
  assert.deepEqual(rowsById(e, t), {c1: 'UNKNOWN'});
  assert.equal([...t.rows.values()][0].reason, 'UNKNOWN_CHANGE');
  const n = e.apply([{type: 'evidence_value', id: 'ghost', value: 1, content: 'z'}]);
  assert.deepEqual(rowsById(e, n), {c1: 'UNKNOWN', c2: 'UNKNOWN'});
  const wrongKind = e.apply([{type: 'rule_param', id: 'a', param: 'factor', value: 1}]);
  assert.deepEqual(rowsById(e, wrongKind), {c1: 'UNKNOWN'}, 'a rule change aimed at a leaf is not guessed at');
});

test('engine: build refuses cycles, unknown operations, duplicate and unknown nodes', () => {
  const s = small();
  assert.throws(() => new IncrementalEngine(Object.assign({}, s, {derived: [{id: 'f', op: 'floor10', k: 0, inputs: ['g']}, {id: 'g', op: 'sum', k: 0, inputs: ['f']}]})), /DEPENDENCY_CYCLE/);
  assert.throws(() => new IncrementalEngine(Object.assign({}, s, {derived: [{id: 'f', op: 'sqrt', k: 0, inputs: ['a']}]})), /UNKNOWN_OP/);
  assert.throws(() => new IncrementalEngine(Object.assign({}, s, {derived: [{id: 'a', op: 'sum', k: 0, inputs: ['b']}]})), /DUPLICATE_NODE/);
  assert.throws(() => new IncrementalEngine(Object.assign({}, s, {derived: [{id: 'f', op: 'sum', k: 0, inputs: ['nope']}]})), /UNKNOWN_NODE/);
});

test('snapshot/restore: every method starts from the same base; B and D agree with the independent ground truth on random batches', () => {
  for (const structure of W.STRUCTURES) {
    const world = W.generateWorld({structure, n: 60, seed: 3});
    const e = new IncrementalEngine(world.spec), base = e.snapshot(), truth0 = W.evaluateWorld(world.spec);
    for (let seed = 1; seed <= 12; seed++) {
      const ratio = [0.02, 0.1, 0.5, 1][seed % 4];
      const changes = W.changeBatch(world, {ratio, seed});
      const labels = W.labelWorld(truth0, W.evaluateWorld(W.applyToWorld(world.spec, changes)));
      e.restore(base); const d = e.apply(changes);
      e.restore(base); const b = e.applyFull(changes);
      e.restore(base); const c = e.applyClaimLevel(changes);
      for (const id of world.spec.claims.map(x => x.id)) {
        const u = e.index.get(id), want = labels.get(id);
        assert.equal(d.rows.has(u) ? d.rows.get(u).classification : 'NONE', want, `${structure} seed ${seed} D ${id}`);
        assert.equal(b.rows.has(u) ? b.rows.get(u).classification : 'NONE', want, `${structure} seed ${seed} B ${id}`);
        if (want !== 'NONE') assert.ok(c.rows.has(u), `${structure} seed ${seed} C must cover ${id}`);
      }
      e.restore(base);
      assert.deepEqual(e.claimSnapshot(), new IncrementalEngine(world.spec).claimSnapshot(), 'restore returns the exact base state');
    }
  }
});

test('worst case: a semantic change at a high-degree node reaches every Claim; a small one is cut off at the hub', () => {
  const world = W.generateWorld({structure: 'high_degree', n: 500, seed: 2});
  const e = new IncrementalEngine(world.spec), base = e.snapshot();
  const big = e.apply(W.globalChange(world, 'HUB_LARGE'));
  assert.equal([...big.rows.values()].filter(r => r.classification === 'SEMANTIC').length, 500);
  assert.equal(big.stats.reached, 2 + 500, 'hub, hub floor, every Claim');
  e.restore(base);
  const small1 = e.apply(W.globalChange(world, 'HUB_SMALL'));
  assert.equal(small1.stats.recomputed, 2);
  assert.equal(small1.stats.cutoff, 1);
  assert.ok([...small1.rows.values()].every(r => r.classification === 'PROVENANCE'));
  // Fault injection keeps the guarantee on a realistic structure.
  const f = new IncrementalEngine(world.spec);
  f.dropReverseEdges(0.2, prng(9));
  const batch = W.changeBatch(world, {ratio: 0.2, seed: 4});
  const labels = W.labelWorld(W.evaluateWorld(world.spec), W.evaluateWorld(W.applyToWorld(world.spec, batch)));
  const r = f.apply(batch);
  for (const [id, lab] of labels) if (lab === 'SEMANTIC') assert.ok(f.index.has(id) && f.claims.includes(f.index.get(id)) && r.rows.has(f.index.get(id)) && r.rows.get(f.index.get(id)).classification !== 'PROVENANCE', 'semantic ' + id + ' must not continue');
});
