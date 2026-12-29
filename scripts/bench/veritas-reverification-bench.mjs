#!/usr/bin/env node
/**
 * PROJECT VERITAS Gate E: four re-verification methods on the same change batches
 * (packages/evidence-graph/adaptive-reverification.mjs).
 *
 *   A  full recompute (the oracle)   B  static dependency   C  node-level DAG   D  adaptive
 *
 * Every method starts from the same synthetic program and gets the same batches in the same order. A batch is
 * written to a file first (not timed); then, for each method, the time covers reading and parsing the file,
 * processing it, and writing the method's decisions to a file with fsync. The order of the methods rotates
 * from batch to batch, and the heap is collected before each one. After each batch the decisions of B, C and
 * D are compared with A's (false holds, misses, follow-ups that differ), and the result hash and integrity of
 * every item are compared with A's.
 *
 * Changes (each item gets one per batch):
 *   P  evidence replaced and the record declares the new hash  (expected: result hash changes only)
 *   S  a numeric input of the record corrected                  (expected: quantity changes)
 *   M  evidence bytes changed, record not updated                (expected: integrity changes)
 *   R  evidence revoked                                          (expected: integrity changes)
 *   N  the same evidence bytes sent again                        (expected: nothing changes)
 * The mixed batches draw kinds with MIX below: an assumption of this benchmark, not an observed distribution.
 * The expected outcomes are what the generator intends; every decision is taken from the methods and checked
 * against A, never against the generator.
 *
 * Scope. One Node process, synthetic programs (seed 42), wall-clock time from performance.now(), the files on
 * the local disk of the machine that runs it. No network, no HTTP, no MarketService journal. With few
 * repetitions p95 is the maximum. A speedup is a ratio of two medians measured here.
 *
 *   node --expose-gc --max-old-space-size=12288 scripts/bench/veritas-reverification-bench.mjs \
 *     [--quick] [--sizes 1000,10000,100000] [--dag-max 200000] [--no-dag] [--out reports/benchmarks/veritas-reverification-benchmarks.json]
 */
import {performance} from 'node:perf_hooks';
import {cpus, platform, arch, release, totalmem, tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeFileSync, readFileSync, mkdtempSync, rmSync, openSync, writeSync, readSync, fsyncSync, closeSync, statSync} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {loadMethodologyRegistry} from '../../packages/quantification-engine/packs.mjs';
import {syntheticProgram, prng} from '../../packages/evidence-graph/synthetic-program.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {ItemStore, FullRecompute, StaticDependency, SemanticDag, AdaptiveReverifier, compareDecisions, stateDiffers, classify, METHODS} from '../../packages/evidence-graph/adaptive-reverification.mjs';

const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i === -1 ? d : argv[i + 1]; };
const QUICK = argv.includes('--quick');
const SIZES = arg('--sizes', QUICK ? '1000' : '1000,10000,100000').split(',').map(Number);
const DAG_MAX = Number(arg('--dag-max', '200000'));
// --no-dag leaves C out, to measure the other methods without the DAG's heap in the same process.
const NO_DAG = argv.includes('--no-dag');
const OUT = arg('--out', null);
const SEED = 42, CAL_SEED = 7, CAL_SIZE = 2000;
const MIX = Object.freeze({P: 0.4, S: 0.25, M: 0.1, R: 0.05, N: 0.2});
const SHARES = [0.001, 0.01, 0.1, 0.5, 1];
const KINDS = ['P', 'S', 'M', 'R', 'N'];
const RICE1 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, RICE2 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '2'};
const registry = loadMethodologyRegistry();
const gc = typeof globalThis.gc === 'function' ? globalThis.gc : null;
const heap = () => { if (gc) { gc(); gc(); } return process.memoryUsage().heapUsed; };
const now = () => performance.now();
const round = (x, d = 3) => Number(x.toFixed(d));
const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const stats = xs => { const s = [...xs].sort((a, b) => a - b), q = p => round(s[Math.max(0, Math.ceil(p * s.length) - 1)]); return {samples: s.length, p50_ms: q(0.5), p95_ms: q(0.95), max_ms: round(s.at(-1))}; };
const log = m => process.stderr.write(m + '\n');

