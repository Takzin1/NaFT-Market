#!/usr/bin/env node
/**
 * Phase IV environmental value: differential re-verification on the evidence DAG compared with full recomputation.
 *
 * For each program size the script measures
 *   - the full computation: building and evaluating the whole DAG, and the plain loop that runs quantify() for
 *     every activity and compares every verification (no graph);
 *   - the differential computation of four change kinds: one evidence update, 1% of the evidence updated in one
 *     batch, one activity record corrected, and the version migration of the rice research protocol (1 -> 2);
 *   - the nodes in the affected set, the nodes checked and recomputed, and the heap after the build;
 *   - after each scenario, whether the differential state equals a full rebuild (digest), so a fast but wrong
 *     answer is visible;
 *   - a sweep over the share of activities whose evidence changes in one batch (0.1% to 100%), to show where
 *     the differential computation stops being cheaper than the full computation.
 *
 * Scope of the numbers. One Node process, synthetic programs (packages/evidence-graph/synthetic-program.mjs),
 * wall-clock time from performance.now(). No disk, no network, no HTTP, no MarketService journal. P99 of a small
 * sample is close to its maximum. A speedup is reported only as the ratio of two medians measured here.
 *
 *   node --expose-gc scripts/bench/carbon-dag-bench.mjs [--quick] [--sizes 1000,10000] [--out reports/benchmarks/carbon-dag-benchmarks.json]
 */
import {performance} from 'node:perf_hooks';
import {cpus, platform, arch, release, totalmem} from 'node:os';
import {writeFileSync} from 'node:fs';
import {loadMethodologyRegistry} from '../../packages/quantification-engine/packs.mjs';
import {quantify} from '../../packages/quantification-engine/quantify.mjs';
import {buildCarbonDag} from '../../packages/evidence-graph/carbon-dag.mjs';
import {syntheticProgram, prng} from '../../packages/evidence-graph/synthetic-program.mjs';

const quick = process.argv.includes('--quick');
const arg = name => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const out = arg('--out');
const sizes = (arg('--sizes') || (quick ? '1000' : '1000,10000,50000')).split(',').map(Number);
const REPS = quick ? {build: 1, naive: 1, single: 20, batch: 3, record: 20, migration: 1, sweep: 1} : {build: 3, naive: 3, single: 200, batch: 10, record: 200, migration: 3, sweep: 3};
// Share of the activities whose evidence changes in one batch, to locate where full recomputation becomes cheaper.
const SWEEP = [0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1];
const SEED = 42;
const RICE1 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, RICE2 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '2'};
const registry = loadMethodologyRegistry();
const gc = typeof globalThis.gc === 'function' ? globalThis.gc : null;

const stats = list => {
  const s = [...list].sort((a, b) => a - b), q = p => Number(s[Math.max(0, Math.ceil(p * s.length) - 1)].toFixed(4));
  return {samples: s.length, p50_ms: q(0.5), p95_ms: q(0.95), p99_ms: q(0.99), max_ms: Number(s.at(-1).toFixed(4))};
};
const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const timed = fn => { const t = performance.now(), v = fn(); return [performance.now() - t, v]; };
const heap = () => { if (gc) { gc(); gc(); } return process.memoryUsage().heapUsed; };

