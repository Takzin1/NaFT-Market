// Re-verification methods of PROJECT VERITAS Gate E (packages/evidence-graph/adaptive-reverification.mjs):
// the activity-level computation equals the DAG, C and D decide exactly as the full recompute A on every
// batch, B never misses a hold, and D's two paths give the same decisions.
import test from 'node:test';
import assert from 'node:assert/strict';
import {loadMethodologyRegistry} from '../../packages/quantification-engine/packs.mjs';
import {syntheticProgram, prng} from '../../packages/evidence-graph/synthetic-program.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {ItemStore, itemState, classify, FullRecompute, StaticDependency, SemanticDag, AdaptiveReverifier, compareDecisions, stateDiffers, DEFAULT_COST_MODEL}
  from '../../packages/evidence-graph/adaptive-reverification.mjs';

const registry = loadMethodologyRegistry();
const RICE1 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, RICE2 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '2'};
const copy = x => JSON.parse(JSON.stringify(x));

/** The benchmark's five change kinds, on a model of the program that advances with every batch. */
function generator(program, seed) {
  const model = new ItemStore(program, {index: false}), ids = [...model.records.keys()], r = prng(seed);
  let rev = 0;
  const pickDoc = aid => { const ok = []; model.records.get(aid).evidence.forEach((e, j) => { const d = model.docs.get(e.evidence_id); if (d && !d.revoked) ok.push(j); }); return ok.length ? ok[Math.floor(r() * ok.length)] : -1; };
  const change = (kind, aid) => {
    const rec = model.records.get(aid), j = pickDoc(aid);
    if (kind !== 'S' && j < 0) kind = 'S';
    if (kind === 'S') { const a = structuredClone(rec), n = Object.keys(a.inputs).find(k => /^[0-9.]+$/.test(a.inputs[k])); a.inputs[n] = (Number(a.inputs[n]) * (r() < 0.5 ? 0.9 : 1.1)).toFixed(3); return [{kind: 'ACTIVITY_UPDATE', activity: a}]; }
    const e = rec.evidence[j], cur = model.docs.get(e.evidence_id).doc;
    if (kind === 'N') return [{kind: 'EVIDENCE_UPDATE', evidence_id: e.evidence_id, document: structuredClone(cur)}];
    if (kind === 'R') return [{kind: 'EVIDENCE_REVOKE', evidence_id: e.evidence_id, reason: 'synthetic revocation'}];
    const doc = structuredClone(cur); doc.content = {...doc.content, revision: ++rev};
    if (kind === 'M') return [{kind: 'EVIDENCE_UPDATE', evidence_id: e.evidence_id, document: doc}];
    const a = structuredClone(rec); a.evidence = a.evidence.map((x, i) => i === j ? {...x, sha256: hashObject(doc)} : x);
    return [{kind: 'EVIDENCE_UPDATE', evidence_id: e.evidence_id, document: doc}, {kind: 'ACTIVITY_UPDATE', activity: a}];
  };
  return {
    model, ids, r,
    batch(k, kinds = 'PSMRN') { const s = new Set(); while (s.size < k) s.add(ids[Math.floor(r() * ids.length)]); return [...s].flatMap(aid => change(kinds[Math.floor(r() * kinds.length)], aid)); },
    advance(changes) { model.apply(copy(changes)); }};
}

test('the activity-level state of every item equals the DAG, after revocations, mismatches and corrections', () => {
  const program = syntheticProgram({registry, activities: 300, seed: 11});
  const a = new FullRecompute(program), c = new SemanticDag(program), g = generator(program, 5);
  const ids = [...a.results.keys()];
  assert.equal(stateDiffers(a, c, ids), 0);
  for (let i = 0; i < 10; i++) { const ch = g.batch(20); a.process(copy(ch)); c.process(copy(ch)); g.advance(ch); }
  assert.equal(stateDiffers(a, c, ids), 0);
  const s = ids.map(aid => a.results.get(aid));
  assert.ok(s.some(x => x.integrity === 'MISMATCH') && s.some(x => x.integrity === 'INTACT'), 'both integrity states occur');
  assert.deepEqual(itemState(registry, g.model.records.get(ids[0]), g.model.docs), a.results.get(ids[0]));
});

