#!/usr/bin/env node
/**
 * Phase IV settlement benchmark: per-step latency (P50/P95/P99), throughput, CPU, memory, journal size and error rate
 * of DvP settlement through MarketService.execute.
 *
 * Scope of the numbers. One Node process, synthetic data, the in-process mock providers (createMockProviderSet) and the
 * relay that the API also uses. No network, no HTTP, no HMAC check of the internal endpoint, no EVM and no chain. The
 * ONCHAIN_LOCAL rows measure the mock provider of method D, not a chain. Chain figures are not measured here and must
 * not be combined with these rows.
 *
 *   node scripts/bench/settlement-bench.mjs [--quick] [--out reports/benchmarks/settlement-benchmarks.json]
 */
import {performance} from 'node:perf_hooks';
import {cpus, platform, arch, release, tmpdir, totalmem} from 'node:os';
import {mkdtempSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal, MemoryJournal} from '../../packages/market-core/journal.mjs';
import {SETTLEMENT_NOTICE_SOURCE} from '../../packages/market-core/settlement-service.mjs';
import {createMockProviderSet} from '../../adapters/settlement-providers/mock-providers.mjs';
import {createSettlementRelay} from '../../adapters/settlement-providers/relay.mjs';
import {TENANTS, actorOf, loadNaftFixtures, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';

const quick = process.argv.includes('--quick');
const outArg = process.argv.indexOf('--out');
const out = outArg === -1 ? null : process.argv[outArg + 1];
const runs = quick ? 1 : 3, perMethod = quick ? 40 : 400, fileSettlements = quick ? 10 : 40, replays = quick ? 2 : 5, reconRuns = quick ? 2 : 5;
const at = Date.parse('2026-12-08T00:00:00Z');
const fixtures = loadNaftFixtures();
const seller = actorOf('u-seller-farm'), buyer = actorOf('u-buyer-food'), admin = actorOf('u-admin'), risk = actorOf('u-risk');
const source = {user_id: SETTLEMENT_NOTICE_SOURCE, tenant_id: 'INTERNAL', roles: ['INTERNAL_EVENT_SOURCE']};
// Divisible synthetic lot with one decimal: 0.1 per settlement leaves room for 450 settlements in one environment.
const ASSET = 'AST-000003', QUANTITY = '0.1', PRICE = '18.75';
const METHODS = ['INTERNAL_ATOMIC', 'ESCROW', 'EXTERNAL_REGISTRY', 'ONCHAIN_LOCAL'];
const LAYER = 'in-process mock provider';

async function environment(journal = new MemoryJournal()) {
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal, clock: () => at});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'bench-dvp-' + String(++n).padStart(7, '0')});
  const relay = createSettlementRelay({market, providers: createMockProviderSet(), ingest: body => ex(source, 'INGEST_SETTLEMENT_NOTICE', {body})});
  return {market, ex, relay};
}

const percentiles = list => {
  const s = [...list].sort((a, b) => a - b), q = p => Number(s[Math.ceil(p * s.length) - 1].toFixed(4));
  return {samples: s.length, p50_ms: q(0.5), p95_ms: q(0.95), p99_ms: q(0.99), max_ms: Number(s.at(-1).toFixed(4))};
};
// The time is recorded whether the command commits or is refused.
const timed = (list, fn) => { const t = performance.now(); try { return fn(); } finally { list.push(performance.now() - t); } };

/** One settlement end to end. Returns the steps it took; throws on any refusal or a final status other than SETTLED. */
function settleOne(env, method, steps) {
  const p = timed(steps.propose, () => env.ex(seller, 'PROPOSE_DVP_SETTLEMENT', {asset_id: ASSET, quantity: QUANTITY, buyer_tenant: buyer.tenant_id,
    currency: 'SIM-USDC', price: PRICE, method, deadline_ms: at + 3600000})).settlement;
  const a = timed(steps.accept, () => env.ex(buyer, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: p.dvp_id})).settlement;
  timed(steps.execute, () => env.ex(admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: a.dvp_id, expected_context_hash: a.context_hash}));
  if (method !== 'INTERNAL_ATOMIC') timed(steps.provider_final, () => env.relay.step(p.dvp_id, 'FINALIZE'));
  const status = env.market.s.dvpSettlements.get(p.dvp_id).status;
  if (status !== 'SETTLED') throw Object.assign(new Error('settlement ended in ' + status), {code: 'NOT_SETTLED'});
  return a;
}