/** Repetitions per scenario: fewer for the larger programs, where one full recompute takes seconds. */
function reps(n, sc) {
  if (QUICK) return sc.type === 'single' ? 3 : 1;
  if (sc.type === 'migration') return 1;
  if (n <= 1000) return sc.type === 'single' ? 30 : 5;
  if (n <= 10000) return sc.type === 'single' ? 20 : (sc.share >= 0.5 ? 3 : 5);
  if (n <= 100000) return sc.type === 'single' ? 5 : (sc.share >= 0.1 ? 2 : 3);
  return 1;
}
function scenarios(n) {
  const out = KINDS.map(k => ({type: 'single', kind: k, name: 'one item, change ' + k}));
  // Above 100k items the largest batches are left out: the batch file of a 50% batch exceeds what one JSON string can hold.
  for (const s of SHARES) if (n <= 100000 || s <= 0.1) out.push({type: 'mixed', share: s, name: 'mixed batch, ' + (s * 100) + '% of items'});
  out.push({type: 'migration', name: 'rice research protocol migration 1 -> 2'});
  return out;
}

/** Generator: its own copy of the program, advanced with every batch after the methods have processed it. */
class Generator {
  constructor(program, seed) { this.model = new ItemStore(program, {index: false}); this.ids = [...this.model.records.keys()]; this.r = prng(seed); this.rev = 0; this.drainage = program.drainage; }
  pickDoc(aid) {
    const rec = this.model.records.get(aid), ok = [];
    rec.evidence.forEach((e, j) => { const d = this.model.docs.get(e.evidence_id); if (d && !d.revoked) ok.push(j); });
    return ok.length ? ok[Math.floor(this.r() * ok.length)] : -1;
  }
  change(kind, aid) {
    const rec = this.model.records.get(aid), j = this.pickDoc(aid);
    if (kind !== 'S' && j < 0) kind = 'S';
    if (kind === 'S') {
      const a = structuredClone(rec), name = Object.keys(a.inputs).find(k => /^[0-9.]+$/.test(a.inputs[k]));
      a.inputs[name] = (Number(a.inputs[name]) * (this.r() < 0.5 ? 0.9 : 1.1)).toFixed(3);
      return [{kind: 'ACTIVITY_UPDATE', activity: a}];
    }
    const e = rec.evidence[j], cur = this.model.docs.get(e.evidence_id).doc;
    if (kind === 'N') return [{kind: 'EVIDENCE_UPDATE', evidence_id: e.evidence_id, document: structuredClone(cur)}];
    if (kind === 'R') return [{kind: 'EVIDENCE_REVOKE', evidence_id: e.evidence_id, reason: 'synthetic revocation for the benchmark'}];
    const doc = structuredClone(cur);
    doc.content = {...doc.content, revision: ++this.rev};
    if (kind === 'M') return [{kind: 'EVIDENCE_UPDATE', evidence_id: e.evidence_id, document: doc}];
    const a = structuredClone(rec);
    a.evidence = a.evidence.map((x, i) => i === j ? {...x, sha256: hashObject(doc)} : x);
    return [{kind: 'EVIDENCE_UPDATE', evidence_id: e.evidence_id, document: doc}, {kind: 'ACTIVITY_UPDATE', activity: a}];
  }
  pick(k) {
    if (k * 4 < this.ids.length) { const s = new Set(); while (s.size < k) s.add(this.ids[Math.floor(this.r() * this.ids.length)]); return [...s]; }
    const a = [...this.ids];
    for (let i = 0; i < k; i++) { const x = i + Math.floor(this.r() * (a.length - i)); [a[i], a[x]] = [a[x], a[i]]; }
    return a.slice(0, k);
  }
  kindFromMix() { let x = this.r(), acc = 0; for (const k of KINDS) { acc += MIX[k]; if (x < acc) return k; } return 'N'; }
  batch(sc) {
    if (sc.type === 'migration') {
      const supplements = {};
      for (const [aid, s] of Object.entries(this.drainage)) if (this.model.records.get(aid)?.methodology.methodology_version === '1') supplements[aid] = s;
      return [{kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: RICE2, supplements}];
    }
    if (sc.type === 'single') return this.change(sc.kind, this.pick(1)[0]);
    return this.pick(Math.max(1, Math.round(sc.share * this.ids.length))).flatMap(aid => this.change(this.kindFromMix(), aid));
  }
}