test('the rules: a quantity, status, range or integrity change holds; a result hash change alone follows up', () => {
  const base = {status: 'COMPUTED', quantity: '10/1', range: '{"low":"9"}', result_hash: 'a'.repeat(64), integrity: 'INTACT'};
  assert.equal(classify(base, {...base}), null);
  assert.equal(classify(base, {...base, result_hash: 'b'.repeat(64)}), 'FOLLOW_UP');
  for (const k of ['status', 'quantity', 'range']) assert.equal(classify(base, {...base, [k]: 'other', result_hash: 'b'.repeat(64)}), 'HOLD', k);
  assert.equal(classify(base, {...base, integrity: 'MISMATCH'}), 'HOLD');
  assert.equal(classify(undefined, base), 'HOLD');
});

test('over 60 random batches and a migration: C and D decide as A, B never misses, every state equals A', () => {
  const program = syntheticProgram({registry, activities: 400, seed: 3});
  const a = new FullRecompute(program), b = new StaticDependency(program), c = new SemanticDag(program), d = new AdaptiveReverifier(program);
  const g = generator(program, 9), ids = [...a.results.keys()], totals = {holds: 0, follow: 0, bFalse: 0};
  for (let i = 0; i < 60; i++) {
    const changes = g.batch(1 + Math.floor(g.r() * 40));
    const ra = a.process(copy(changes)), rb = b.process(copy(changes)), rc = c.process(copy(changes)), rd = d.process(copy(changes));
    g.advance(changes);
    assert.deepEqual(compareDecisions(ra.decisions, rc.decisions), {false_holds: 0, misses: 0, follow_up_differ: 0}, 'C, batch ' + i);
    assert.deepEqual(compareDecisions(ra.decisions, rd.decisions), {false_holds: 0, misses: 0, follow_up_differ: 0}, 'D, batch ' + i);
    const cb = compareDecisions(ra.decisions, rb.decisions);
    assert.equal(cb.misses, 0, 'B, batch ' + i);
    totals.bFalse += cb.false_holds;
    for (const v of ra.decisions.values()) v === 'HOLD' ? totals.holds++ : totals.follow++;
    assert.ok(rd.targets.items_recomputed <= rb.targets.items_recomputed, 'D recomputes no more than the static scope');
  }
  for (const m of [b, c, d]) assert.equal(stateDiffers(a, m, ids), 0, m.method);
  assert.ok(totals.holds > 0 && totals.follow > 0 && totals.bFalse > 0, JSON.stringify(totals));
  const mig = {kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: RICE2, supplements: Object.fromEntries(Object.entries(program.drainage).filter(([aid]) => g.model.records.get(aid).methodology.methodology_version === '1'))};
  const ma = a.process([copy(mig)]), mc = c.process([copy(mig)]), md = d.process([copy(mig)]);
  assert.ok(ma.decisions.size > 100);
  assert.deepEqual(compareDecisions(ma.decisions, mc.decisions), {false_holds: 0, misses: 0, follow_up_differ: 0});
  assert.deepEqual(compareDecisions(ma.decisions, md.decisions), {false_holds: 0, misses: 0, follow_up_differ: 0});
  assert.equal(stateDiffers(a, c, ids) + stateDiffers(a, d, ids), 0);
});

