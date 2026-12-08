#!/usr/bin/env node
/**
 * P82 benchmarks: producer distribution at 100 / 1,000 / 10,000 synthetic producers.
 *
 *   node scripts/bench/p82-distribution-bench.mjs [--runs 5] [--quick] [--sizes 100,1000,10000] [--out reports/benchmarks/p82-distribution-benchmarks.json]
 *
 * Each trial (size x run) is a fresh `node --expose-gc` process, so JIT state and heap do not carry
 * over. A trial builds a seeded synthetic policy (one share per producer, bps summing to 10,000),
 * executes trades through MarketService with a FileJournal, and measures:
 *   compute_ms             pure computeDistribution for one trade (median over repeated calls)
 *   settle_and_distribute_ms  one PLACE_ORDER that fills, settles and writes the run (N allocations)
 *   trade_without_policy_ms   the same command on an asset without a policy (baseline)
 *   revocation_freeze_ms   one impact event that freezes every unpaid allocation of the asset
 *   affected_producers_ms  the staff view that lists frozen allocations by asset and producer
 *   resume_unfreeze_ms     successor import + human RESUME, which unfreezes the same allocations
 *   prepare_payouts_ms, execute_payouts_ms
 *   delist_adjustment_ms   delisting adjustment of one run (N allocations to the reserve)
 *   invariants_ms          full invariant check (ledger, records, distribution)
 *   replay_ms              restart: replay the whole journal and verify every result hash
 *   concurrent_http        parallel HTTP requests (statements, prepare, execute) then invariants
 *   heap_mb                heap after the trial (after gc), and the journal size
 * Every trial must pass its correctness gates (exact conservation, counts, invariants, replay
 * equality); a failed trial is recorded, never dropped. Synthetic data on one machine: not a
 * production performance claim. The calendar, prices and rates are research assumptions.
 */
import {spawnSync, execFileSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, mkdirSync, statSync, rmSync} from 'node:fs';
import {tmpdir, cpus, totalmem, loadavg, release, platform} from 'node:os';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import {randomBytes} from 'node:crypto';

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SELF = fileURLToPath(import.meta.url);

const TRADES = 3;
const median = xs => { const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p95 = xs => { const s = xs.slice().sort((a, b) => a - b); return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)]; };   // nearest rank

if (args[0] === '--child') { await child(Number(args[1]), Number(args[2]), args[3]); process.exit(0); }