/** D's cost model, measured on a separate program (seed CAL_SEED): per-item cost of a key check with a new record, of a recompute, and of the full pass. */
function calibrate() {
  const program = syntheticProgram({registry, activities: CAL_SIZE, seed: CAL_SEED});
  const d = new AdaptiveReverifier(program), ids = [...d.store.records.keys()];
  const keyRuns = [], recRuns = [], fullRuns = [];
  for (let run = 0; run < 5; run++) {
    const fresh = ids.map(aid => structuredClone(d.store.records.get(aid)));
    let t = now();
    fresh.forEach((rec, i) => { d.store.records.set(ids[i], rec); d.keyOf(ids[i]); });
    keyRuns.push((now() - t) / ids.length);
    t = now();
    for (const aid of ids) d.store.state(aid);
    recRuns.push((now() - t) / ids.length);
    t = now();
    d.process([{kind: 'EVIDENCE_UPDATE', evidence_id: program.evidence[0].evidence_id, document: program.evidence[0]}], {force: 'FULL'});
    fullRuns.push((now() - t) / ids.length);
  }
  return {overhead_ms: 0, key_ms: round(median(keyRuns), 5), recompute_ms: round(median(recRuns), 5), full_item_ms: round(median(fullRuns), 5),
    measured_on: {activities: CAL_SIZE, seed: CAL_SEED, runs: 5}, note: 'The key cost is measured with every record new (no cached record hash), the worst case.'};
}

function writeSynced(file, text) { const fd = openSync(file, 'w'); writeSync(fd, text); fsyncSync(fd); closeSync(fd); }
function decisionsText(method, batch, decisions) {
  const holds = [], follow = [];
  for (const [aid, d] of decisions) (d === 'HOLD' ? holds : follow).push(aid);
  return JSON.stringify({method, batch, holds: holds.sort(), follow_ups: follow.sort()});
}

// A file above this size is read in parts: one JavaScript string cannot hold the program of a million items.
const WHOLE_FILE_MAX = 256 * 1024 * 1024;
function* linesOf(file) {
  if (statSync(file).size <= WHOLE_FILE_MAX) { yield* readFileSync(file, 'utf8').split('\n'); return; }
  const fd = openSync(file, 'r'), buf = Buffer.alloc(64 << 20), dec = new StringDecoder('utf8');
  let rest = '';
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) { const parts = (rest + dec.write(buf.subarray(0, n))).split('\n'); rest = parts.pop(); yield* parts; }
    rest += dec.end();
    if (rest) yield rest;
  } finally { closeSync(fd); }
}
/** A from stored records: read the program file, recompute every item, write the decisions. */
function fullFromStorage(gen, dir, a) {
  const file = join(dir, 'program.ndjson');
  const fdw = openSync(file, 'w');
  let buf = '';
  const put = line => { buf += line + '\n'; if (buf.length > (8 << 20)) { writeSync(fdw, buf); buf = ''; } };
  for (const d of gen.model.docs.values()) put(JSON.stringify({t: 'doc', revoked: d.revoked, doc: d.doc}));
  for (const rec of gen.model.records.values()) put(JSON.stringify({t: 'act', rec}));
  writeSync(fdw, buf); closeSync(fdw);
  const times = [];
  const runs = QUICK ? 1 : gen.ids.length <= 10000 ? 3 : 1;
  for (let i = 0; i < runs; i++) {
    if (gc) gc();
    const t = now();
    const program = {registry, activities: [], evidence: [], revoked: []};
    for (const line of linesOf(file)) {
      if (!line) continue;
      const x = JSON.parse(line);
      if (x.t === 'doc') { program.evidence.push(x.doc); if (x.revoked) program.revoked.push(x.doc.evidence_id); } else program.activities.push(x.rec);
    }
    const fresh = new FullRecompute(program), decisions = new Map();
    for (const aid of fresh.results.keys()) { const c = classify(a.results.get(aid), fresh.results.get(aid)); if (c) decisions.set(aid, c); }
    writeSynced(join(dir, 'decisions-storage.json'), decisionsText('A_FROM_STORAGE', 0, decisions));
    times.push(now() - t);
    if (decisions.size) throw new Error('stored program differs from the in-memory state: ' + decisions.size);
  }
  return {...stats(times), file_bytes: statSync(file).size, read_in_parts: statSync(file).size > WHOLE_FILE_MAX};
}

