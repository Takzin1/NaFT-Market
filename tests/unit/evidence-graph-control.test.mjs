// P83: the dependency graph (reverse index, paths, validation) and the pure control engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DependencyGraph, NODE_TYPES, EDGE_TYPES} from '../../packages/evidence-graph/graph.mjs';
import {decideNodeDelta, validateNodeDeltaEvent, CONTROL_POLICY} from '../../packages/evidence-control-engine/control.mjs';
import {fixtures} from '../helpers.mjs';

function chain() {
  const g = new DependencyGraph();
  for (const [id, type] of [['e1', 'EVIDENCE'], ['e2', 'EVIDENCE'], ['c1', 'CLAIM'], ['p1', 'EVIDENCE_PACKAGE'], ['a1', 'ENVIRONMENTAL_ASSET'], ['o1', 'ORDER'], ['a2', 'ENVIRONMENTAL_ASSET'], ['c2', 'CLAIM'], ['p2', 'EVIDENCE_PACKAGE']]) g.addNode({id, type});
  g.addEdge('e1', 'c1', 'derives_from'); g.addEdge('e2', 'c1', 'derives_from'); g.addEdge('c1', 'p1', 'derives_from'); g.addEdge('p1', 'a1', 'verifies'); g.addEdge('a1', 'o1', 'references');
  g.addEdge('e2', 'c2', 'derives_from'); g.addEdge('c2', 'p2', 'derives_from'); g.addEdge('p2', 'a2', 'verifies');
  return g;
}

test('graph: reverse index finds dependents with one shortest path each; unrelated nodes are not reached', () => {
  const g = chain();
  const t = g.traceDependents(['e1']);
  assert.deepEqual(t.reached.slice().sort(), ['a1', 'c1', 'e1', 'o1', 'p1']);
  assert.deepEqual(t.pathTo('o1').map(x => x.node), ['e1', 'c1', 'p1', 'a1', 'o1']);
  assert.deepEqual(t.pathTo('o1').map(x => x.via), [null, 'derives_from', 'derives_from', 'verifies', 'references']);
  const shared = g.traceDependents(['e2']);
  assert.ok(shared.reached.includes('a1') && shared.reached.includes('a2'), 'shared evidence reaches both assets');
  assert.deepEqual(g.traceDependents(['nope']).unknown_seeds, ['nope'], 'an unknown seed is reported, not silently ignored');
  assert.equal(g.validate().ok, true);
  assert.equal(NODE_TYPES.length, 18); assert.equal(EDGE_TYPES.length, 8);
});

test('graph: validation reports cycles, dangling references, orphans, unknown types and competing successors', () => {
  const g = chain();
  g.addEdge('o1', 'e1', 'depends_on');                              // cycle
  g.addEdge('p1', 'ghost', 'verifies');                             // dangling dependent
  g.addNode({id: 'lonely', type: 'CLAIM'});                         // orphan
  g.addNode({id: 'weird', type: 'SPACESHIP'}); g.addEdge('weird', 'c1', 'teleports');
  g.addNode({id: 'p1b', type: 'EVIDENCE_PACKAGE'}); g.addNode({id: 'p1c', type: 'EVIDENCE_PACKAGE'});
  g.addEdge('p1', 'p1b', 'supersedes'); g.addEdge('p1', 'p1c', 'supersedes');
  const codes = new Set(g.validate().problems.map(p => p.code));
  for (const c of ['CYCLE', 'DANGLING_DEPENDENT', 'ORPHAN_NODE', 'UNKNOWN_NODE_TYPE', 'UNKNOWN_EDGE_TYPE', 'MULTIPLE_SUCCESSORS']) assert.ok(codes.has(c), c);
});

test('graph: digest is order-independent and changes with any node or edge; removal keeps the index consistent', () => {
  const a = chain(), b = new DependencyGraph();
  const nodes = [...a.nodes.values()].reverse();
  for (const n of nodes) b.addNode({id: n.id, type: n.type});
  const edges = []; for (const [f, outs] of a.out) for (const [t, ty] of outs) edges.push([f, t, ty]);
  for (const [f, t, ty] of edges.reverse()) b.addEdge(f, t, ty);
  assert.equal(a.digest(), b.digest());
  b.updateNode('c1', {status: 'STALE'});
  assert.notEqual(a.digest(), b.digest());
  a.removeNode('p1');
  assert.deepEqual(a.dependents('c1'), []); assert.deepEqual(a.dependencies('a1'), []);
  assert.equal(a.traceDependents(['e1']).reached.includes('a1'), false);
});