const QUICK = args.includes('--quick'), RUNS = QUICK ? 1 : Number(opt('--runs', '5'));
const SIZES = (opt('--sizes', QUICK ? '100,1000' : '100,1000,10000')).split(',').map(Number);
const OUT = opt('--out', QUICK ? null : 'reports/benchmarks/p82-distribution-benchmarks.json');
const git = (...a) => { try { return execFileSync('git', ['-C', ROOT, ...a], {encoding: 'utf8'}).trim(); } catch { return null; } };
const started = new Date().toISOString(), trials = [], failed = [];
for (const n of SIZES) {
  for (let run = 1; run <= RUNS; run++) {
    const seed = 820000 + n + run, dir = mkdtempSync(join(tmpdir(), 'nftm-p82-bench-'));
    const r = spawnSync(process.execPath, ['--expose-gc', '--max-old-space-size=4096', SELF, '--child', String(n), String(seed), dir], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000});
    rmSync(dir, {recursive: true, force: true});
    const line = (r.stdout || '').split('\n').find(l => l.startsWith('{'));
    if (r.status !== 0 || !line) { failed.push({n_producers: n, run, seed, status: r.status, signal: r.signal, stderr: (r.stderr || '').slice(-2000)}); console.log('FAILED trial n=' + n + ' run=' + run); continue; }
    const t = JSON.parse(line);
    trials.push(Object.assign({n_producers: n, run, seed}, t));
    console.log('n=' + n + ' run=' + run + ' ' + ['settle_and_distribute_ms', 'revocation_freeze_ms', 'replay_ms'].map(k => k + '=' + t.metrics[k].toFixed(1)).join(' ') + ' gates=' + (t.gates.every(g => g.pass) ? 'PASS' : 'FAIL'));
    if (!t.gates.every(g => g.pass)) failed.push({n_producers: n, run, seed, gates: t.gates.filter(g => !g.pass)});
  }
}
const summary = {};
for (const n of SIZES) {
  const ts = trials.filter(t => t.n_producers === n);
  if (!ts.length) continue;
  summary[n] = {};
  for (const k of Object.keys(ts[0].metrics)) {
    const xs = ts.map(t => t.metrics[k]);
    summary[n][k] = {median: +median(xs).toFixed(3), p95: +p95(xs).toFixed(3), min: +Math.min(...xs).toFixed(3), max: +Math.max(...xs).toFixed(3), runs: xs.map(x => +x.toFixed(3))};
  }
}
const report = {schema: 'nftm-p82-benchmarks/1', started_at: started, finished_at: new Date().toISOString(),
  conditions: {node: process.version, platform: platform() + ' ' + release(), cpu: (cpus()[0] || {}).model, cores: cpus().length, total_mem_gb: +(totalmem() / 2 ** 30).toFixed(1), loadavg_start: loadavg(),
    commit: git('rev-parse', 'HEAD'), dirty: (git('status', '--porcelain', '--untracked-files=no') || '') !== '', sizes: SIZES, runs_per_size: RUNS, trades_per_trial: TRADES,
    process_per_trial: true, node_flags: ['--expose-gc', '--max-old-space-size=4096'], journal: 'FileJournal (fsync per command) in a temporary directory', clock: 'fixed 2026-11-30T00:00:00Z (Mon 09:00 JST)',
    data: 'synthetic producers; seeded bps weights (mulberry32; seed = 820000 + n + run), each share >= 1 bps; deductions MRV 3%, coop 2%, holdback 5% (research assumptions); 3 SIM-JPYC trades of 10 units at 2,100 on AST-000001 and one of 10 units at 2,800 on AST-000003 per trial',
    note: 'One machine, synthetic data. Not a production performance claim. p95 over ' + RUNS + ' runs equals the maximum when runs < 20.'},
  summary, failed_trials: failed, trials};
if (OUT) { mkdirSync(dirname(resolve(ROOT, OUT)), {recursive: true}); writeFileSync(resolve(ROOT, OUT), JSON.stringify(report, null, 2) + '\n'); console.log('wrote ' + OUT); }
if (failed.length) { console.error('FAILED TRIALS: ' + failed.length); process.exit(1); }
console.log('P82 bench: ' + trials.length + ' trials passed their correctness gates');

