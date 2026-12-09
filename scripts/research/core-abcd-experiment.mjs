#!/usr/bin/env node
/**
 * P84: A–D comparison on NaFT Core-derived Claims (pinned commit, synthetic data only).
 *
 *   node scripts/research/core-abcd-experiment.mjs --naft ../NaFT \
 *     [--sizes 100,1000] [--seeds 1,2,3] [--ratios 0.001,0.01,0.05,0.1,0.3,1] [--repeat 3]
 *     [--c-full-budget-ms 20000] [--crosscheck 24] [--out reports/continuum/core-abcd.json] [--raw reports/continuum/raw/core-abcd-raw.json]
 *
 * For every size N and scenario, the same Claims and the same changes go to all four methods:
 *   A global halt, B full re-validation, C claim-level (`analyzeImpact`), D node-level (`eiApplyChange`
 *   -> market control engine). Labels come from full recompilation with `compileEvidence` on inputs
 *   mutated by this repository (lib/naft-core.mjs), not from either analyzer.
 *
 * The NaFT checkout is read only. Core export limits are not lifted: this script never calls the
 * export path with more Claims than NaFT allows; it calls the compiler and analyzers directly.
 * Market-only synthetic scaling (up to 100k) is a separate experiment (scale-experiment.mjs).
 */
