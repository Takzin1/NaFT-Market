#!/usr/bin/env node
/**
 * Repeat the P81 benchmarks in fresh processes and aggregate them.
 *
 *   node scripts/bench/run-repeated.mjs [--runs 5] [--quick] [--naft ../NaFT] [--out reports/benchmarks/p81-benchmarks-repeated.json]
 *
 * Each run is a separate `node --max-old-space-size=4096 scripts/bench/run-benchmarks.mjs`
 * process, so JIT state and heap do not carry over. Every run must pass its own correctness
 * gates. For every numeric result the report keeps all run values plus median, min, max and
 * spread ((max - min) / median). Conditions recorded: Node, OS, CPU, memory, load average,
 * git commit and dirty state of this repository and of the NaFT checkout, arguments, times.
 * Synthetic data, one machine: not a production throughput or latency claim.
 */
import {spawnSync, execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {tmpdir, cpus, totalmem, loadavg, release} from 'node:os';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const RUNS = Number(opt('--runs', '5')), QUICK = args.includes('--quick'), NAFT = resolve(opt('--naft', '../NaFT'));
const OUT = opt('--out', QUICK ? null : 'reports/benchmarks/p81-benchmarks-repeated.json');
if (!Number.isInteger(RUNS) || RUNS < 2 || RUNS > 50) throw new Error('--runs must be an integer from 2 to 50');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const git = (cwd, ...a) => { try { return execFileSync('git', ['-C', cwd, ...a], {encoding: 'utf8'}).trim(); } catch { return null; } };
const repoState = dir => existsSync(dir) ? {commit: git(dir, 'rev-parse', 'HEAD'), dirty: (git(dir, 'status', '--porcelain', '--untracked-files=no') || '') !== ''} : null;

const label = (x, i) => {
  if (!x || typeof x !== 'object') return String(i);
  const parts = ['journal', 'n_assets', 'n_claims', 'mode', 'requests', 'phase'].filter(k => x[k] !== undefined && typeof x[k] !== 'object').map(k => k + '=' + x[k]);
  return parts.length ? parts.join(',') : String(i);
};
function leaves(o, path, out) {
  if (typeof o === 'number' && Number.isFinite(o)) out.set(path, o);
  else if (Array.isArray(o)) o.forEach((x, i) => leaves(x, path + '[' + label(x, i) + ']', out));
  else if (o && typeof o === 'object') for (const k of Object.keys(o)) leaves(o[k], path ? path + '.' + k : k, out);
  return out;
}
const median = xs => { const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const conditions = {started_at: new Date().toISOString(), runs: RUNS, mode: QUICK ? 'quick' : 'full', node: process.version, platform: process.platform, os_release: release(), arch: process.arch,
  cpu: (cpus()[0] || {}).model || 'unknown', logical_cpus: cpus().length, total_memory_gb: +(totalmem() / 1073741824).toFixed(1), host_is_container: existsSync('/.dockerenv') || undefined,
  load_average_before: loadavg().map(x => +x.toFixed(2)), market_repository: repoState(ROOT), naft_repository: repoState(NAFT),
  command: 'node --max-old-space-size=4096 scripts/bench/run-benchmarks.mjs ' + (QUICK ? '--quick ' : '') + '--naft ' + NAFT + ' --out <per-run file>', process_isolation: 'one fresh process per run',
  host_note: 'Shared cloud VM; other tenants may affect timings. No CPU pinning, no GC control.'};
const dir = mkdtempSync(join(tmpdir(), 'nftm-bench-runs-')), runs = [];
for (let r = 1; r <= RUNS; r++) {
  const file = join(dir, 'run-' + r + '.json'), t0 = Date.now();
  const p = spawnSync(process.execPath, ['--max-old-space-size=4096', join(ROOT, 'scripts/bench/run-benchmarks.mjs'), ...(QUICK ? ['--quick'] : []), '--naft', NAFT, '--out', file], {cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20});
  if (p.status !== 0) { console.error(p.stdout, p.stderr); throw new Error('benchmark run ' + r + ' failed (correctness gate or error)'); }
  runs.push({run: r, wall_s: +((Date.now() - t0) / 1000).toFixed(1), load_average_after: loadavg().map(x => +x.toFixed(2)), result: JSON.parse(readFileSync(file, 'utf8'))});
  console.error('run ' + r + '/' + RUNS + ' done in ' + runs[r - 1].wall_s + ' s');
}
conditions.finished_at = new Date().toISOString();
const maps = runs.map(x => leaves({A: x.result.A, B: x.result.B, C: x.result.C, D: x.result.D}, '', new Map()));
const metrics = {}, unstableCounts = [];
for (const path of maps[0].keys()) {
  const values = maps.map(m => m.get(path));
  if (values.some(v => v === undefined)) continue;
  const med = median(values), min = Math.min(...values), max = Math.max(...values);
  const timing = /(_ms|_s|per_sec|_mb)$/.test(path);
  if (!timing && min !== max) unstableCounts.push({path, values});
  if (!timing) continue;
  metrics[path] = {median: +med.toFixed(4), min: +min.toFixed(4), max: +max.toFixed(4), spread_pct: med ? +(((max - min) / med) * 100).toFixed(1) : null, values};
}
const report = {schema: 'nftm-p81-benchmarks-repeated/1', conditions, runs: runs.map(x => ({run: x.run, wall_s: x.wall_s, load_average_after: x.load_average_after, generated_at: x.result.generated_at, environment: x.result.environment})),
  metrics, counts_varying_between_runs: unstableCounts,
  counts_note: 'Counts that differ between runs come from HTTP arrival order under concurrency (D) and are expected; deterministic scenarios (A, B, C counts) must not vary.',
  limitations: runs[0].result.limitations};
if (OUT) { mkdirSync(dirname(resolve(OUT)), {recursive: true}); writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n'); console.error('written ' + OUT); }
else console.log(JSON.stringify({runs: RUNS, metrics: Object.keys(metrics).length, counts_varying: unstableCounts.map(x => x.path)}));
