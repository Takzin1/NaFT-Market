// P84: the independent Python oracle (tests/oracle/continuum_oracle.py) re-derives the ground truth of the
// synthetic world and recounts every reported confusion matrix from the per-Claim raw strings.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {IncrementalEngine} from '../../packages/evidence-graph/incremental.mjs';
import * as W from '../../scripts/research/lib/synthetic-world.mjs';
import * as X from '../../scripts/research/lib/abcd.mjs';

const ORACLE = fileURLToPath(new URL('../oracle/continuum_oracle.py', import.meta.url));
const root = new URL('../../', import.meta.url);
function python(t) {
  if (spawnSync('python3', ['--version']).status === 0) return true;
  if (process.env.NFTM_REQUIRE_ORACLE === '1') assert.fail('python3 is required for the oracle comparison');
  t.skip('python3 not available (set NFTM_REQUIRE_ORACLE=1 to make this a failure)');
  return false;
}
const run = payload => { const out = spawnSync('python3', ['-I', '-B', ORACLE], {input: JSON.stringify(payload), maxBuffer: 512 * 1024 * 1024}); assert.equal(out.status, 0, String(out.stderr)); return JSON.parse(out.stdout); };

test('oracle: Python ground truth equals the JavaScript ground truth and the engine (B and D) on every structure', t => {
  if (!python(t)) return;
  const cases = [], expect = [];
  for (const structure of W.STRUCTURES) {
    const world = W.generateWorld({structure, n: 150, seed: 5});
    const engine = new IncrementalEngine(world.spec), base = engine.snapshot(), truth0 = W.evaluateWorld(world.spec);
    const sets = [0.01, 0.1, 0.3, 1].map((ratio, i) => ({changes: W.changeBatch(world, {ratio, seed: 11 + i})}))
      .concat(['RULE_UNUSED', 'RULE_FACTOR', 'UNKNOWN_TYPE', 'UNKNOWN_TARGET'].concat(structure === 'high_degree' ? ['HUB_SMALL', 'HUB_LARGE'] : []).map(f => ({changes: W.globalChange(world, f)})));
    const pre = W.changeBatch(world, {ratio: 0.1, seed: 99});
    sets.push({pre, changes: W.revertBatch(world, pre)});
    for (const s of sets) {
      const spec0 = s.pre ? W.applyToWorld(world.spec, s.pre) : world.spec;
      const labels = W.labelWorld(s.pre ? W.evaluateWorld(spec0) : truth0, W.evaluateWorld(W.applyToWorld(spec0, s.changes)));
      engine.restore(base); if (s.pre) engine.apply(s.pre);
      const d = engine.apply(s.changes);
      engine.restore(base); if (s.pre) engine.applyFull(s.pre);
      const b = engine.applyFull(s.changes);
      cases.push({spec: world.spec, pre: s.pre || [], changes: s.changes});
      expect.push({structure, labels, d, b, engine});
    }
  }
  const results = run({mode: 'world', cases}).results;
  assert.equal(results.length, cases.length);
  let compared = 0;
  results.forEach((r, i) => {
    const {structure, labels, d, b, engine} = expect[i];
    for (const [id, lab] of labels) {
      assert.equal(r.labels[id], lab, `case ${i} (${structure}) ${id}: python vs JS truth`);
      const u = engine.index.get(id);
      for (const [name, x] of [['D', d], ['B', b]]) {
        const row = x.rows.get(u);
        if (row && row.classification === 'UNKNOWN') { assert.equal(row.classification === 'UNKNOWN' && ['UNKNOWN_CHANGE', 'UNKNOWN_TARGET'].includes(row.reason), true); continue; }
        assert.equal(row ? row.classification : 'NONE', r.labels[id], `case ${i} (${structure}) ${name} ${id}`);
      }
      compared++;
    }
  });
  assert.ok(compared > 5000, 'compared ' + compared + ' Claim labels');
});

test('oracle: every confusion matrix reported by the experiments is recounted from the raw per-Claim strings', t => {
  if (!python(t)) return;
  // A fresh small run of the comparison helpers, so the check does not depend on committed files.
  const labels = [{claim_id: 'a', label: 'SEMANTIC'}, {claim_id: 'b', label: 'PROVENANCE'}, {claim_id: 'c', label: 'NONE'}, {claim_id: 'd', label: 'UNKNOWN'}, {claim_id: 'e', label: 'SEMANTIC'}];
  const ids = labels.map(l => l.claim_id);
  const dec = {A: X.decisionsA(ids), C: new Map([['a', 'STOP'], ['b', 'STOP']]), D: new Map([['a', 'STOP'], ['b', 'FOLLOW_UP'], ['d', 'STOP'], ['e', 'STOP']])};
  const scenarios = [{id: 'unit', labels: X.encodeLabels(labels, 'label'), market: null, decisions: Object.fromEntries(Object.entries(dec).map(([m, d]) => [m, X.encodeDecisions(ids, d)])),
    reported: Object.fromEntries(Object.entries(dec).map(([m, d]) => [m, X.confusion(d, labels)]))}];
  const unit = run({mode: 'recount', scenarios});
  assert.deepEqual(unit.mismatches, []);
  assert.equal(unit.checked, 3);
  // A deliberately wrong report must be caught.
  scenarios[0].reported.D = Object.assign({}, scenarios[0].reported.D, {fn: 1});
  assert.equal(run({mode: 'recount', scenarios}).mismatches.length, 1);

  // Committed raw results, when present (the experiments write them; CI recounts them).
  let checked = 0;
  const core = new URL('reports/continuum/raw/core-abcd-raw.json', root);
  if (existsSync(core)) {
    const raw = JSON.parse(readFileSync(core, 'utf8')), sc = [];
    raw.sizes.forEach((s, i) => s.scenarios.forEach((x, j) => {
      const m = raw.summary_metrics[i].scenarios[j].metrics;
      assert.equal(raw.summary_metrics[i].scenarios[j].id, x.scenario);
      for (const [view, labelKey, useMarket] of [['all_claims', 'labels', false], ['all_claims_strict', 'strict', false], ['market', 'labels', true], ['market_strict', 'strict', true]])
        sc.push({id: s.n + ':' + x.scenario + ':' + view, labels: x[labelKey], market: useMarket ? x.market : null, decisions: x.decisions, reported: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v[view]]))});
    }));
    const r = run({mode: 'recount', scenarios: sc});
    assert.deepEqual(r.mismatches.slice(0, 5), []);
    checked += r.checked;
  }
  const scale = new URL('reports/continuum/raw/scale-raw.json', root);
  if (existsSync(scale)) {
    const raw = JSON.parse(readFileSync(scale, 'utf8')), sc = [];
    raw.cells.forEach((c, i) => c.scenarios.forEach((x, j) => {
      const sum = raw.summary[i].scenarios[j];
      assert.equal(sum.id, x.scenario);
      sc.push({id: c.structure + ':' + c.n + ':' + x.scenario, labels: x.labels, market: null, decisions: x.decisions, reported: sum.confusion});
    }));
    const r = run({mode: 'recount', scenarios: sc});
    assert.deepEqual(r.mismatches.slice(0, 5), []);
    checked += r.checked;
  }
  t.diagnostic('recounted ' + checked + ' reported matrices from committed raw files');
});