import {writeFileSync, mkdirSync, readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {cpus, totalmem, platform, arch} from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import * as L from './lib/naft-core.mjs';
import * as X from './lib/abcd.mjs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {TENANTS, seedSandbox, actorOf, RELAY_ACTOR} from '../../apps/market-api/sandbox-config.mjs';
import {currency} from '../../packages/shared/money.mjs';

const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const list = (s, f = Number) => s.split(',').map(x => f(x.trim()));
const QUICK = argv.includes('--quick');
const P = {naft: arg('--naft', '../NaFT'), sizes: list(arg('--sizes', QUICK ? '40' : '100,1000')), seeds: list(arg('--seeds', QUICK ? '1' : '1,2,3')),
  ratios: list(arg('--ratios', QUICK ? '0.05,0.3,1' : '0.001,0.01,0.05,0.1,0.3,1')), repeat: Number(arg('--repeat', QUICK ? '1' : '3')),
  family_ratio: Number(arg('--family-ratio', '0.05')), c_full_budget_ms: Number(arg('--c-full-budget-ms', QUICK ? '5000' : '20000')),
  crosscheck: Number(arg('--crosscheck', QUICK ? '16' : '24')), out: arg('--out', QUICK ? null : 'reports/continuum/core-abcd.json'), raw: arg('--raw', QUICK ? null : 'reports/continuum/raw/core-abcd-raw.json')};
const {G, commit, dirty} = L.loadPinnedNaft(P.naft, {allowOtherCommit: argv.includes('--allow-other-commit')});
const sha = t => createHash('sha256').update(t).digest('hex');
const self = fileURLToPath(import.meta.url);
const failures = [], log = m => process.stderr.write(m + '\n');

function scenariosFor(claims, n) {
  const out = [];
  for (const [family, make] of Object.entries(L.GLOBAL_FAMILIES)) out.push({id: 'G-' + family, group: 'global', family, changes: make()});
  for (const ratio of P.ratios) for (const seed of P.seeds) {
    const batch = L.claimBatch(G, claims, {ratio, seed: seed * 1000 + Math.round(ratio * 1000)});
    out.push({id: 'R-' + ratio + '-s' + seed, group: 'ratio', ratio, seed, changes: batch.map(b => b.change), families: batch.map(b => b.family)});
  }
  for (const family of Object.keys(L.CLAIM_FAMILIES)) {
    const batch = L.claimBatch(G, claims, {ratio: P.family_ratio, seed: 7, families: [family]});
    out.push({id: 'F-' + family, group: 'family', family, ratio: P.family_ratio, changes: batch.map(b => b.change)});
  }
  return out;
}

function runSize(n) {
  const claims = L.makeClaims(G, n, {variants: L.VARIANTS_VARIED});
  const ids = claims.map(c => c.activity.id).sort();
  const packKeys = claims.map(c => G.compilerKey(c.activity));
  const setup = {};
  const base = X.timeIt(() => L.compileAll(G, claims, packKeys), 1); setup.full_compile_ms = base.median_ms;
  const baseline = base.value;
  // Market universe: Claims whose package is eligible for listing (automatic evaluation, no outstanding issue).
  const eligible = new Set(claims.filter((c, i) => { const doc = G.compileEvidence(c, G.COMPILER_REGISTRY[packKeys[i]]).document; return doc.evaluation.status === 'AUTO_REEVALUATED' && !(doc.evaluation.outstanding_issues || []).length; }).map(c => c.activity.id));
  const basePackages = new Map(baseline.map(b => [b.claim_id, b.package_hash]));
  const assets = ids.filter(id => eligible.has(id)).map((id, i) => ({asset_id: 'AST-' + String(i + 1).padStart(6, '0'), claim_id: id, package_hash: basePackages.get(id)}));
  const notionals = X.assetNotionals(assets.map(a => a.claim_id));
  const ctx = G.eiDefaultContext();
  const build = X.timeIt(() => G.eiBuild(claims, ctx), 1); setup.ei_build_ms = build.median_ms;
  const state0 = build.value;
  const index = X.claimIndex(claims);
  const stateDigest = n <= 200 ? sha(JSON.stringify(state0)) : null;
  // One-claim call cost of analyzeImpact over all Claims (the P81/P82 call pattern) for the budget decision.
  const probe = X.timeIt(() => G.analyzeImpact(claims, L.CLAIM_FAMILIES.FIELD_NOTE(claims[0], G)), 1); setup.analyze_impact_full_call_ms = probe.median_ms;
  // Warm-up: one scenario through every method, discarded.
  { const w = L.GLOBAL_FAMILIES.PARAMETER_UNUSED(); L.groundTruth(G, claims, w, baseline); L.methodD(G, state0, w, ctx); X.methodC(G, claims, w, {scoped: true, index}); }
  const scen = scenariosFor(claims, n), rows = [], raw = [];
  for (const s of scen) {
    try { rows.push(runScenario(s, {n, claims, ids, baseline, basePackages, eligible, assets, notionals, ctx, state0, index, probeMs: probe.median_ms}, raw)); }
    catch (e) { failures.push({n, scenario: s.id, error: String(e && e.stack || e).slice(0, 600)}); log('FAILED ' + n + ' ' + s.id + ': ' + e.message); }
  }
  if (stateDigest && sha(JSON.stringify(state0)) !== stateDigest) failures.push({n, scenario: '*', error: 'EI_STATE_MUTATED: eiApplyChange changed the shared base state'});
  return {n, claims: n, market_assets: assets.length, variants: L.VARIANTS_VARIED, setup, warmup: 'one PARAMETER_UNUSED scenario through B, C and D, discarded', base_state_reused: 'eiBuild once per size; every scenario starts from the same immutable base state',
    scenarios: rows, raw};
}

function runScenario(s, ctxs, raw) {
  const {n, claims, ids, baseline, basePackages, eligible, assets, notionals, ctx, state0, index, probeMs} = ctxs;
  const changes = s.changes, k = changes.length;
  const truthT = X.timeIt(() => L.groundTruth(G, claims, changes, baseline), P.repeat);
  const labels = truthT.value.labels.slice().sort((a, b) => a.claim_id < b.claim_id ? -1 : 1);
  const dT = X.timeIt(() => L.methodD(G, state0, changes, ctx), P.repeat);
  const cS = X.timeIt(() => X.methodC(G, claims, changes, {scoped: true, index}), P.repeat);
  // Full C (P81/P82 call pattern): timed in full when the estimate fits the budget, otherwise on a prefix.
  const perClaim = changes.filter(c => !['methodology', 'parameter', 'evidence_withdraw', 'evidence_add'].includes(c.type)).length;
  const estimate = probeMs * Math.max(1, changes.filter(c => !['evidence_withdraw', 'evidence_add'].includes(c.type)).length);
  let cFull;
  if (estimate <= P.c_full_budget_ms) {
    const t = X.timeIt(() => X.methodC(G, claims, changes, {scoped: false}), 1);
    const same = t.value.rows.size === cS.value.rows.size && [...t.value.rows].every(([id, v]) => cS.value.rows.get(id) === v);
    if (!same) failures.push({n, scenario: s.id, error: 'C_SCOPED_DIFFERS_FROM_FULL_CALL'});
    cFull = {timing_mode: 'MEASURED', ms: t.median_ms, scoped_equals_full: same};
  } else {
    const sample = changes.filter(c => !['evidence_withdraw', 'evidence_add'].includes(c.type)).slice(0, 3);
    const t = X.timeIt(() => X.methodC(G, claims, sample, {scoped: false}), 1);
    cFull = {timing_mode: 'SAMPLED_PREFIX_EXTRAPOLATED', sampled_changes: sample.length, sampled_ms: t.median_ms,
      estimated_ms: Math.round(t.median_ms / Math.max(1, sample.length) * changes.filter(c => !['evidence_withdraw', 'evidence_add'].includes(c.type)).length), scoped_equals_full: 'NOT_CHECKED'};
  }
  const event = X.nodeDeltaEvent({commit, eventId: 'p84:' + n + ':' + s.id, sequence: 1, changes, d: dT.value, claims, basePackages});
  const marketAssets = assets;
  const pol = X.timeIt(() => X.decisionsDPolicy(event, marketAssets), P.repeat);
  const dec = {
    A: X.decisionsA(ids), B_window: X.decisionsA(ids), B: X.decisionsBFinal(labels), C: X.decisionsC(ids, cS.value.rows),
    D_engine: X.decisionsDEngine(ids, dT.value.rows), D: new Map(ids.map(id => [id, pol.value.decisions.get(id) || 'CONTINUE']))
  };
  const universe = new Set(marketAssets.map(a => a.claim_id));
  const metrics = {};
  for (const [m, d] of Object.entries(dec)) {
    metrics[m] = {all_claims: m === 'D' ? null : X.confusion(d, labels), all_claims_strict: m === 'D' ? null : X.confusion(d, labels, {key: 'strict'}),
      market: X.confusion(d, labels, {universe}), market_strict: X.confusion(d, labels, {key: 'strict', universe}), frozen_notional_jpy: X.frozenNotional(new Map([...d].filter(([id]) => universe.has(id))), notionals)};
  }
  const labelCounts = labels.reduce((a, l) => { a[l.label] = (a[l.label] || 0) + 1; return a; }, {});
  const strictCounts = labels.reduce((a, l) => { a[l.strict] = (a[l.strict] || 0) + 1; return a; }, {});
  const stopNeeded = metrics.B.market.tp + metrics.B.market.fn;
  const timing = {
    A: {latency_ms: 0, note: 'stop first, no analysis'},
    B: {window_ms: truthT.median_ms, samples: truthT.samples, note: 'every asset stopped for the window; same computation as the ground truth'},
    C: {scoped_ms: cS.median_ms, samples: cS.samples, full: cFull},
    D: {analysis_ms: dT.median_ms, samples: dT.samples, market_decision_ms: pol.median_ms, latency_ms: +(dT.median_ms + pol.median_ms).toFixed(4)}
  };
  const cost = {
    A: {stop_assets: metrics.A.market.stops, unnecessary_stop_assets: metrics.A.market.fp, human_rechecks: metrics.A.market.stops, stale_tradable_asset_ms: 0},
    B: {window_stop_assets: marketAssets.length, unnecessary_stop_asset_ms: Math.round(truthT.median_ms * (marketAssets.length - stopNeeded)), human_rechecks: metrics.B.market.stops, stale_tradable_asset_ms: 0},
    C: {stop_assets: metrics.C.market.stops, unnecessary_stop_assets: metrics.C.market.fp, human_rechecks: metrics.C.market.stops, stale_tradable_asset_ms: Math.round(cS.median_ms * stopNeeded)},
    D: {stop_assets: metrics.D.market.stops, unnecessary_stop_assets: metrics.D.market.fp, human_rechecks: metrics.D.market.stops, follow_ups_without_suspension: metrics.D.market.follow_ups, stale_tradable_asset_ms: Math.round(timing.D.latency_ms * stopNeeded)}
  };
  raw.push({scenario: s.id, labels: X.encodeLabels(labels, 'label'), strict: X.encodeLabels(labels, 'strict'), market: ids.map(id => universe.has(id) ? '1' : '0').join(''),
    decisions: Object.fromEntries(Object.entries(dec).map(([m, d]) => [m, X.encodeDecisions(ids, d)]))});
  return {id: s.id, group: s.group, family: s.family || null, ratio: s.ratio ?? null, seed: s.seed ?? null, changes: k, per_claim_changes: perClaim,
    change_types: changes.reduce((a, c) => { a[c.type] = (a[c.type] || 0) + 1; return a; }, {}), families: s.families ? s.families.reduce((a, f) => { a[f] = (a[f] || 0) + 1; return a; }, {}) : undefined,
    labels: labelCounts, strict_labels: strictCounts, c_unsupported_changes: cS.value.unsupported, d_policy_reasons: pol.value.reasons, d_global_halt: pol.value.global_halt, event_split_required: event.split_required,
    metrics, timing, cost};
}

// ------------------------------------------------------------------------------- market cross-check
/**
 * The experiment's market-effect model says: a STOP suspends the asset and cancels its open orders
 * (the notional leaves the book); FOLLOW_UP and CONTINUE leave the book unchanged. Check that against
 * the real MarketService at a small size, through the normal command path.
 */
function crossCheck(n) {
  const claims = L.makeClaims(G, n, {variants: L.VARIANTS_VARIED});
  const pack = k => G.COMPILER_REGISTRY[k];
  const envs = claims.map(c => ({claim_id: c.activity.id, key: G.compilerKey(c.activity), env: JSON.parse(G.exportCompilerPackage(G.compileEvidence(c, pack(G.compilerKey(c.activity))), c, pack(G.compilerKey(c.activity))))}));
  const baseline = L.compileAll(G, claims, claims.map(c => G.compilerKey(c.activity)));
  const hashMismatch = envs.filter((e, i) => e.env.package_hash !== baseline[i].package_hash).length;
  const ctx = G.eiDefaultContext(), state0 = G.eiBuild(claims, ctx);
  const scen = [{id: 'X-factor', changes: L.GLOBAL_FAMILIES.PARAMETER_FACTOR()}, {id: 'X-methodology', changes: L.GLOBAL_FAMILIES.METHODOLOGY_V1_TO_V2()}]
    .concat([1, 2, 3].map(seed => ({id: 'X-mixed-s' + seed, changes: L.claimBatch(G, claims, {ratio: 0.5, seed}).map(b => b.change)})));
  const out = [];
  for (const s of scen) {
    const T = Date.parse('2026-12-01T00:00:00Z'); let k = 0;
    const m = new MarketService({clock: () => T, tenants: TENANTS});
    seedSandbox(m, {level: 'base', keyPrefix: 'xc'});
    const ex = (actor, type, payload) => m.execute(actor, {type, payload, idempotency_key: 'xc-' + String(++k).padStart(6, '0')});
    const admin = actorOf('u-admin'), seller = actorOf('u-seller-farm');
    ex(admin, 'PIN_EVIDENCE', {pins: envs.map(e => ({kind: 'NAFT_COMPILER_PACKAGE', package_hash: e.env.package_hash, claim_id: e.claim_id, methodology_key: e.key, source_repository: 'Takzin1/NaFT', source_commit: commit}))});
    const assets = [], basePackages = new Map();
    const ids = claims.map(c => c.activity.id).sort();
    const notionals = X.assetNotionals(ids);
    for (const e of envs.slice().sort((a, b) => a.claim_id < b.claim_id ? -1 : 1)) {
      basePackages.set(e.claim_id, e.env.package_hash);
      const rec = ex(seller, 'IMPORT_EVIDENCE', {kind: 'NAFT_COMPILER_PACKAGE', envelope: e.env, source_repository: 'Takzin1/NaFT', source_commit: commit}).evidence;
      if (!rec.eligible) continue;
      const a = ex(seller, 'REGISTER_ASSET', {category: 'RICE_METHANE', title: '合成 照合用ロット ' + e.claim_id, quantity: '100', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: '合成 照合', vintage: 2026,
        project_id: 'PRJ-SYN-P84', registry_serial: 'SYN-P84-' + e.claim_id, divisible: true, reference_price_jpy: '2000', evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: e.env.package_hash, research_claim_id: e.claim_id}}).asset;
      const nt = notionals.get(e.claim_id);
      ex(seller, 'PLACE_ORDER', {asset_id: a.asset_id, side: 'SELL', currency: 'SIM-JPYC', price: String(nt.price_jpy), quantity: String(nt.quantity)});
      assets.push({asset_id: a.asset_id, claim_id: e.claim_id, package_hash: e.env.package_hash});
    }
    const d = L.methodD(G, state0, s.changes, ctx);
    const event = X.nodeDeltaEvent({commit, eventId: 'p84-xc:' + s.id, sequence: 1, changes: s.changes, d, claims, basePackages});
    delete event.split_required;
    const model = X.decisionsDPolicy(event, assets);
    const r = ex(RELAY_ACTOR, 'INGEST_NODE_DELTA_EVENT', {body: event});
    const modelStop = assets.filter(a => model.decisions.get(a.claim_id) === 'STOP').map(a => a.asset_id).sort();
    const modelFollow = assets.filter(a => model.decisions.get(a.claim_id) === 'FOLLOW_UP').map(a => a.asset_id).sort();
    const suspended = [...m.s.assets.values()].filter(a => a.market_status === 'SUSPENDED').map(a => a.asset_id).sort();
    // Orders keep price in SIM-JPYC minor units (18 decimals) and quantity in whole units: integer arithmetic only.
    const scale = 10n ** BigInt(currency('SIM-JPYC').decimals);
    let cancelledMinor = 0n; for (const oid of r.cancelled_orders) { const o = m.s.orders.get(oid); cancelledMinor += o.price * o.remaining; }
    if (cancelledMinor % scale !== 0n) failures.push({n, scenario: s.id, error: 'CANCELLED_NOTIONAL_NOT_WHOLE_YEN'});
    const cancelled = cancelledMinor / scale;
    const modelFrozen = X.frozenNotional(new Map(assets.map(a => [a.claim_id, model.decisions.get(a.claim_id)])), notionals);
    const inv = m.invariants();
    out.push({scenario: s.id, market_assets: assets.length, model_stop: modelStop.length, market_suspended: suspended.length, stop_sets_equal: JSON.stringify(modelStop) === JSON.stringify(suspended) && JSON.stringify(modelStop) === JSON.stringify(r.affected_assets.slice().sort()),
      follow_up_sets_equal: JSON.stringify(modelFollow) === JSON.stringify(r.follow_up_assets.slice().sort()), model_frozen_notional_jpy: modelFrozen, market_cancelled_notional_jpy: cancelled.toString(),
      notional_equal: modelFrozen === cancelled.toString(), invariants_ok: inv.ok, cancelled_orders: r.cancelled_orders.length});
    if (!out[out.length - 1].stop_sets_equal || !out[out.length - 1].follow_up_sets_equal || !out[out.length - 1].notional_equal || !inv.ok) failures.push({n, scenario: s.id, error: 'MARKET_CROSSCHECK_MISMATCH', detail: out[out.length - 1]});
  }
  return {n, envelope_hash_equals_compile_hash: hashMismatch === 0, scenarios: out};
}