function naiveRecompute(program) {
  const results = new Map();
  for (const a of program.activities) results.set(a.activity_id, quantify(registry, a.methodology, a));
  let stale = 0;
  for (const v of program.verifications) if (results.get(v.activity_id).result_hash !== v.attested_result_hash) stale++;
  return stale;
}
function scenario(name, dag, makeChanges, reps, fullMedianMs, naiveMedianMs) {
  const times = [], recomputed = [], checked = [], affected = [], changesPer = [];
  for (let i = 0; i < reps; i++) {
    const changes = makeChanges(i);
    const [ms, rep] = timed(() => dag.apply(changes));
    times.push(ms); recomputed.push(rep.recomputed); checked.push(rep.checked); affected.push(rep.affected_nodes); changesPer.push(changes.length);
  }
  const [rebuildMs, full] = timed(() => buildCarbonDag(dag.program()));
  const equal = full.digest() === dag.digest();
  const t = stats(times), med = median(times);
  return {scenario: name, ...t, changes_per_apply: median(changesPer), nodes_total: dag.nodes.size,
    affected_nodes_median: median(affected), checked_nodes_median: median(checked), recomputed_nodes_median: median(recomputed),
    recomputed_share_of_total: Number((median(recomputed) / dag.nodes.size).toFixed(6)),
    changes_per_second: Number((1000 * median(changesPer) / med).toFixed(1)),
    ratio_full_dag_build_to_differential: Number((fullMedianMs / med).toFixed(1)), ratio_plain_quantify_loop_to_differential: Number((naiveMedianMs / med).toFixed(1)),
    state_equals_full_rebuild: equal, verification_rebuild_ms: Number(rebuildMs.toFixed(1))};
}

const results = [];
for (const n of sizes) {
  const [genMs, program] = timed(() => syntheticProgram({registry, activities: n, seed: SEED}));
  const h0 = heap();
  const builds = [];
  let dag;
  for (let i = 0; i < REPS.build; i++) { dag = null; const [ms, d] = timed(() => buildCarbonDag(program)); builds.push(ms); dag = d; }
  const heapAfterBuild = heap() - h0;
  const naive = [];
  for (let i = 0; i < REPS.naive; i++) naive.push(timed(() => naiveRecompute(program))[0]);
  const fullMed = median(builds), naiveMed = median(naive);
  const r = prng(SEED + n);
  const docs = program.evidence.map(d => d.evidence_id), docById = new Map(program.evidence.map(d => [d.evidence_id, d]));
  let revision = 0;
  const bump = id => { const d = structuredClone(docById.get(id)); d.content.revision = ++revision; return {kind: 'EVIDENCE_UPDATE', evidence_id: id, document: d}; };
  const rows = [];
  rows.push(scenario('one evidence update', dag, () => [bump(docs[Math.floor(r() * docs.length)])], REPS.single, fullMed, naiveMed));
  const batch = Math.max(1, Math.ceil(docs.length / 100));
  rows.push(scenario('1% of evidence updated in one batch', dag, () => {
    const pick = new Set();
    while (pick.size < batch) pick.add(docs[Math.floor(r() * docs.length)]);
    return [...pick].map(bump);
  }, REPS.batch, fullMed, naiveMed));
  const acts = program.activities;
  rows.push(scenario('one activity record corrected', dag, i => {
    const a = structuredClone(acts[Math.floor(r() * acts.length)]);
    const name = Object.keys(a.inputs).find(k => /^[0-9.]+$/.test(a.inputs[k]));
    a.inputs[name] = (Number(a.inputs[name]) * (i % 2 ? 1.1 : 0.9)).toFixed(3);
    return [{kind: 'ACTIVITY_UPDATE', activity: a}];
  }, REPS.record, fullMed, naiveMed));
  // The migration changes about 60% of the activities; each repetition starts from a fresh build (not timed).
  const mig = [];
  for (let i = 0; i < REPS.migration; i++) {
    const d = buildCarbonDag(program);
    mig.push(scenario('rice research protocol migration 1 -> 2', d, () => [{kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: RICE2, supplements: program.drainage}], 1, fullMed, naiveMed));
  }
  const migTimes = mig.map(m => m.p50_ms);
  rows.push({...mig[0], ...stats(migTimes), ratio_full_dag_build_to_differential: Number((fullMed / median(migTimes)).toFixed(1)),
    ratio_plain_quantify_loop_to_differential: Number((naiveMed / median(migTimes)).toFixed(1)), state_equals_full_rebuild: mig.every(m => m.state_equals_full_rebuild),
    activities_migrated: Object.keys(program.drainage).length});
  // Sweep: one evidence document of each selected activity changes, all in one batch.
  const sweep = [];
  const firstDoc = new Map();
  for (const a of acts) firstDoc.set(a.activity_id, a.evidence[0].evidence_id);
  for (const share of SWEEP) {
    const k = Math.max(1, Math.round(share * acts.length));
    const times = [], rec = [];
    let equal = true;
    // The largest programs get one repetition per share (each needs a fresh build).
    for (let i = 0; i < (n >= 50000 ? 1 : REPS.sweep); i++) {
      const d = buildCarbonDag(program), order = acts.map(a => a.activity_id), rr = prng(SEED + i);
      for (let j = order.length - 1; j > 0; j--) { const x = Math.floor(rr() * (j + 1)); [order[j], order[x]] = [order[x], order[j]]; }
      const changes = order.slice(0, k).map(aid => bump(firstDoc.get(aid)));
      const [ms, rep] = timed(() => d.apply(changes));
      times.push(ms); rec.push(rep.recomputed);
      if (i === 0) equal = buildCarbonDag(d.program()).digest() === d.digest();
    }
    const med = median(times);
    sweep.push({share_of_activities: share, activities_changed: k, ...stats(times), recomputed_nodes_median: median(rec),
      ratio_full_dag_build_to_differential: Number((fullMed / med).toFixed(2)), ratio_plain_quantify_loop_to_differential: Number((naiveMed / med).toFixed(2)), state_equals_full_rebuild: equal});
  }
  results.push({activities: n, evidence: program.evidence.length, verifications: program.verifications.length, credits: program.credits.length, trades: program.trades.length,
    generation_ms: Number(genMs.toFixed(1)), nodes: dag.nodes.size, nodes_by_type: dag.counts().by_type,
    full_dag_build: stats(builds), plain_quantify_loop: stats(naive), heap_bytes_after_build: gc ? heapAfterBuild : null, differential: rows, sweep});
  console.error(`${n} activities: ${dag.nodes.size} nodes, build p50 ${fullMed.toFixed(1)} ms, quantify loop p50 ${naiveMed.toFixed(1)} ms`);
  for (const row of rows) console.error(`  ${row.scenario}: p50 ${row.p50_ms} ms, p95 ${row.p95_ms} ms, recomputed ${row.recomputed_nodes_median}/${row.nodes_total}, equal ${row.state_equals_full_rebuild}`);
  for (const row of sweep) console.error(`  sweep ${row.share_of_activities}: p50 ${row.p50_ms} ms, vs build x${row.ratio_full_dag_build_to_differential}, vs quantify loop x${row.ratio_plain_quantify_loop_to_differential}, equal ${row.state_equals_full_rebuild}`);
}