async function methodTrial(method, trial, pooled) {
  const env = await environment();
  const steps = {propose: [], accept: [], execute: [], provider_final: [], end_to_end: []};
  const failures = {};
  const settled = [];
  const linesBefore = env.market.journal.count, heapBefore = process.memoryUsage().heapUsed, cpu = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < perMethod; i++) {
    const t = performance.now();
    try {
      settled.push(settleOne(env, method, steps));
      steps.end_to_end.push(performance.now() - t);
    } catch (error) {
      failures[error.code ?? error.message] = (failures[error.code ?? error.message] ?? 0) + 1;
    }
  }
  const wall = performance.now() - start, usage = process.cpuUsage(cpu), memory = process.memoryUsage();
  const commands = env.market.journal.count - linesBefore;
  // A second execution of a settled DvP must be refused every time (no double payment, no double transfer).
  const refusals = [];
  let refused = 0, accepted = 0;
  for (const a of settled) {
    try { timed(refusals, () => env.ex(admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: a.dvp_id, expected_context_hash: a.context_hash})); accepted++; } catch (error) { if (error.code === 'DVP_NOT_EXECUTABLE') refused++; else accepted++; }
  }
  const rows = [];
  const failed = Object.values(failures).reduce((x, y) => x + y, 0);
  const common = {method, layer: LAYER, trial, journal: 'MemoryJournal'};
  for (const [step, list] of Object.entries(steps)) {
    if (!list.length) continue;
    rows.push({name: 'DvP step: ' + step, ...common, ...percentiles(list)});
    (pooled[method + '|' + step] ??= []).push(...list);
  }
  rows.push({name: 'Refused second execution', ...common, ...percentiles(refusals), refused, accepted_unexpectedly: accepted});
  rows.push({name: 'DvP settlement throughput', ...common, attempted: perMethod, settled: settled.length, failed, failures, error_rate: failed / perMethod,
    settlements_per_s: Number((settled.length * 1000 / wall).toFixed(1)), journal_lines_per_settlement: Number((commands / perMethod).toFixed(2)),
    cpu_ms: Number(((usage.user + usage.system) / 1000).toFixed(1)), cpu_ms_per_settlement: Number(((usage.user + usage.system) / 1000 / perMethod).toFixed(3)),
    heap_delta_bytes: memory.heapUsed - heapBefore, rss_bytes: memory.rss});
  // Reconciliation over everything this trial settled (payment-layer providers only: ESCROW and ONCHAIN_LOCAL).
  if (method === 'ESCROW' || method === 'ONCHAIN_LOCAL') {
    const list = [];
    let findings = 0, checked = 0;
    for (let r = 0; r < reconRuns; r++) {
      const payload = env.relay.statements(method, at);
      const {run} = timed(list, () => env.ex(risk, 'RUN_SETTLEMENT_RECONCILIATION', payload));
      findings += run.findings.length;
      checked = run.settlements_checked;
    }
    rows.push({name: 'Reconciliation run (payment and registry statements)', ...common, settlements_checked: checked, findings, ...percentiles(list)});
  }
  // Invariant check and full replay of the journal this trial produced.
  const inv = [];
  const ok = timed(inv, () => env.market.invariants());
  if (!ok.ok) throw new Error('Invariant problems after the trial: ' + ok.problems.slice(0, 3).join(', '));
  rows.push({name: 'Invariant check (whole state)', ...common, journal_lines: env.market.journal.count, ...percentiles(inv)});
  const replay = [];
  for (let r = 0; r < replays; r++) {
    const restored = timed(replay, () => new MarketService({tenants: TENANTS, config: {institutional: true}, journal: env.market.journal}));
    if (restored.journal.head !== env.market.journal.head || restored.s.dvpSettlements.size !== env.market.s.dvpSettlements.size) throw new Error('Replay mismatch');
  }
  rows.push({name: 'Full journal replay', ...common, journal_lines: env.market.journal.count, ...percentiles(replay)});
  return rows;
}