// ------------------------------------------------------------------ one trial (child process)
async function child(n, seed, dir) {
  const {MarketService} = await import('../../packages/market-core/market-service.mjs');
  const {FileJournal} = await import('../../packages/market-core/journal.mjs');
  const {TENANTS, seedSandbox, actorOf, loadNaftFixtures, RELAY_ACTOR} = await import('../../apps/market-api/sandbox-config.mjs');
  const {createMarketApp} = await import('../../apps/market-api/server.mjs');
  const {computeDistribution} = await import('../../packages/distribution-engine/distribution.mjs');
  const {toImpactEvent} = await import('../../adapters/naft-core/evidence-bundle.mjs');
  const {hashObject} = await import('../../packages/shared/canonical.mjs');
  const T0 = Date.parse('2026-11-30T00:00:00Z'), clock = () => T0, fixtures = loadNaftFixtures();
  let rnd = seed >>> 0;
  const r = () => { rnd = (rnd + 0x6D2B79F5) >>> 0; let t = rnd; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const weights = (k) => { if (k === 10000) return Array(k).fill(1); const cuts = new Set(); while (cuts.size < k - 1) cuts.add(1 + Math.floor(r() * 9999)); const p = [0, ...[...cuts].sort((a, b) => a - b), 10000]; return p.slice(1).map((x, i) => x - p[i]); };
  const time = fn => { const t = process.hrtime.bigint(); const v = fn(); return [Number(process.hrtime.bigint() - t) / 1e6, v]; };
  const journal = new FileJournal(dir), market = new MarketService({tenants: TENANTS, journal, clock});
  seedSandbox(market, {level: 'demo', fixtures});
  let k = 0;
  const ex = (u, type, payload) => market.execute(typeof u === 'string' ? actorOf(u) : u, {type, payload, idempotency_key: 'b-' + String(++k).padStart(9, '0')});
  const gates = [], gate = (name, pass, detail) => gates.push({name, pass: !!pass, detail: detail === undefined ? null : detail});
  const refs = [];
  const [register_ms] = time(() => { for (let i = 0; i < n; i++) refs.push(ex('u-coop-admin', 'REGISTER_PRODUCER', {display_name: '合成 生産者 ' + i}).producer.producer_ref); });
  const w = weights(n), shares = refs.map((ref, i) => ({producer_ref: ref, bps: w[i]})), deductions = {mrv_cost_bps: 300, coop_fee_bps: 200, holdback_bps: 500};
  const pol = ex('u-coop-admin', 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001', 'AST-000003'], deductions, shares, hold_period_days: 0, value_date_rule: 'T0'}).policy;
  ex('u-coop-approver', 'APPROVE_DISTRIBUTION_POLICY', {policy_id: pol.policy_id, reason: 'Synthetic approval for the benchmark.'});
  // Pure compute: one trade's distribution, repeated.
  const reps = Math.max(5, Math.min(200, Math.floor(20000 / n))), cs = [];
  for (let i = 0; i < reps; i++) cs.push(time(() => computeDistribution({gross: 21000n * 10n ** 18n, market_fee: 63n * 10n ** 18n, seller_receipt: 20937n * 10n ** 18n, unit: 10n ** 18n, deductions, shares}))[0]);
  // Settlement + distribution of TRADES trades (each writes N allocations), and a baseline trade without a policy.
  ex('u-seller-farm', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2100', quantity: '40'});
  ex('u-seller-farm', 'PLACE_ORDER', {asset_id: 'AST-000003', side: 'SELL', currency: 'SIM-JPYC', price: '2800', quantity: '10'});   // large enough that every 1-bps share is positive at 10,000 producers
  const settle = [];
  for (let i = 0; i < TRADES; i++) settle.push(time(() => ex(i % 2 ? 'u-buyer-trade' : 'u-buyer-food', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPYC', price: '2100', quantity: '10'}))[0]);
  const [baseline_ms] = time(() => ex('u-buyer-food', 'PLACE_ORDER', {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '2'}));
  ex('u-buyer-food', 'PLACE_ORDER', {asset_id: 'AST-000003', side: 'BUY', currency: 'SIM-JPYC', price: '2800', quantity: '10'});
  const runs1 = [...market.s.runs.values()].filter(x => x.asset_id === 'AST-000001');
  const allocs1 = runs1.flatMap(x => x.allocation_ids);
  gate('runs created', runs1.length === TRADES, runs1.length);
  gate('conservation per run (exact)', runs1.every(x => x.seller_receipt === x.mrv_cost + x.coop_fee + x.holdback + x.rounding_residual + x.producer_pool));
  // Revocation -> freeze, then the staff view of affected producers.
  const evt = Object.assign(toImpactEvent(fixtures.bundle.impact_events[1], {source_commit: fixtures.bundle.source_commit, sequence: 1}));
  const [freeze_ms, freezeRes] = time(() => ex(RELAY_ACTOR, 'INGEST_IMPACT_EVENT', {body: evt}));
  const frozenCount = allocs1.filter(id => market.s.allocations.get(id).status === 'FROZEN').length;
  gate('every unpaid allocation of the asset frozen', frozenCount === allocs1.length && freezeRes.frozen_distributions[0].allocations === allocs1.length, frozenCount);
  gate('unrelated asset untouched', [...market.s.runs.values()].filter(x => x.asset_id === 'AST-000003').every(x => x.status === 'ACTIVE'));
  const [affected_ms, view] = time(() => market.frozenAllocations());
  gate('affected producers identified', view.length === 1 && view[0].affected_producers.length === new Set(allocs1.map(id => market.s.allocations.get(id).producer_ref)).size, view.length ? view[0].affected_producers.length : 0);
  const [statement_ms] = time(() => market.statement(refs[0], actorOf('u-coop-admin')));
  // Human resume with the successor -> unfreeze.
  const successor = fixtures.bundle.successors.find(s => s.supersedes === fixtures.bundle.packages[0].envelope.package_hash && s.methodology_key === 'NAFT-SYNTHETIC@1');
  ex('u-seller-farm', 'IMPORT_EVIDENCE', {kind: 'NAFT_COMPILER_PACKAGE', envelope: successor.envelope, source_repository: fixtures.bundle.source_repository, source_commit: fixtures.bundle.source_commit});
  const req = [...market.s.reverifications.values()].find(x => x.status === 'OPEN');
  const [resume_ms] = time(() => ex('u-risk', 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'RESUME', reason: 'Successor package verified in the benchmark.'}));
  gate('unfrozen after resume', allocs1.every(id => market.s.allocations.get(id).status === 'ACCRUED'));
  const [prepare_ms, prep] = time(() => ex('u-coop-admin', 'PREPARE_PAYOUTS', {}));
  const [execute_ms, exe] = time(() => ex('u-coop-admin', 'EXECUTE_DUE_PAYOUTS', {}));
  gate('payouts created and sent', prep.created.length > 0 && exe.results.every(x => x.status === 'SENT_AWAITING_ARRIVAL'), prep.created.length);
  // Delisting adjustment of one run on AST-000003 (rights expiry -> delist -> reversal of N allocations).
  ex('u-coop-admin', 'RETURN_PAYOUT', {payout_id: prep.created.find(p => p.asset_id === 'AST-000003').payout_id, reason: 'Benchmark recall before the delisting.'});
  for (const p of [...market.s.payouts.values()].filter(p => p.asset_id === 'AST-000003' && p.status === 'SENT_AWAITING_ARRIVAL')) ex('u-coop-admin', 'RETURN_PAYOUT', {payout_id: p.payout_id, reason: 'Benchmark recall before the delisting.'});
  ex(RELAY_ACTOR, 'INGEST_IMPACT_EVENT', {body: {event_id: 'bench-rights-1', source: 'nftm-synthetic-registry', sequence: 1, type: 'OWNERSHIP_VERIFICATION_EXPIRED', reason: 'benchmark', subject: {asset_ids: ['AST-000003']}}});
  const rq = [...market.s.reverifications.values()].find(x => x.status === 'OPEN' && x.asset_id === 'AST-000003');
  ex('u-risk', 'DECIDE_REVERIFICATION', {request_id: rq.request_id, decision: 'DELIST', reason: 'Benchmark delisting of the synthetic asset.'});
  const run3 = [...market.s.runs.values()].find(x => x.asset_id === 'AST-000003');
  const [adjust_ms, adj] = time(() => ex('u-coop-admin', 'ADJUST_DISTRIBUTION', {run_id: run3.run_id, kind: 'DELIST_REVERSAL', reason: 'Benchmark delisting adjustment of the run.'}));
  gate('delisting adjustment reversed every unpaid allocation', adj.adjustment.original_allocation_ids.length === run3.allocation_ids.length && run3.allocation_ids.length === n, adj.adjustment.original_allocation_ids.length);
  // Concurrent HTTP: statements, prepare and execute in parallel; then invariants.
  const app = createMarketApp({market, bundle: fixtures.bundle, internalSecret: randomBytes(32).toString('hex'), clock, rateLimit: {capacity: 100000, refill_per_sec: 100000}});
  await new Promise(res => app.server.listen(0, '127.0.0.1', res));
  const port = app.server.address().port;
  const req2 = (method, path, body, token, key) => new Promise(res => {
    const text = body ? JSON.stringify(body) : null;
    const h = Object.assign({host: '127.0.0.1:' + port}, text ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(text)} : {}, token ? {authorization: 'Bearer ' + token} : {}, key ? {'idempotency-key': key} : {});
    const q = http.request({host: '127.0.0.1', port, method, path, headers: h, agent: false}, rs => { const c = []; rs.on('data', d => c.push(d)); rs.on('end', () => res({status: rs.statusCode, body: Buffer.concat(c).toString()})); });
    q.on('error', e => res({status: 0, error: String(e)})); if (text) q.write(text); q.end();
  });
  const login = async u => JSON.parse((await req2('POST', '/api/v1/session/demo-login', {user_id: u})).body).token;
  const [coopTok, riskTok] = [await login('u-coop-admin'), await login('u-risk')];
  ex('u-buyer-trade', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPYC', price: '2100', quantity: '5'});
  const t0 = process.hrtime.bigint(), calls = [];
  for (let i = 0; i < 20; i++) calls.push(req2('GET', '/api/v1/distribution/producers/' + refs[i % refs.length] + '/statement', null, coopTok));
  for (let i = 0; i < 5; i++) calls.push(req2('POST', '/api/v1/distribution/payouts/prepare', {}, coopTok, 'bench-prep-' + (i % 2)));     // two keys, resent
  for (let i = 0; i < 5; i++) calls.push(req2('POST', '/api/v1/distribution/payouts/execute-due', {}, coopTok, 'bench-exec-' + i));
  calls.push(req2('GET', '/api/v1/risk/frozen-allocations', null, riskTok));
  const results = await Promise.all(calls);
  const concurrent_ms = Number(process.hrtime.bigint() - t0) / 1e6;
  gate('concurrent requests all answered 200', results.every(x => x.status === 200), results.filter(x => x.status !== 200).map(x => x.status));
  await new Promise(res => app.server.close(res));
  const [invariants_ms, inv] = time(() => market.invariants());
  gate('invariants', inv.ok, inv.problems.slice(0, 5));
  const before = hashObject(JSON.parse(JSON.stringify({b: [...market.s.ledger.balances], a: [...market.s.allocations], p: [...market.s.payouts], r: [...market.s.runs], h: market.s.audit.head}, (kk, v) => typeof v === 'bigint' ? v.toString() : v)));
  const records = journal.count;
  journal.close();
  const bytes = statSync(join(dir, 'journal.jsonl')).size;
  if (global.gc) global.gc();
  const heap_mb = process.memoryUsage().heapUsed / 2 ** 20;
  const j2 = new FileJournal(dir);
  const [replay_ms, m2] = time(() => new MarketService({tenants: TENANTS, journal: j2, clock}));
  const after = hashObject(JSON.parse(JSON.stringify({b: [...m2.s.ledger.balances], a: [...m2.s.allocations], p: [...m2.s.payouts], r: [...m2.s.runs], h: m2.s.audit.head}, (kk, v) => typeof v === 'bigint' ? v.toString() : v)));
  gate('replay reproduces the state', before === after);
  j2.close();
  process.stdout.write(JSON.stringify({metrics: {register_producers_ms: register_ms, compute_ms: median(cs), compute_p95_ms: p95(cs), settle_and_distribute_ms: median(settle), trade_without_policy_ms: baseline_ms,
    revocation_freeze_ms: freeze_ms, affected_producers_ms: affected_ms, statement_ms, resume_unfreeze_ms: resume_ms, prepare_payouts_ms: prepare_ms, execute_payouts_ms: execute_ms,
    delist_adjustment_ms: adjust_ms, concurrent_http_ms: concurrent_ms, invariants_ms, replay_ms, heap_mb, journal_mb: bytes / 2 ** 20, journal_records: records, allocations: market.s.allocations.size},
    compute_repetitions: reps, gates}) + '\n');
}
