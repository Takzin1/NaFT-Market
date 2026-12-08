#!/usr/bin/env node
/**
 * P84: market-only synthetic scaling of methods A–D (100 to 100k Claims). No NaFT Core involved;
 * reported separately from the Core-derived experiment (core-abcd-experiment.mjs).
 *
 *   node scripts/research/scale-experiment.mjs [--sizes 100,1000,10000,100000] [--structures independent,shared,...]
 *     [--ratios 0.001,0.01,0.05,0.1,0.3,1] [--runs 5] [--warmup 1] [--seed 1] [--faults 0.01,0.1] [--fault-max-n 10000]
 *     [--node-work 0] [--out reports/continuum/scale.json] [--raw reports/continuum/raw/scale-raw.json] [--quick]
 *
 * Every method starts from the same engine snapshot for every run. Ground truth: full recursive
 * evaluation of the world description with SHA-256 provenance (lib/synthetic-world.mjs), not the engine.
 * Run with `node --expose-gc` to record heap deltas after a collection (recorded either way).
 */
import {writeFileSync, mkdirSync, readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {cpus, totalmem, platform, arch} from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {IncrementalEngine} from '../../packages/evidence-graph/incremental.mjs';
import * as W from './lib/synthetic-world.mjs';
import * as X from './lib/abcd.mjs';
import {prng} from './lib/naft-core.mjs';

const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const list = (s, f = Number) => s.split(',').filter(Boolean).map(x => f(x.trim()));
const QUICK = argv.includes('--quick');
const P = {sizes: list(arg('--sizes', QUICK ? '100,1000' : '100,1000,10000,100000')), structures: list(arg('--structures', W.STRUCTURES.join(',')), String),
  ratios: list(arg('--ratios', QUICK ? '0.01,0.3' : '0.001,0.01,0.05,0.1,0.3,1')), runs: Number(arg('--runs', QUICK ? '1' : '5')), warmup: Number(arg('--warmup', QUICK ? '0' : '1')),
  seed: Number(arg('--seed', '1')), faults: list(arg('--faults', '0.01,0.1')), fault_max_n: Number(arg('--fault-max-n', QUICK ? '1000' : '10000')), node_work: Number(arg('--node-work', '0')),
  depth: Number(arg('--depth', '6')), out: arg('--out', QUICK ? null : 'reports/continuum/scale.json'), raw: arg('--raw', QUICK ? null : 'reports/continuum/raw/scale-raw.json'), raw_max_n: Number(arg('--raw-max-n', '1000'))};
const sha = t => createHash('sha256').update(t).digest('hex');
const gc = () => { if (globalThis.gc) globalThis.gc(); };
const heap = () => { gc(); return process.memoryUsage().heapUsed; };
const failures = [], gates = [], log = m => process.stderr.write(m + '\n');
const msOf = t => Number(process.hrtime.bigint() - t) / 1e6;

/** Control policy shared by B and D (same as the market: provenance on a human-resolved Claim stops). */
function decide(rows, engine, claimIds) {
  const out = new Map(), reasons = {};
  const bump = r => { reasons[r] = (reasons[r] || 0) + 1; };
  for (let j = 0; j < claimIds.length; j++) {
    const u = engine.claims[j], r = rows.get(u);
    let d = 'CONTINUE';
    if (r) {
      if (r.classification === 'PROVENANCE') { if (engine.human[u]) { d = 'STOP'; bump('HUMAN_DECISION_BINDING_STALE'); } else { d = 'FOLLOW_UP'; bump('PROVENANCE_ONLY'); } }
      else { d = 'STOP'; bump(r.reason); }
    }
    out.set(claimIds[j], d);
  }
  return {decisions: out, reasons};
}
function marketEffects(decisions, assetsByClaim) {
  let notional = 0n, payouts = 0n, holds = 0, stoppedAssets = 0, assets = 0;
  for (const [cid, d] of decisions) for (const a of assetsByClaim.get(cid)) {
    assets++;
    if (d !== 'STOP') continue;
    stoppedAssets++; notional += BigInt(a.notional_jpy); holds += a.open_settlements; for (const p of a.unpaid_payouts_jpy) payouts += BigInt(p);
  }
  return {assets, stopped_assets: stoppedAssets, frozen_notional_jpy: notional.toString(), held_settlements: holds, frozen_payouts_jpy: payouts.toString()};
}
/** Engine rows vs ground truth labels: every non-UNKNOWN row must equal its label; an absent row must be NONE. */
function agreement(rows, engine, claimIds, labels) {
  let mismatch = 0, missed = 0, unknownRows = 0; const examples = [];
  for (let j = 0; j < claimIds.length; j++) {
    const r = rows.get(engine.claims[j]), lab = labels.get(claimIds[j]);
    if (r && r.classification === 'UNKNOWN') { unknownRows++; continue; }
    const got = r ? r.classification : 'NONE';
    if (got !== lab) { mismatch++; if (lab === 'SEMANTIC' && got !== 'SEMANTIC') missed++; if (examples.length < 3) examples.push({claim: claimIds[j], engine: got, truth: lab}); }
  }
  return {mismatch, missed_semantic: missed, unknown_rows: unknownRows, examples};
}

function measure(fn, {before}) {
  const samples = []; let value;
  for (let i = 0; i < P.warmup + P.runs; i++) {
    before();
    const t = process.hrtime.bigint(); value = fn(); const ms = msOf(t);
    if (i >= P.warmup) samples.push(ms);
  }
  return {value, stats: X.stats(samples)};
}

function runCell(structure, n) {
  const tg = process.hrtime.bigint();
  const world = W.generateWorld({structure, n, seed: P.seed, depth: P.depth});
  const genMs = msOf(tg);
  const h0 = heap(), tb = process.hrtime.bigint();
  const engine = new IncrementalEngine(world.spec, {verifyDeclared: true, nodeWork: P.node_work});
  const buildMs = msOf(tb), h1 = heap();
  const base = engine.snapshot();
  const claimIds = world.spec.claims.map(c => c.id);
  const assetsByClaim = new Map(claimIds.map(id => [id, []]));
  for (const a of world.assets) assetsByClaim.get(a.claim).push(a);
  const tt = process.hrtime.bigint(); const truthBase = W.evaluateWorld(world.spec); const truthBaseMs = msOf(tt);
  // Sanity: the engine's initial state equals the independent evaluation.
  let initialMismatch = 0;
  for (const id of claimIds) { const e = engine.claimState(id), t = truthBase.get(id); if (e.status !== t.status || e.quantity !== t.quantity) initialMismatch++; }
  if (initialMismatch) failures.push({structure, n, scenario: 'initial', error: 'ENGINE_INITIAL_STATE_DIFFERS', count: initialMismatch});
  const cell = {structure, n, nodes: engine.n, edges: engine.inIdx.length, assets: world.assets.length, generate_ms: +genMs.toFixed(3), build_ms: +buildMs.toFixed(3), truth_full_eval_ms: +truthBaseMs.toFixed(3),
    engine_array_bytes: engine.memoryEstimateBytes(), heap_delta_build_bytes: h1 - h0, gc_available: !!globalThis.gc, scenarios: [], raw: []};

  const scen = [];
  for (const ratio of P.ratios) scen.push({id: 'R-' + ratio, kind: 'ratio', ratio, changes: W.changeBatch(world, {ratio, seed: P.seed})});
  for (const f of ['RULE_UNUSED', 'RULE_FACTOR', 'UNKNOWN_TYPE', 'UNKNOWN_TARGET'].concat(structure === 'high_degree' ? ['HUB_SMALL', 'HUB_LARGE'] : [])) scen.push({id: 'G-' + f, kind: 'global', changes: W.globalChange(world, f)});
  const pre = W.changeBatch(world, {ratio: 0.01, seed: P.seed + 1});
  scen.push({id: 'REVERT-0.01', kind: 'revert', pre, changes: W.revertBatch(world, pre)});

  for (const s of scen) {
    try { cell.scenarios.push(runScenario(s, {world, engine, base, claimIds, assetsByClaim, truthBase, structure, n}, cell)); }
    catch (e) { failures.push({structure, n, scenario: s.id, error: String(e && e.stack || e).slice(0, 500)}); log('FAILED ' + structure + ' ' + n + ' ' + s.id + ': ' + e.message); }
  }
  if (n <= P.fault_max_n) for (const f of P.faults) {
    try { cell.scenarios.push(runFault(f, {world, claimIds, assetsByClaim, truthBase, structure, n})); }
    catch (e) { failures.push({structure, n, scenario: 'FAULT-' + f, error: String(e && e.stack || e).slice(0, 500)}); }
  }
  return cell;
}

function truthFor(s, world, truthBase) {
  const t = process.hrtime.bigint();
  let before = truthBase, spec = world.spec;
  if (s.pre) { spec = W.applyToWorld(spec, s.pre); before = W.evaluateWorld(spec); }
  const after = W.evaluateWorld(W.applyToWorld(spec, s.changes));
  return {labels: W.labelWorld(before, after), ms: msOf(t)};
}

function runScenario(s, c, cell) {
  const {world, engine, base, claimIds, assetsByClaim, truthBase, structure, n} = c;
  const truth = truthFor(s, world, truthBase);
  const labelArr = claimIds.map(id => ({claim_id: id, label: truth.labels.get(id)}));
  const before = () => { engine.restore(base); engine.setCache(false); if (s.pre) engine.apply(s.pre); };
  const methods = {};
  const A = measure(() => X.decisionsA(claimIds), {before: () => {}});
  methods.A = {timing: A.stats, decisions: A.value};
  const B = measure(() => engine.applyFull(s.changes), {before});
  methods.B = Object.assign({timing: B.stats, agreement: agreement(B.value.rows, engine, claimIds, truth.labels), engine_stats: B.value.stats}, decide(B.value.rows, engine, claimIds));
  const C = measure(() => engine.applyClaimLevel(s.changes), {before});
  methods.C = {timing: C.stats, engine_stats: C.value.stats, decisions: new Map(claimIds.map((id, j) => [id, C.value.rows.has(engine.claims[j]) ? 'STOP' : 'CONTINUE']))};
  const D = measure(() => engine.apply(s.changes), {before});
  methods.D = Object.assign({timing: D.stats, agreement: agreement(D.value.rows, engine, claimIds, truth.labels), engine_stats: D.value.stats}, decide(D.value.rows, engine, claimIds));
  // Content-addressed cache ablation on the revert and the 5% batch: cache warmed by a full evaluation of the base state, not timed.
  if (s.kind === 'revert' || s.ratio === 0.05) {
    const Dc = measure(() => engine.apply(s.changes), {before: () => { engine.restore(base); engine.setCache(true); engine.recomputeAll(); if (s.pre) engine.apply(s.pre); engine.cacheStats = {hits: 0, misses: 0, evictions: 0}; }});
    methods.D_cache = Object.assign({timing: Dc.stats, agreement: agreement(Dc.value.rows, engine, claimIds, truth.labels), engine_stats: Dc.value.stats, cache: Object.assign({}, engine.cacheStats)}, decide(Dc.value.rows, engine, claimIds));
    engine.setCache(false);
  }
  const out = {id: s.id, kind: s.kind, ratio: s.ratio ?? null, changes: s.changes.length, truth_ms: +truth.ms.toFixed(3),
    labels: labelArr.reduce((a, l) => { a[l.label] = (a[l.label] || 0) + 1; return a; }, {}), methods: {}};
  for (const [m, r] of Object.entries(methods)) {
    const conf = X.confusion(r.decisions, labelArr);
    out.methods[m] = {timing: r.timing, confusion: conf, effects: marketEffects(r.decisions, assetsByClaim), human_rechecks: conf.stops, follow_ups: conf.follow_ups,
      reasons: r.reasons, agreement: r.agreement, engine_stats: r.engine_stats, cache: r.cache};
  }
  const stopNeeded = out.methods.B.confusion.tp + out.methods.B.confusion.fn;
  const stopNeededAssets = claimIds.filter(id => truth.labels.get(id) === 'SEMANTIC').reduce((a, id) => a + assetsByClaim.get(id).length, 0);
  out.cost_proxy = {
    A: {unnecessary_stop_assets: out.methods.A.effects.stopped_assets - stopNeededAssets, note: 'held until a human re-checks every asset'},
    B: {window_ms: out.methods.B.timing.p50_ms, unnecessary_stop_asset_ms: Math.round(out.methods.B.timing.p50_ms * (out.methods.B.effects.assets - stopNeededAssets))},
    C: {latency_ms: out.methods.C.timing.p50_ms, stale_tradable_asset_ms: Math.round(out.methods.C.timing.p50_ms * stopNeededAssets), unnecessary_stop_assets: out.methods.C.effects.stopped_assets - stopNeededAssets},
    D: {latency_ms: out.methods.D.timing.p50_ms, stale_tradable_asset_ms: Math.round(out.methods.D.timing.p50_ms * stopNeededAssets), unnecessary_stop_assets: out.methods.D.effects.stopped_assets - stopNeededAssets}};
  out.stop_needed_claims = stopNeeded; out.stop_needed_assets = stopNeededAssets;
  // Correctness gates (no fault injected): B and D agree with the truth on every row they classify, and nothing semantic continues.
  for (const m of ['B', 'D', 'D_cache']) if (out.methods[m]) {
    const g = out.methods[m];
    const ok = g.agreement.mismatch === 0 && g.confusion.fn === 0;
    gates.push({structure, n, scenario: s.id, method: m, ok});
    if (!ok) failures.push({structure, n, scenario: s.id, error: m + '_DISAGREES_WITH_TRUTH', agreement: g.agreement, fn: g.confusion.fn});
  }
  if (out.methods.C.confusion.fn) failures.push({structure, n, scenario: s.id, error: 'C_MISSED_STOP', fn: out.methods.C.confusion.fn});
  if (n <= P.raw_max_n) cell.raw.push({scenario: s.id, labels: X.encodeLabels(labelArr, 'label'), decisions: Object.fromEntries(Object.entries(methods).map(([m, r]) => [m, X.encodeDecisions(claimIds, r.decisions)]))});
  return out;
}

/** Fault injection: a fraction of reverse edges dropped from D's index; D with and without the declared-input check. */
function runFault(f, c) {
  const {world, claimIds, truthBase, structure, n, assetsByClaim} = c;
  const s = {id: 'FAULT-' + f, changes: W.changeBatch(world, {ratio: 0.05, seed: P.seed + 7})};
  const truth = truthFor(s, world, truthBase);
  const labelArr = claimIds.map(id => ({claim_id: id, label: truth.labels.get(id)}));
  const out = {id: s.id, kind: 'fault', drop_fraction: f, changes: s.changes.length, labels: labelArr.reduce((a, l) => { a[l.label] = (a[l.label] || 0) + 1; return a; }, {}), methods: {}};
  for (const verify of [true, false]) {
    const e = new IncrementalEngine(world.spec, {verifyDeclared: verify, nodeWork: P.node_work});
    const dropped = e.dropReverseEdges(f, prng(P.seed * 31 + Math.round(f * 1000)));
    const base = e.snapshot();
    const D = measure(() => e.apply(s.changes), {before: () => e.restore(base)});
    const dec = decide(D.value.rows, e, claimIds), conf = X.confusion(dec.decisions, labelArr);
    out.methods[verify ? 'D_declared_check' : 'D_no_check'] = {dropped_reverse_edges: dropped, timing: D.stats, confusion: conf, effects: marketEffects(dec.decisions, assetsByClaim),
      reasons: dec.reasons, engine_stats: D.value.stats, agreement: agreement(D.value.rows, e, claimIds, truth.labels)};
    if (verify) { const ok = conf.fn === 0; gates.push({structure, n, scenario: s.id, method: 'D_declared_check', ok}); if (!ok) failures.push({structure, n, scenario: s.id, error: 'FAULT_MISSED_WITH_DECLARED_CHECK', fn: conf.fn}); }
  }
  return out;
}

const t0 = Date.now(), cells = [];
for (const n of P.sizes) for (const st of P.structures) {
  log('cell ' + st + ' n=' + n);
  try { cells.push(runCell(st, n)); } catch (e) { failures.push({structure: st, n, scenario: '*', error: String(e && e.stack || e).slice(0, 500)}); log('FAILED cell ' + st + ' ' + n + ': ' + e.message); }
}
const self = fileURLToPath(import.meta.url);
const report = {schema: 'nftm-scale-abcd/1', boundary: 'Market-only synthetic world; not NaFT Core output, not field data. Timings depend on this machine.',
  generator: {script: 'scripts/research/scale-experiment.mjs', script_sha256: sha(readFileSync(self)), engine_sha256: sha(readFileSync(new URL('../../packages/evidence-graph/incremental.mjs', import.meta.url))),
    world_sha256: sha(readFileSync(new URL('./lib/synthetic-world.mjs', import.meta.url)))},
  environment: {node: process.version, platform: platform(), arch: arch(), cpus: cpus().length, cpu_model: (cpus()[0] || {}).model || null, total_memory_mb: Math.round(totalmem() / 1048576), gc_exposed: !!globalThis.gc},
  parameters: P, protocol: {warmup_runs_per_method: P.warmup, measured_runs_per_method: P.runs, state: 'engine.restore(base snapshot) before every run; cache off unless D_cache (warmed by one full evaluation of the base state, not timed)'},
  cells: cells.map(c => Object.assign({}, c, {raw: undefined})), gates: {total: gates.length, failed: gates.filter(g => !g.ok).length}, failures, elapsed_ms: Date.now() - t0};
if (P.out) { mkdirSync(dirname(P.out), {recursive: true}); writeFileSync(P.out, JSON.stringify(report, null, 1) + '\n'); }
if (P.raw) { mkdirSync(dirname(P.raw), {recursive: true}); writeFileSync(P.raw, JSON.stringify({schema: 'nftm-scale-abcd-raw/1', encoding: {labels: 'N none, P provenance, S semantic (Claims in world order)', decisions: 'S stop, F follow-up, C continue'},
  cells: cells.filter(c => c.raw.length).map(c => ({structure: c.structure, n: c.n, scenarios: c.raw})), summary: cells.filter(c => c.raw.length).map(c => ({structure: c.structure, n: c.n, scenarios: c.scenarios.filter(x => x.kind !== 'fault').map(x => ({id: x.id, confusion: Object.fromEntries(Object.entries(x.methods).map(([m, v]) => [m, v.confusion]))}))}))}) + '\n'); }
for (const c of cells) {
  const r = c.scenarios.filter(x => x.kind === 'ratio');
  log(`${c.structure.padEnd(14)} n=${String(c.n).padStart(6)} nodes=${c.nodes} build=${c.build_ms}ms | ` + r.map(x => `${x.ratio}: B ${x.methods.B.timing.p50_ms}ms C ${x.methods.C.timing.p50_ms}ms D ${x.methods.D.timing.p50_ms}ms stops A/C/D ${x.methods.A.confusion.stops}/${x.methods.C.confusion.stops}/${x.methods.D.confusion.stops} need ${x.stop_needed_claims}`).join(' | '));
}
log('gates ' + report.gates.total + ' failed ' + report.gates.failed + ' failures ' + failures.length + ' elapsed ' + report.elapsed_ms + ' ms');
if (QUICK && failures.length) { log(JSON.stringify(failures.slice(0, 5), null, 1)); process.exit(1); }