const S = id => structuredClone(fixtures.nodeDelta.scenarios.find(s => s.scenario_id === id).event);
const sourceAssets = () => ['0001', '0002', '0003', '0004'].map((n, i) => ({asset_id: 'AST-00000' + (i + 1), claim_id: 'NFTM-CLM-' + n,
  package_hash: fixtures.nodeDelta.packages[i].envelope.package_hash}));
const decide = (body, kind = 'IN_ORDER') => decideNodeDelta(Object.assign({sequence: 1}, body), {sequenceKind: kind, lookups: {sourceAssets}});

test('control engine: decisions per scenario follow the node-level classification; untouched claims continue', () => {
  const pick = d => Object.fromEntries(d.assets.map(a => [a.asset_id, a.decision]));
  assert.deepEqual(pick(decide(S('S01-withdraw'))), {'AST-000001': 'STOP', 'AST-000002': 'CONTINUE', 'AST-000003': 'CONTINUE', 'AST-000004': 'CONTINUE'});
  assert.deepEqual(pick(decide(S('S03-content'))), {'AST-000001': 'CONTINUE', 'AST-000002': 'CONTINUE', 'AST-000003': 'FOLLOW_UP', 'AST-000004': 'CONTINUE'});
  assert.deepEqual(pick(decide(S('S04-tamper'))), {'AST-000001': 'CONTINUE', 'AST-000002': 'CONTINUE', 'AST-000003': 'STOP', 'AST-000004': 'CONTINUE'});
  assert.deepEqual(pick(decide(S('S09-factor'))), {'AST-000001': 'STOP', 'AST-000002': 'STOP', 'AST-000003': 'STOP', 'AST-000004': 'STOP'});
  const d = decide(S('S01-withdraw'));
  assert.equal(d.global_halt, false);
  assert.equal(d.policy_version, CONTROL_POLICY.version);
  assert.deepEqual(d.assets[0].reasons, ['EVIDENCE_REVOKED']);
  assert.deepEqual(d.assets[1].reasons, ['NOT_REACHABLE_FROM_CHANGED_NODES']);
  assert.match(d.decision_hash, /^[0-9a-f]{64}$/);
  assert.equal(decide(S('S01-withdraw')).decision_hash, d.decision_hash, 'deterministic');
});

test('control engine: a provenance row is escalated when the status moved or the evaluation needed a human', () => {
  const b = S('S02-metadata');
  b.analysis.claims[0].status_after = 'HUMAN_REVIEW_REQUIRED';
  assert.deepEqual(decide(b).assets[1].reasons, ['STATUS_CHANGED_ON_PROVENANCE_ROW']);
  const h = S('S02-metadata');
  h.analysis.claims[0].status_before = h.analysis.claims[0].status_after = 'RESOLVED_BY_HUMAN';
  assert.deepEqual(decide(h).assets[1].reasons, ['HUMAN_DECISION_BINDING_STALE']);
});

test('control engine: schema refuses malformed events and duplicate claim rows', () => {
  const b = S('S01-withdraw'); b.sequence = 1;
  assert.equal(validateNodeDeltaEvent(b), b);
  const dup = S('S01-withdraw'); dup.sequence = 1; dup.analysis.claims.push(structuredClone(dup.analysis.claims[0]));
  assert.throws(() => validateNodeDeltaEvent(dup), e => e.code === 'NODE_DELTA_DUPLICATE_CLAIM_ROW');
  const bad = S('S01-withdraw'); bad.sequence = 1; bad.analysis.method = 'guess';
  assert.throws(() => validateNodeDeltaEvent(bad), e => /ENUM/.test(e.code));
  const extra = S('S01-withdraw'); extra.sequence = 1; extra.admin_override = true;
  assert.throws(() => validateNodeDeltaEvent(extra), e => /UNKNOWN_FIELD/.test(e.code));
});