const costModel = calibrate();
log('cost model: ' + JSON.stringify(costModel));
const results = [];
let allChecks = true;
for (const n of SIZES) {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-reverify-'));
  try {
    const h0 = heap();
    let t = now();
    const program = syntheticProgram({registry, activities: n, seed: SEED});
    const generationMs = now() - t, programHeap = heap() - h0;
    const methods = [], memory = {}, buildMs = {};
    const build = (key, make) => { const b = heap(); const t1 = now(); const m = make(); buildMs[key] = round(now() - t1, 1); memory[key] = heap() - b; methods.push([key, m]); return m; };
    const A = build('A', () => new FullRecompute(program));
    build('B', () => new StaticDependency(program));
    build('D', () => new AdaptiveReverifier(program, {costModel}));
    const withDag = !NO_DAG && n <= DAG_MAX;
    if (withDag) build('C', () => new SemanticDag(program));
    methods.sort((x, y) => x[0] < y[0] ? -1 : 1);
    const ids = [...A.results.keys()];
    const initial = Object.fromEntries(methods.filter(([k]) => k !== 'A').map(([k, m]) => [k, stateDiffers(A, m, ids)]));
    if (Object.values(initial).some(Boolean)) allChecks = false;
    log(`${n} items: generation ${generationMs.toFixed(0)} ms, build ${JSON.stringify(buildMs)}, heap MB ${JSON.stringify(Object.fromEntries(Object.entries(memory).map(([k, v]) => [k, Math.round(v / 1e6)])))}`);
    const gen = new Generator(program, SEED + n);
    const rows = [];
    let batchNo = 0;
    for (const sc of scenarios(n)) {
      const per = Object.fromEntries(methods.map(([k]) => [k, {read: [], compute: [], write: [], total: [], items_recomputed: [], items_checked: [], nodes_recomputed: [], holds: [], false_holds: 0, misses: 0, follow_up_differ: 0, state_differs: 0, paths: {}, estimate_scoped: [], estimate_full: []}]));
      const oracle = {holds: [], follow_ups: [], changes: [], items: []};
      for (let rep = 0; rep < reps(n, sc); rep++) {
        const changes = gen.batch(sc), file = join(dir, 'batch.json');
        writeFileSync(file, JSON.stringify(changes));
        oracle.changes.push(changes.length);
        const order = methods.map((_, i) => methods[(i + batchNo) % methods.length]);
        const got = {};
        for (const [key, m] of order) {
          if (gc) gc();
          const t0 = now();
          const parsed = JSON.parse(readFileSync(file, 'utf8'));
          const t1 = now();
          const res = m.process(parsed);
          const t2 = now();
          writeSynced(join(dir, 'decisions-' + key + '.json'), decisionsText(m.method, batchNo, res.decisions));
          const t3 = now();
          const p = per[key];
          p.read.push(t1 - t0); p.compute.push(t2 - t1); p.write.push(t3 - t2); p.total.push(t3 - t0);
          p.items_recomputed.push(res.targets.items_recomputed); p.items_checked.push(res.targets.items_checked);
          if (res.targets.nodes_recomputed !== undefined) p.nodes_recomputed.push(res.targets.nodes_recomputed);
          if (res.path) { p.paths[res.path] = (p.paths[res.path] || 0) + 1; p.estimate_scoped.push(res.choice.estimate_scoped_ms); p.estimate_full.push(res.choice.estimate_full_ms); }
          got[key] = res;
        }
        const ref = got.A.decisions;
        oracle.holds.push([...ref.values()].filter(x => x === 'HOLD').length);
        oracle.follow_ups.push([...ref.values()].filter(x => x === 'FOLLOW_UP').length);
        oracle.items.push(got.A.targets.items_recomputed);
        for (const [key, m] of methods) {
          const p = per[key], cmp = compareDecisions(ref, got[key].decisions);
          p.holds.push([...got[key].decisions.values()].filter(x => x === 'HOLD').length);
          p.false_holds += cmp.false_holds; p.misses += cmp.misses; p.follow_up_differ += cmp.follow_up_differ;
          if (key !== 'A') p.state_differs += stateDiffers(A, m, ids);
        }
        gen.model.apply(JSON.parse(readFileSync(file, 'utf8')));
        batchNo++;
      }
      const row = {scenario: sc.name, type: sc.type, kind: sc.kind ?? null, share: sc.share ?? null, batches: oracle.changes.length, changes_per_batch_median: median(oracle.changes),
        oracle_holds_median: median(oracle.holds), oracle_follow_ups_median: median(oracle.follow_ups), methods: {}};
      for (const [key] of methods) {
        const p = per[key];
        row.methods[key] = {method: METHODS[key], compute: stats(p.compute), total_with_io: stats(p.total), read_p50_ms: stats(p.read).p50_ms, write_p50_ms: stats(p.write).p50_ms,
          items_checked_median: median(p.items_checked), items_recomputed_median: median(p.items_recomputed), nodes_recomputed_median: p.nodes_recomputed.length ? median(p.nodes_recomputed) : null,
          holds_median: median(p.holds), false_holds_total: p.false_holds, misses_total: p.misses, follow_up_differ_total: key === 'B' ? null : p.follow_up_differ,
          state_differs_total: key === 'A' ? null : p.state_differs, paths: key === 'D' ? p.paths : undefined,
          cost_model_estimate_median_ms: key === 'D' ? {scoped: median(p.estimate_scoped), full: median(p.estimate_full)} : undefined};
        if (key !== 'A' && p.state_differs) allChecks = false;
        if (key === 'B' && p.misses) allChecks = false;
        if ((key === 'C' || key === 'D') && (p.misses || p.false_holds || p.follow_up_differ)) allChecks = false;
      }
      const fullP50 = row.methods.A.total_with_io.p50_ms;
      row.slower_than_full = Object.entries(row.methods).filter(([k, v]) => k !== 'A' && v.total_with_io.p50_ms > fullP50).map(([k, v]) => ({method: k, total_p50_ms: v.total_with_io.p50_ms, full_p50_ms: fullP50}));
      row.fastest = Object.entries(row.methods).sort((x, y) => x[1].total_with_io.p50_ms - y[1].total_with_io.p50_ms)[0][0];
      rows.push(row);
      log(`  ${sc.name}: ` + Object.entries(row.methods).map(([k, v]) => `${k} ${v.total_with_io.p50_ms}ms h${v.holds_median} fh${v.false_holds_total} m${v.misses_total}`).join(' | ') + (row.methods.D?.paths ? ' D:' + JSON.stringify(row.methods.D.paths) : ''));
    }
    const storage = fullFromStorage(gen, dir, A);
    results.push({items: n, evidence: program.evidence.length, verifications: program.verifications.length, credits: program.credits.length, generation_ms: round(generationMs, 1),
      program_heap_bytes: gc ? programHeap : null, build_ms: buildMs, state_heap_bytes: gc ? memory : null, dag: withDag ? 'MEASURED' : NO_DAG ? 'NOT_RUN: left out with --no-dag (the other methods without the DAG heap in the process)' : `NOT_RUN: above --dag-max ${DAG_MAX} (memory)`,
      initial_state_differs_from_A: initial, full_from_storage: storage, scenarios: rows});
  } finally { rmSync(dir, {recursive: true, force: true}); }
}