test('D: the cost model picks the path, and the full path and the scoped path give the same decisions in any order', () => {
  const program = syntheticProgram({registry, activities: 200, seed: 4});
  const d = new AdaptiveReverifier(program, {costModel: {key_ms: 0.02, recompute_ms: 0.1, full_item_ms: 0.1}});
  assert.equal(d.choose(10).path, 'SCOPED');
  assert.equal(d.choose(190).path, 'FULL', 'above 200 * 0.1 / 0.12 items the full pass is predicted cheaper');
  assert.deepEqual(new AdaptiveReverifier(program).cost, {...DEFAULT_COST_MODEL});
  const a = new FullRecompute(program), scoped = new AdaptiveReverifier(program), mixed = new AdaptiveReverifier(program), g = generator(program, 2);
  for (let i = 0; i < 30; i++) {
    const changes = g.batch(1 + Math.floor(g.r() * 30));
    const ra = a.process(copy(changes)), rs = scoped.process(copy(changes), {force: 'SCOPED'}), rm = mixed.process(copy(changes), {force: i % 3 ? 'SCOPED' : 'FULL'});
    g.advance(changes);
    assert.deepEqual(compareDecisions(ra.decisions, rs.decisions), {false_holds: 0, misses: 0, follow_up_differ: 0});
    assert.deepEqual(compareDecisions(ra.decisions, rm.decisions), {false_holds: 0, misses: 0, follow_up_differ: 0}, 'batch ' + i + ' after keys dropped by a full pass');
    assert.equal(rm.path, i % 3 ? 'SCOPED' : 'FULL');
  }
  // The same bytes sent again: D finds no changed key and recomputes nothing; B recomputes and holds the item.
  const b = new StaticDependency(program), d2 = new AdaptiveReverifier(program), doc = program.evidence[0];
  const again = [{kind: 'EVIDENCE_UPDATE', evidence_id: doc.evidence_id, document: copy(doc)}];
  assert.equal(d2.process(copy(again)).targets.items_recomputed, 0);
  assert.equal(b.process(copy(again)).decisions.get(doc.activity_id), 'HOLD');
});

test('C splits large batches between items only, and refuses splits it cannot make safely', () => {
  const program = syntheticProgram({registry, activities: 200, seed: 6});
  const a = new FullRecompute(program), c = new SemanticDag(program, {maxChanges: 7}), g = generator(program, 8);
  for (let i = 0; i < 8; i++) {
    const changes = g.batch(25, 'PSMRN');
    const ra = a.process(copy(changes)), rc = c.process(copy(changes));
    g.advance(changes);
    assert.ok(rc.targets.chunks > 1);
    assert.deepEqual(compareDecisions(ra.decisions, rc.decisions), {false_holds: 0, misses: 0, follow_up_differ: 0});
  }
  const small = new SemanticDag(program, {maxChanges: 1});
  assert.throws(() => small.process([{kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: RICE2}, {kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: RICE2}]), /REVERIFY_MIGRATION_IN_SPLIT_BATCH/);
  const rec = program.activities[0];
  assert.throws(() => small.process([{kind: 'ACTIVITY_UPDATE', activity: rec}, {kind: 'ACTIVITY_UPDATE', activity: rec}]), /REVERIFY_ITEM_CHANGES_ABOVE_DAG_LIMIT/);
});

test('every method refuses what the DAG refuses: an unknown change kind, revoking twice, a malformed update', () => {
  const program = syntheticProgram({registry, activities: 50, seed: 1});
  const eid = program.evidence[0].evidence_id;
  for (const m of [new FullRecompute(program), new StaticDependency(program), new AdaptiveReverifier(program)]) {
    assert.throws(() => m.process([{kind: 'PACK_EDIT'}]), /REVERIFY_CHANGE_KIND_UNKNOWN/);
    assert.throws(() => m.process([]), /REVERIFY_CHANGES_INVALID/);
    assert.throws(() => m.process([{kind: 'EVIDENCE_UPDATE', evidence_id: eid, document: {...program.evidence[1]}}]), /REVERIFY_EVIDENCE_UPDATE_INVALID/);
    m.process([{kind: 'EVIDENCE_REVOKE', evidence_id: eid, reason: 'synthetic'}]);
    assert.throws(() => m.process([{kind: 'EVIDENCE_REVOKE', evidence_id: eid, reason: 'synthetic'}]), /REVERIFY_EVIDENCE_REVOKE_INVALID/);
  }
  const c = new SemanticDag(program);
  assert.throws(() => c.process([{kind: 'PACK_EDIT'}]), /DAG_CHANGE_KIND_UNKNOWN/);
});
