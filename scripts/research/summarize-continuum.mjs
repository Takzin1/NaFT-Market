#!/usr/bin/env node
/**
 * Compact summary of the P84 measurements for the Market Research Console and the reports.
 *
 *   node scripts/research/summarize-continuum.mjs [--core reports/continuum/core-abcd.json] [--scale reports/continuum/scale.json]
 *     [--out reports/continuum/summary.json]
 *
 * Only measured values are copied (no estimate is added here; an estimate already in a report keeps
 * its label). The console reads this file; it never runs or simulates an experiment.
 */
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';

const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const corePath = arg('--core', 'reports/continuum/core-abcd.json'), scalePath = arg('--scale', 'reports/continuum/scale.json'), out = arg('--out', 'reports/continuum/summary.json');
const sha = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const pick = (m, keys) => Object.fromEntries(keys.map(k => [k, m[k]]));
const SCALE_CONF = ['stops', 'follow_ups', 'tp', 'fp', 'fn', 'precision', 'recall', 'unrelated_continuation_rate'];
const CONF = ['n', 'stops', 'follow_ups', 'tp', 'fp', 'fn', 'tn', 'precision', 'recall', 'over_stop_rate', 'miss_rate', 'unrelated_continuation_rate', 'unknown', 'unknown_stopped'];

const summary = {schema: 'nftm-continuum-summary/1', note: 'Measured on the machine recorded below; synthetic data only. Not field efficacy, not production throughput.', sources: {}};
if (existsSync(corePath)) {
  const r = JSON.parse(readFileSync(corePath, 'utf8'));
  summary.sources.core = {file: corePath, sha256: sha(corePath), naft_commit: r.naft.commit, environment: r.environment, parameters: pick(r.parameters, ['sizes', 'seeds', 'ratios', 'repeat', 'family_ratio']), failures: r.failures.length};
  summary.core = r.sizes.map(s => ({n: s.n, market_assets: s.market_assets, setup: s.setup, scenarios: s.scenarios.map(x => ({
    id: x.id, group: x.group, family: x.family, ratio: x.ratio, seed: x.seed, changes: x.changes, labels: x.labels, strict_labels: x.strict_labels,
    methods: Object.fromEntries(['A', 'B', 'C', 'D'].map(m => [m, {market: pick(x.metrics[m].market, CONF), market_strict: pick(x.metrics[m].market_strict, ['tp', 'fp', 'fn', 'miss_rate']), frozen_notional_jpy: x.metrics[m].frozen_notional_jpy}])),
    d_engine_all_claims: pick(x.metrics.D_engine.all_claims, ['tp', 'fp', 'fn', 'precision', 'recall']), c_all_claims: pick(x.metrics.C.all_claims, ['tp', 'fp', 'fn', 'precision', 'recall']),
    timing_ms: {A: 0, B_window: x.timing.B.window_ms, C_scoped: x.timing.C.scoped_ms, C_full: x.timing.C.full.timing_mode === 'MEASURED' ? {measured: x.timing.C.full.ms} : {estimated: x.timing.C.full.estimated_ms, sampled_changes: x.timing.C.full.sampled_changes},
      D_analysis: x.timing.D.analysis_ms, D_market_decision: x.timing.D.market_decision_ms},
    d_policy_reasons: x.d_policy_reasons}))}));
  summary.core_crosscheck = r.market_crosscheck;
}
if (existsSync(scalePath)) {
  const r = JSON.parse(readFileSync(scalePath, 'utf8'));
  summary.sources.scale = {file: scalePath, sha256: sha(scalePath), environment: r.environment, protocol: r.protocol, parameters: pick(r.parameters, ['sizes', 'structures', 'ratios', 'runs', 'warmup', 'seed', 'faults', 'depth', 'node_work']), gates: r.gates, failures: r.failures.length};
  summary.scale = r.cells.map(c => ({structure: c.structure, n: c.n, nodes: c.nodes, edges: c.edges, assets: c.assets, build_ms: c.build_ms, truth_full_eval_ms: c.truth_full_eval_ms, engine_array_bytes: c.engine_array_bytes, heap_delta_build_bytes: c.heap_delta_build_bytes,
    scenarios: c.scenarios.map(x => ({id: x.id, kind: x.kind, ratio: x.ratio, drop_fraction: x.drop_fraction, changes: x.changes, labels: x.labels, stop_needed_claims: x.stop_needed_claims, stop_needed_assets: x.stop_needed_assets,
      methods: Object.fromEntries(Object.entries(x.methods).map(([m, v]) => [m, {confusion: pick(v.confusion, SCALE_CONF), timing: v.timing && pick(v.timing, ['n', 'p50_ms', 'p95_ms', 'p99_ms', 'max_ms']),
        effects: pick(v.effects, ['stopped_assets', 'frozen_notional_jpy', 'held_settlements', 'frozen_payouts_jpy']), cache: v.cache,
        work: v.engine_stats && pick(v.engine_stats, ['reached', 'recomputed', 'cutoff', 'incomplete']), agreement: v.agreement && pick(v.agreement, ['mismatch', 'missed_semantic'])}]))}))}));
}
writeFileSync(out, JSON.stringify(summary) + '\n');
process.stderr.write('summary written: ' + out + ' (' + Math.round(readFileSync(out).length / 1024) + ' KB)\n');