const report = {
  benchmark: 'veritas-reverification-bench', quick: QUICK, seed: SEED, sizes: SIZES, mix: MIX, shares: SHARES, cost_model: costModel, gc_available: Boolean(gc),
  methods: METHODS,
  assumptions: 'Synthetic programs from packages/evidence-graph/synthetic-program.mjs (seed 42). The mix of change kinds in mixed batches is an assumption of the benchmark. '
    + 'Times are wall clock in one Node process; total_with_io covers reading and parsing the batch file, processing it, and writing the decisions with fsync on the local disk. '
    + 'A is the oracle: decisions of B, C and D are compared with it after every batch, and so are the result hash and integrity of every item. With few repetitions p95 is the maximum.',
  environment: {node: process.version, platform: platform(), kernel: release(), architecture: arch(), cpu: cpus()[0]?.model, visible_cpus: cpus().length, total_memory_bytes: totalmem(), max_rss_kb: process.resourceUsage().maxRSS},
  not_measured: ['Network, HTTP and the MarketService journal', 'Parallel evaluation (every method is single-threaded)', 'Real evidence documents, records or change distributions',
    'Expensive per-node computations (each quantification here takes about 0.1 ms)', 'The DAG above --dag-max items (memory)'],
  checks: allChecks ? 'PASS' : 'FAIL', results};
const text = JSON.stringify(report, null, 2);
if (OUT) writeFileSync(OUT, text + '\n');
console.log(QUICK || !OUT ? JSON.stringify({benchmark: report.benchmark, quick: QUICK, checks: report.checks}) : 'written ' + OUT);
if (!allChecks) process.exit(1);