const dirBytes = dir => readdirSync(dir).reduce((sum, n) => sum + statSync(join(dir, n)).size, 0);

/** Durable journal: the same steps with fsync on every command, and the bytes each settlement adds to the journal. */
async function fileTrial(method, trial) {
  const directory = mkdtempSync(join(tmpdir(), 'naft-settlement-bench-'));
  const journal = new FileJournal(directory);
  try {
    const env = await environment(journal);
    const steps = {propose: [], accept: [], execute: [], provider_final: [], end_to_end: []};
    const bytesBefore = dirBytes(directory), linesBefore = journal.count;
    let failed = 0;
    for (let i = 0; i < fileSettlements; i++) {
      const t = performance.now();
      try { settleOne(env, method, steps); steps.end_to_end.push(performance.now() - t); } catch { failed++; }
    }
    const bytes = dirBytes(directory) - bytesBefore;
    const common = {method, layer: LAYER, trial, journal: 'FileJournal (fsync)'};
    const rows = Object.entries(steps).filter(([, l]) => l.length).map(([step, list]) => ({name: 'DvP step: ' + step, ...common, ...percentiles(list)}));
    rows.push({name: 'Journal size per settlement', ...common, attempted: fileSettlements, failed, error_rate: failed / fileSettlements,
      journal_bytes: bytes, bytes_per_settlement: Math.round(bytes / fileSettlements), journal_lines_per_settlement: Number(((journal.count - linesBefore) / fileSettlements).toFixed(2))});
    return rows;
  } finally {
    journal.close();
    rmSync(directory, {recursive: true, force: true});
  }
}

const results = [], pooled = {};
for (let trial = 1; trial <= runs; trial++) {
  for (const method of METHODS) results.push(...await methodTrial(method, trial, pooled));
  for (const method of ['INTERNAL_ATOMIC', 'ESCROW']) results.push(...await fileTrial(method, trial));
}
const pooledRows = Object.entries(pooled).map(([key, list]) => { const [method, step] = key.split('|'); return {name: 'DvP step: ' + step + ' (all trials)', method, layer: LAYER, journal: 'MemoryJournal', ...percentiles(list)}; });
const report = {
  benchmark: 'settlement-bench',
  assumptions: 'Synthetic data, wall-clock measurements, one Node process. Mock providers in the same process through the relay the API uses; '
    + 'no HTTP, no HMAC verification of the internal endpoint, no network, no EVM and no chain. ONCHAIN_LOCAL is the mock provider of method D. '
    + 'Each trial and method starts from a freshly seeded sandbox. The MemoryJournal rows exclude disk; the FileJournal rows fsync every command '
    + 'in the temporary filesystem. P99 of a small sample is close to its maximum.',
  quick,
  parameters: {runs, settlements_per_method_and_trial: perMethod, file_journal_settlements: fileSettlements, asset: ASSET, quantity: QUANTITY, price: PRICE,
    currency: 'SIM-USDC', replays, reconciliation_runs: reconRuns},
  temporary_filesystem_type: statfsSync(tmpdir()).type.toString(16),
  environment: {node: process.version, platform: platform(), kernel: release(), architecture: arch(), cpu: cpus()[0]?.model, visible_cpus: cpus().length,
    total_memory_bytes: totalmem()},
  not_measured: ['A chain or EVM (method D runs against a mock provider)', 'HTTP and the signed internal endpoint', 'Concurrent writers (the journal has one writer by design)'],
  results, pooled: pooledRows
};
const text = JSON.stringify(report, null, 2);
if (out) writeFileSync(out, text + '\n');
console.log(text);
