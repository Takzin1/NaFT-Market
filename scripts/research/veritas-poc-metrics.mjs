#!/usr/bin/env node
/**
 * PoC quantities on synthetic data (PROJECT VERITAS, Gate H; plan in docs/veritas/CUSTOMER_POC_PROTOCOL.md).
 *
 * The protocol names six quantities: the time a buyer needs for a purchase decision, the missing evidence found, rework,
 * the cost of re-verification, the reproducibility of the decision material, and holds that were not needed. Only some of
 * them can be computed without people. This script computes those on the synthetic scenarios and benchmarks and marks the
 * rest PLANNED_NOT_MEASURED. No value here is an observation of a real buyer, seller, registry or market.
 *
 *   node scripts/research/veritas-poc-metrics.mjs [--out reports/veritas/poc-synthetic-metrics.json] [--runs 5]
 *
 * Inputs: the buyer decision scenarios (rebuilt twice here), the judge demo's data set (examples/veritas-buyer-packages/),
 * and the re-verification benchmark reports (reports/benchmarks/veritas-reverification-benchmarks*.json).
 */
import {readFileSync, writeFileSync, mkdirSync, mkdtempSync, cpSync, rmSync} from 'node:fs';
import {join, dirname, resolve} from 'node:path';
import {tmpdir, cpus} from 'node:os';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildScenarios} from '../../packages/buyer-decision/scenarios.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i === -1 ? d : argv[i + 1]; };
const OUT = arg('--out', 'reports/veritas/poc-synthetic-metrics.json'), RUNS = Number(arg('--runs', '5'));
const readJson = p => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const sha = s => createHash('sha256').update(s).digest('hex');
const median = v => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const count = (list, key) => list.reduce((m, x) => (m[key(x)] = (m[key(x)] ?? 0) + 1, m), {});

// ---- the scenarios, built twice -----------------------------------------------------------------------------------------
const first = await buildScenarios(), second = await buildScenarios();
const firstText = JSON.stringify(first), secondText = JSON.stringify(second);
const items = first.scenarios.flatMap(s => s.items.map(it => ({scenario_id: s.scenario_id, ...it})));
const committed = readFileSync(join(ROOT, 'reports/buyer-decision/buyer-decision-scenarios.json'), 'utf8');

// ---- the stored data set, verified again by the copied command ----------------------------------------------------------
const index = readJson('examples/veritas-buyer-packages/index.json');
const work = mkdtempSync(join(tmpdir(), 'nftm-veritas-poc-'));
const machine = [];
let sameReports = 0;
try {
  cpSync(join(ROOT, 'tools/credit-verifier'), join(work, 'credit-verifier'), {recursive: true});
  cpSync(join(ROOT, 'tools/trust-verifier'), join(work, 'trust-verifier'), {recursive: true});
  for (const it of index.items) {
    const folder = join(ROOT, 'examples/veritas-buyer-packages', it.folder), args = it.command.slice(2).filter((a, i, all) => a !== '--out' && all[i - 1] !== '--out');
    const times = [];
    let stdout = null;
    for (let r = 0; r < RUNS; r++) {
      const t = process.hrtime.bigint();
      const p = spawnSync(process.execPath, [join(work, 'credit-verifier/verify-credit-package-v3.mjs'), ...args], {cwd: folder, encoding: 'utf8'});
      times.push(Number(process.hrtime.bigint() - t) / 1e6);
      if (p.status !== it.exit_code) throw new Error(`${it.folder}: exit ${p.status}`);
      stdout = p.stdout;
    }
    if (stdout === readFileSync(join(folder, 'report.json'), 'utf8')) sameReports++;
    machine.push({folder: it.folder, median_ms: round(median(times)), max_ms: round(Math.max(...times))});
  }
} finally { rmSync(work, {recursive: true, force: true}); }

// ---- the re-verification benchmarks --------------------------------------------------------------------------------------
const runs = [['run 1, all four methods', 'reports/benchmarks/veritas-reverification-benchmarks.json'], ['run 2, without C', 'reports/benchmarks/veritas-reverification-benchmarks-without-dag.json']];
const cost = [], holds = [];
for (const [run, file] of runs) {
  const b = readJson(file);
  for (const size of b.results) for (const s of size.scenarios) {
    if (s.type === 'single') continue;
    const m = s.methods, a = m.A;
    const row = {run, items: size.items, change: s.scenario, A_recomputed: a.items_recomputed_median, A_ms: round(a.total_with_io.p50_ms, 1)};
    for (const k of ['B', 'C', 'D']) if (m[k]) Object.assign(row, {[k + '_recomputed']: m[k].items_recomputed_median, [k + '_ms']: round(m[k].total_with_io.p50_ms, 1)});
    row.slower_than_A = s.slower_than_full;
    cost.push(row);
    holds.push({run, items: size.items, change: s.scenario, needed_holds_median: s.oracle_holds_median,
      ...Object.fromEntries(['B', 'C', 'D'].filter(k => m[k]).map(k => [k + '_holds_not_needed_total', m[k].false_holds_total])),
      ...Object.fromEntries(['B', 'C', 'D'].filter(k => m[k]).map(k => [k + '_missed_total', m[k].misses_total]))});
  }
}