const report = {
  benchmark: 'carbon-dag-bench',
  assumptions: 'Synthetic programs from packages/evidence-graph/synthetic-program.mjs (seed ' + SEED + '), wall-clock measurements, one Node process, no disk, '
    + 'no network, no HTTP and no MarketService journal. The full computation is measured two ways: building and evaluating the whole DAG, and the plain loop '
    + 'that runs quantify() for every activity and compares every verification. A differential row is one apply() call. After each scenario the state '
    + 'is compared with a full rebuild of the changed program. P99 of a small sample is close to its maximum.',
  quick, seed: SEED, sizes, repetitions: REPS, gc_available: Boolean(gc),
  environment: {node: process.version, platform: platform(), kernel: release(), architecture: arch(), cpu: cpus()[0]?.model, visible_cpus: cpus().length, total_memory_bytes: totalmem()},
  not_measured: ['Disk or journal writes', 'Parallel evaluation (the engine is single-threaded)', 'Real evidence documents or measurements', 'Programs larger than the listed sizes'],
  results
};
const text = JSON.stringify(report, null, 2);
if (out) writeFileSync(out, text + '\n');
if (!out || quick) console.log(quick ? JSON.stringify({benchmark: report.benchmark, quick, checks: results.every(x => x.differential.every(d => d.state_equals_full_rebuild) && x.sweep.every(d => d.state_equals_full_rebuild)) ? 'PASS' : 'FAIL'}) : text);
if (!results.every(x => x.differential.every(d => d.state_equals_full_rebuild) && x.sweep.every(d => d.state_equals_full_rebuild))) process.exit(1);