const t0 = Date.now();
const sizes = P.sizes.map(n => { log('size ' + n); return runSize(n); });
const cross = P.crosscheck ? crossCheck(P.crosscheck) : null;
const report = {
  schema: 'nftm-core-abcd/1', generated_at_note: 'Timings depend on this machine; the decision results are deterministic for the pinned commit and seeds.',
  generator: {script: 'scripts/research/core-abcd-experiment.mjs', script_sha256: sha(readFileSync(self)), lib_sha256: {naft_core: sha(readFileSync(new URL('./lib/naft-core.mjs', import.meta.url))), abcd: sha(readFileSync(new URL('./lib/abcd.mjs', import.meta.url)))}},
  naft: {repository: 'Takzin1/NaFT', commit, dirty, license_notice: 'NaFT Core is MIT-licensed, Copyright (c) 2026 NaFT Project (PoC); executed from a local checkout, not copied.'},
  environment: {node: process.version, platform: platform(), arch: arch(), cpus: cpus().length, cpu_model: (cpus()[0] || {}).model || null, total_memory_mb: Math.round(totalmem() / 1048576)},
  parameters: P,
  truth: {definition: 'Full recompilation (compileEvidence) of every Claim on inputs mutated independently of both analyzers; SEMANTIC when the decision projection differs, PROVENANCE when only the package hash differs, NONE when identical, UNKNOWN when either side cannot compile. Strict additionally counts methodology identity.',
    stop_needed: 'SEMANTIC', impact: 'PROVENANCE or SEMANTIC'},
  methods: {A: 'Global halt: every asset STOP.', B_window: 'Full re-validation while running: every asset STOP for the recompilation window.', B: 'Full re-validation after the window: exact by construction (shares the ground-truth computation; not an independent accuracy result).',
    C: 'Claim-level (P81/P82): analyzeImpact potentially_affected -> STOP; withdraw/add unsupported -> named Claim STOP. Timing reported for the scoped call (granted optimisation) and the full P81/P82 call.',
    D_engine: 'Node-level classification from eiApplyChange: SEMANTIC_CHANGE -> STOP, PROVENANCE_ONLY -> FOLLOW_UP, NO_OP/untouched -> CONTINUE.',
    D: 'D_engine rows through the market control engine (decideNodeDelta, policy ' + 'nftm-evidence-control-1' + ') over listed assets, fail-safe escalations included. Market universe only.'},
  sizes: sizes.map(s => Object.assign({}, s, {raw: undefined})), market_crosscheck: cross, failures, elapsed_ms: Date.now() - t0
};
if (P.out) { mkdirSync(dirname(P.out), {recursive: true}); writeFileSync(P.out, JSON.stringify(report, null, 1) + '\n'); }
if (P.raw) { mkdirSync(dirname(P.raw), {recursive: true}); writeFileSync(P.raw, JSON.stringify({schema: 'nftm-core-abcd-raw/1', naft_commit: commit, encoding: {labels: 'N none, P provenance, S semantic, U unknown (Claims sorted by id)', decisions: 'S stop, F follow-up, C continue', market: '1 listed asset, 0 not listed'},
  sizes: sizes.map(s => ({n: s.n, scenarios: s.raw})), summary_metrics: sizes.map(s => ({n: s.n, scenarios: s.scenarios.map(x => ({id: x.id, metrics: x.metrics}))}))}) + '\n'); }
// Console summary: one line per size and group.
for (const s of report.sizes) {
  for (const g of ['global', 'ratio', 'family']) {
    const rows = s.scenarios.filter(x => x.group === g);
    const sum = (m, f) => rows.reduce((a, x) => a + x.metrics[m].market[f], 0);
    log(`N=${s.n} ${g.padEnd(6)} scen=${rows.length} | stop-needed=${sum('B', 'tp') + sum('B', 'fn')} | ` + ['A', 'C', 'D_engine', 'D'].map(m => `${m}: stop=${sum(m, 'stops')} fp=${sum(m, 'fp')} fn=${sum(m, 'fn')}`).join(' | '));
  }
}
if (cross) log('crosscheck n=' + cross.n + ': ' + cross.scenarios.map(x => x.scenario + (x.stop_sets_equal && x.follow_up_sets_equal && x.notional_equal && x.invariants_ok ? ' OK' : ' MISMATCH')).join(', '));
log('failures: ' + failures.length + ' elapsed ' + report.elapsed_ms + ' ms');
if (QUICK && failures.length) process.exit(1);