// ---- the quantities -------------------------------------------------------------------------------------------------------
const missing = items.flatMap(it => it.missing_material.map(m => ({...m, scenario_id: it.scenario_id, label: it.label})));
const questions = items.flatMap(it => it.questions_for_a_person.map(q => ({...q, scenario_id: it.scenario_id})));
const s1 = first.scenarios.find(s => s.scenario_id === 'S1_NORMAL').items, s2 = first.scenarios.find(s => s.scenario_id === 'S2_PARTIAL_HOLD_AFTER_EVIDENCE_CORRECTION').items;
const report = {
  schema: 'nftm-veritas-poc-synthetic-metrics/1', data_origin: 'synthetic', real_market_validation: false, jurisdiction: 'synthetic', policy_status: 'experimental',
  boundary: 'Quantities computed on synthetic scenarios and benchmarks. No buyer, seller, registry, verifier or market took part. '
    + 'A quantity marked PLANNED_NOT_MEASURED needs people and is not estimated here. Machine times depend on this machine.',
  environment: {node: process.version, platform: process.platform, architecture: process.arch, cpu: cpus()[0]?.model ?? null, visible_cpus: cpus().length, runs_per_package: RUNS},
  quantities: {
    decision_time: {status: 'PLANNED_NOT_MEASURED',
      meaning: 'Time from receiving a package to a recorded decision by a person on the buyer side. Needs PoC sessions with participants.',
      machine_verification_time: {status: 'MEASURED_ON_SYNTHETIC_DATA', what: 'wall time of one run of the copied version 3 command on one stored package, process start included',
        not: 'not a decision time: reading the report, asking questions and deciding are not in it', per_package: machine,
        median_of_medians_ms: round(median(machine.map(m => m.median_ms)))}},
    missing_evidence: {status: 'MEASURED_ON_SYNTHETIC_DATA', what: 'pieces of material the decision support lists as missing, per package',
      packages: items.length, packages_with_missing_material: items.filter(it => it.missing_material.length).length, total: missing.length,
      by_material: count(missing, m => m.material),
      before_and_after_gathering: {scenario_id: 'S1_NORMAL', before: s1.find(i => i.label === 'SAME_PACKAGE_BEFORE_THE_BUYER_GATHERED_MATERIAL').missing_material.map(m => m.material),
        after: s1.find(i => i.label === 'LISTED_FOREST_CREDIT').missing_material.map(m => m.material)},
      not: 'the scenarios decide which material exists; the share of real packages with missing material is unknown'},
    rework: {status: 'MEASURED_ON_SYNTHETIC_DATA', what: 'requests and questions that would send a buyer back to the seller, the registry, the verifier or the market',
      packages_with_a_request_for_material: items.filter(it => it.actions_open_to_a_person.includes('REQUEST_MISSING_MATERIAL')).length,
      packages_asking_the_registry: items.filter(it => it.actions_open_to_a_person.includes('ASK_THE_REGISTRY')).length,
      packages_asking_the_seller_or_market: items.filter(it => it.actions_open_to_a_person.includes('ASK_THE_SELLER_OR_MARKET')).length,
      questions_for_a_person: questions.length, questions_by_dimension: count(questions, q => q.dimension ?? 'none'),
      not: 'counts of requests and questions only; the time, cost and number of rounds of real rework are PLANNED_NOT_MEASURED'},
    reverification_cost: {status: 'MEASURED_ON_SYNTHETIC_DATA', what: 'items recomputed and median time with input and output, per method, from the Gate E benchmarks (A is the reference)',
      rows: cost, not: 'synthetic programs and an assumed mix of changes; no network, HTTP or journal time; one machine'},
    reproducibility: {status: 'MEASURED_ON_SYNTHETIC_DATA',
      two_builds_equal: firstText === secondText, build_sha256: sha(firstText), equal_to_committed_report: firstText + '\n' === committed || JSON.stringify(JSON.parse(committed)) === firstText,
      copied_command_gives_stored_report: {packages: index.items.length, same: sameReports},
      python_checker: 'tests/integration/buyer-decision-scenarios.test.mjs compares the independent Python checker with version 3 on every scenario package',
      not: 'reproducibility of the material on one machine and one data set; whether two people decide the same is PLANNED_NOT_MEASURED'},
    holds_not_needed: {status: 'MEASURED_ON_SYNTHETIC_DATA', what: 'holds a method set that full recomputation (A) does not set, and holds it missed, from the Gate E benchmarks',
      rows: holds,
      partial_hold_scenario: {scenario_id: 'S2_PARTIAL_HOLD_AFTER_EVIDENCE_CORRECTION', packages: s2.map(i => ({label: i.label, market_status: i.market?.asset_market_status ?? null, market_eligibility: i.market_eligibility.status}))},
      not: 'holds of synthetic items; how often a real market holds without need is PLANNED_NOT_MEASURED'},
  },
};
const outPath = resolve(ROOT, OUT);
mkdirSync(dirname(outPath), {recursive: true});
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
const q = report.quantities;
console.log(`written ${OUT}`);
console.log(`missing material: ${q.missing_evidence.total} pieces in ${q.missing_evidence.packages_with_missing_material} of ${q.missing_evidence.packages} packages`);
console.log(`rework: ${q.rework.questions_for_a_person} questions; ${q.rework.packages_with_a_request_for_material} packages with a request for material`);
console.log(`reproducibility: two builds equal ${q.reproducibility.two_builds_equal}; equal to the committed report ${q.reproducibility.equal_to_committed_report}; copied command ${sameReports} of ${index.items.length}`);
console.log(`machine verification time (not a decision time): median ${q.decision_time.machine_verification_time.median_of_medians_ms} ms per package`);
