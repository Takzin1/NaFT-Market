#!/usr/bin/env node
/**
 * P81 research benchmarks A–D.
 *
 *   node scripts/bench/run-benchmarks.mjs [--quick] [--naft ../NaFT] [--out reports/benchmarks/p81-benchmarks.json]
 *
 * A  market engine: registration, listing, matching + simulated settlement, book depth, cancels, quotes
 * B  methodology change: full re-verification vs NaFT dependency-based selective re-verification
 * C  evidence revocation event -> suspension -> first refused order (HTTP, HMAC-signed)
 * D  concurrent HTTP orders: conservation, double sale, ledger and audit integrity
 *
 * Every scenario checks invariants before reporting time. Synthetic data only; single
 * process; numbers depend on the machine and are not production throughput claims.
 */
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir, cpus, totalmem} from 'node:os';
import {join, resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import http from 'node:http';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal, FileJournal} from '../../packages/market-core/journal.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, actorOf, RELAY_ACTOR} from '../../apps/market-api/sandbox-config.mjs';
import {readBundle, readPinsFile, toImpactEvent} from '../../adapters/naft-core/evidence-bundle.mjs';
import {signEvent} from '../../packages/risk-engine/risk.mjs';
import {syntheticReceipts} from './synthetic-receipts.mjs';

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const QUICK = args.includes('--quick'), NAFT = resolve(opt('--naft', '../NaFT')), OUT = opt('--out', QUICK ? null : 'reports/benchmarks/p81-benchmarks.json');
const A = {admin: actorOf('u-admin'), seller: actorOf('u-seller-farm'), buyer: actorOf('u-buyer-food'), buyer2: actorOf('u-buyer-trade'), risk: actorOf('u-risk')};
let k = 0;
const key = () => 'bench-' + String(++k).padStart(10, '0');
const ms = t0 => Number(process.hrtime.bigint() - t0) / 1e6;
const stats = xs => { const s = xs.slice().sort((a, b) => a - b), q = p => s[Math.min(s.length - 1, Math.floor(p * s.length))]; return {n: s.length, median_ms: +q(0.5).toFixed(4), p95_ms: +q(0.95).toFixed(4), max_ms: +s[s.length - 1].toFixed(4)}; };
const must = (ok, label) => { if (!ok) throw new Error('BENCHMARK_CHECK_FAILED:' + label); };
const fixtures = loadNaftFixtures();

function marketWith(journal) {
  const m = new MarketService({tenants: TENANTS, journal});
  seedSandbox(m, {level: 'base', fixtures});
  for (const t of ['T-FOOD', 'T-TRADE']) m.execute(A.admin, {type: 'MINT_SIM_FUNDS', payload: {tenant_id: t, currency: 'SIM-USDC', amount: '100000000'}, idempotency_key: key()});
  return m;
}
function registerReceiptAssets(m, n) {
  const receipts = syntheticReceipts(n);
  m.execute(A.admin, {type: 'PIN_EVIDENCE', payload: {pins: receipts.map(r => ({kind: 'NAFT_BLUECARBON_RECEIPT', package_hash: r.receipt_hash, source_repository: r.source_repository}))}, idempotency_key: key()});
  for (const r of receipts) m.execute(A.seller, {type: 'IMPORT_EVIDENCE', payload: {kind: 'NAFT_BLUECARBON_RECEIPT', receipt: r}, idempotency_key: key()});
  const ids = [];
  let i = 0;
  for (const r of receipts) for (const c of r.claims) {
    i++;
    ids.push(m.execute(A.seller, {type: 'REGISTER_ASSET', payload: {category: 'BLUE_CARBON', title: 'Bench lot ' + i, quantity: '10', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: 'bench', vintage: 2026,
      project_id: 'PRJ-BENCH', registry_serial: 'SYN-BENCH-' + i, divisible: true, evidence: {kind: 'NAFT_BLUECARBON_RECEIPT', package_hash: r.receipt_hash, research_claim_id: c.claim_id}}, idempotency_key: key()}).asset.asset_id);
  }
  return {ids, receipts};
}
function timedEach(label, items, fn) { const lat = [], t0 = process.hrtime.bigint(); for (const x of items) { const t = process.hrtime.bigint(); fn(x); lat.push(ms(t)); } const total = ms(t0); return {phase: label, operations: items.length, total_ms: +total.toFixed(2), ops_per_sec: +(items.length / (total / 1000)).toFixed(1), latency: stats(lat)}; }

// ---------------------------------------------------------------- A
function benchmarkA(n, journalKind) {
  const dir = journalKind === 'file' ? mkdtempSync(join(tmpdir(), 'nftm-benchA-')) : null;
  const journal = journalKind === 'file' ? new FileJournal(dir) : new MemoryJournal();
  try {
    const m = marketWith(journal);
    const tReg = process.hrtime.bigint();
    const {ids} = registerReceiptAssets(m, n);
    const registration = {phase: 'import receipts + register assets', operations: n, total_ms: +ms(tReg).toFixed(2)};
    const ex = (actor, type, payload) => m.execute(actor, {type, payload, idempotency_key: key()});
    const listing = timedEach('sell orders (one per asset)', ids, id => ex(A.seller, 'PLACE_ORDER', {asset_id: id, side: 'SELL', currency: 'SIM-USDC', price: '12.5', quantity: '10'}));
    const matching = timedEach('crossing buy orders: match + simulated settlement', ids, id => must(ex(A.buyer, 'PLACE_ORDER', {asset_id: id, side: 'BUY', currency: 'SIM-USDC', price: '13', quantity: '10'}).trades.length === 1, 'fill'));
    const depthAsset = ids[0], resting = [];
    const depth = timedEach('non-crossing bids on one book (depth n)', ids, (_, i) => resting.push(ex(A.buyer2, 'PLACE_ORDER', {asset_id: depthAsset, side: 'BUY', currency: 'SIM-USDC', price: (1 + (resting.length % 900) / 100).toFixed(2), quantity: '1'}).order.order_id));
    const quotes = timedEach('quotes against the deep book', ids.slice(0, Math.min(100, n)), () => ex(A.buyer, 'REQUEST_QUOTE', {asset_id: depthAsset, side: 'SELL', currency: 'SIM-USDC', quantity: '5'}));
    const cancels = timedEach('cancels of resting bids', resting, id => ex(A.buyer2, 'CANCEL_ORDER', {order_id: id}));
    const inv = m.invariants();
    must(inv.ok, 'invariants A');
    must(m.s.trades.size === n, 'trade count');
    return {n_assets: n, n_orders: n * 3, journal: journalKind, phases: [registration, listing, matching, depth, quotes, cancels], trades: n, invariants_ok: inv.ok, audit_entries: m.s.audit.entries.length,
      heap_used_mb: +(process.memoryUsage().heapUsed / 1048576).toFixed(1)};
  } finally { journal.close(); if (dir) rmSync(dir, {recursive: true, force: true}); }
}

// ---------------------------------------------------------------- B
function naftBundle(n) {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-benchB-')), out = join(dir, 'bundle.json'), pins = join(dir, 'pins.json');
  const t0 = process.hrtime.bigint();
  execFileSync(process.execPath, ['scripts/export-market-evidence.mjs', '--claims', String(n), '--out', out, '--pins', pins], {cwd: NAFT, stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1 << 26});
  const exportMs = ms(t0);
  const bundle = readBundle(JSON.parse(readFileSync(out, 'utf8'))), pinList = readPinsFile(JSON.parse(readFileSync(pins, 'utf8')));
  rmSync(dir, {recursive: true, force: true});
  // The sandbox seeds pins from fixtures exported at one NaFT commit. A pin is bound to its source commit, so an export
  // from any other commit is refused by PIN_EVIDENCE (PIN_CONFLICT). Name the cause instead of failing deep inside.
  if (bundle.source_commit !== fixtures.bundle.source_commit) throw new Error('BENCHMARK_B_NAFT_COMMIT_MISMATCH: ' + NAFT + ' is at ' + bundle.source_commit + '; the fixtures are pinned to ' + fixtures.bundle.source_commit + '. Pass --naft <checkout at that commit> (git worktree add --detach <dir> ' + fixtures.bundle.source_commit + ').');
  return {bundle, pins: pinList, export_ms: exportMs};
}
function naftSideTiming(n) {
  const out = execFileSync(process.execPath, [new URL('./naft-side-timing.cjs', import.meta.url).pathname, NAFT, String(n)], {encoding: 'utf8'});
  return JSON.parse(out);
}
function benchmarkB(n) {
  const {bundle, pins, export_ms} = naftBundle(n);
  const methodEvent = bundle.impact_events.find(e => e.type === 'METHODOLOGY_CHANGED');
  function prepared() {
    const m = marketWith(new MemoryJournal());
    m.execute(A.admin, {type: 'PIN_EVIDENCE', payload: {pins}, idempotency_key: key()});
    for (const p of bundle.packages) m.execute(A.seller, {type: 'IMPORT_EVIDENCE', payload: {kind: 'NAFT_COMPILER_PACKAGE', envelope: p.envelope, source_repository: bundle.source_repository, source_commit: bundle.source_commit}, idempotency_key: key()});
    bundle.packages.forEach((p, i) => m.execute(A.seller, {type: 'REGISTER_ASSET', payload: {category: 'RICE_METHANE', title: 'Bench B ' + i, quantity: '10', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: 'bench', vintage: 2026,
      project_id: 'PRJ-BENCH-B', registry_serial: 'SYN-BB-' + i, divisible: true, evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: p.envelope.package_hash, research_claim_id: p.claim_id}}, idempotency_key: key()}));
    return m;
  }
  function run(mode) {
    const m = prepared();
    let body = toImpactEvent(methodEvent, {source_commit: bundle.source_commit, sequence: 1});
    if (mode === 'FULL') body = {event_id: body.event_id, source: body.source, sequence: 1, type: body.type, reason: 'full re-verification baseline: no per-claim analysis', subject: {methodology_key: 'NAFT-SYNTHETIC@1'}};
    const t0 = process.hrtime.bigint();
    const r = m.execute(RELAY_ACTOR, {type: 'INGEST_IMPACT_EVENT', payload: {body}, idempotency_key: key()});
    const eventMs = ms(t0);
    const reqs = () => m.reverifications().filter(x => x.status === 'OPEN');
    const humanBefore = reqs().filter(x => x.requires_human).length;
    const methodSuccessors = bundle.successors.filter(s => s.methodology_key === 'NAFT-SYNTHETIC@2');
    const t1 = process.hrtime.bigint();
    for (const s of methodSuccessors) m.execute(A.seller, {type: 'IMPORT_EVIDENCE', payload: {kind: 'NAFT_COMPILER_PACKAGE', envelope: s.envelope, source_repository: bundle.source_repository, source_commit: bundle.source_commit}, idempotency_key: key()});
    const successorMs = ms(t1);
    const open = reqs(), resumed = m.listAssets().filter(a => a.market_status === 'LISTABLE').length;
    must(m.invariants().ok, 'invariants B');
    return {mode, event_processing_ms: +eventMs.toFixed(2), suspended_assets: r.affected_assets.length, human_reviews_required: humanBefore,
      successor_import_ms: +successorMs.toFixed(2), auto_resumed_after_successor_import: resumed, still_open_requests: open.length,
      open_requests_with_unmet_preconditions: open.filter(x => x.unmet_preconditions.length).length};
  }
  const selective = run('SELECTIVE'), full = run('FULL');
  must(selective.suspended_assets === full.suspended_assets, 'both modes suspend the same assets');
  return {n_claims: n, naft_export_ms: +export_ms.toFixed(1), naft_side: naftSideTiming(n), selective, full,
    classification: methodEvent.claims.reduce((acc, c) => { acc[c.classification] = (acc[c.classification] || 0) + 1; return acc; }, {})};
}

// ---------------------------------------------------------------- C and D (HTTP)
async function withServer(m, fn) {
  const secret = randomBytes(32).toString('hex');
  const app = createMarketApp({market: m, bundle: fixtures.bundle, internalSecret: secret, rateLimit: {capacity: 1e9, refill_per_sec: 1e9}});
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port, agent = new http.Agent({keepAlive: true, maxSockets: 64});
  const req = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const r = http.request({host: '127.0.0.1', port, method, path, agent, headers: Object.assign({host: '127.0.0.1:' + port}, text ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(text)} : {}, headers)}, res => {
      const c = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({status: res.statusCode, json: JSON.parse(Buffer.concat(c).toString('utf8') || 'null')}));
    });
    r.on('error', reject); if (text) r.write(text); r.end();
  });
  const login = async u => (await req('POST', '/api/v1/session/demo-login', {user_id: u})).json.token;
  try { return await fn({req, login, secret}); } finally { agent.destroy(); await new Promise(r => app.server.close(r)); }
}
async function benchmarkC(nAssets, events) {
  const m = marketWith(new MemoryJournal());
  const {ids, receipts} = registerReceiptAssets(m, nAssets);
  for (const id of ids) m.execute(A.seller, {type: 'PLACE_ORDER', payload: {asset_id: id, side: 'SELL', currency: 'SIM-USDC', price: '12.5', quantity: '5'}, idempotency_key: key()});
  const claims = receipts.flatMap(r => r.claims.map(c => c.claim_id));
  return withServer(m, async ({req, login, secret}) => {
    const buyer = await login('u-buyer-food');
    const toSuspended = [], toRefusal = [], inProcess = [];
    for (let i = 0; i < events; i++) {
      const claim = claims[i], asset = ids[i];
      const body = {event_id: 'bench-c-' + i, source: 'bench-registry', sequence: i + 1, type: 'EVIDENCE_REVOKED', reason: 'benchmark C', subject: {claim_ids: [claim]}};
      const ts = Date.now(), t0 = process.hrtime.bigint();
      const r = await req('POST', '/api/v1/internal/impact-events', body, {'x-nftm-timestamp': String(ts), 'x-nftm-signature': signEvent(secret, ts, body)});
      toSuspended.push(ms(t0));
      must(r.status === 200 && r.json.result.affected_assets.includes(asset), 'suspended ' + asset);
      const o = await req('POST', '/api/v1/orders', {asset_id: asset, side: 'BUY', currency: 'SIM-USDC', price: '13', quantity: '5'}, {authorization: 'Bearer ' + buyer, 'idempotency-key': key()});
      toRefusal.push(ms(t0));
      must(o.json.error && o.json.error.code === 'ASSET_NOT_TRADABLE', 'refused after suspension');
    }
    // In-process (no HTTP): event application only.
    for (let i = events; i < events * 2; i++) {
      const body = {event_id: 'bench-c-' + i, source: 'bench-registry', sequence: i + 1, type: 'EVIDENCE_REVOKED', reason: 'benchmark C in-process', subject: {claim_ids: [claims[i]]}};
      const t0 = process.hrtime.bigint();
      m.execute(RELAY_ACTOR, {type: 'INGEST_IMPACT_EVENT', payload: {body}, idempotency_key: key()});
      inProcess.push(ms(t0));
    }
    must(m.invariants().ok, 'invariants C');
    return {n_assets: nAssets, resting_orders: nAssets, events, http_event_to_suspended_response: stats(toSuspended), http_event_to_first_refused_order: stats(toRefusal), in_process_event_apply: stats(inProcess),
      note: 'Each event revokes one claim among n_assets; time includes HMAC verification, impact resolution, order cancellation, reservation release, audit and journal (memory).'};
  });
}
async function benchmarkD(requests) {
  const m = marketWith(new MemoryJournal());
  const {ids} = registerReceiptAssets(m, 20);
  const serial = [];
  ids.forEach((id, i) => m.execute(A.seller, {type: 'PLACE_ORDER', payload: {asset_id: id, side: 'SELL', currency: 'SIM-USDC', price: String(12 + (i % 3)), quantity: i < 10 ? '10' : '4'}, idempotency_key: key()}));
  return withServer(m, async ({req, login}) => {
    const tokens = await Promise.all(['u-buyer-food', 'u-buyer-trade', 'u-seller-farm'].map(login));
    let s = 7;
    const rnd = n => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 16) % n; };
    const jobs = [];
    for (let i = 0; i < requests; i++) {
      const who = rnd(3), asset = ids[rnd(ids.length)], side = who === 2 ? 'SELL' : rnd(4) === 0 ? 'SELL' : 'BUY';
      jobs.push(req('POST', '/api/v1/orders', {asset_id: asset, side, currency: 'SIM-USDC', price: String(11 + rnd(4)), quantity: String(1 + rnd(4))}, {authorization: 'Bearer ' + tokens[who], 'idempotency-key': key()}));
    }
    const t0 = process.hrtime.bigint(), res = await Promise.all(jobs), total = ms(t0);
    const ok = res.filter(r => r.status === 200).length, refused = res.length - ok;
    const inv = m.invariants();
    must(inv.ok, 'invariants D');
    // Per asset: units delivered to buyers never exceed the lot.
    for (const id of ids) {
      let held = 0n;
      for (const [k2, v] of m.s.ledger.balances) if (k2.endsWith('|ASSET:' + id) && !k2.startsWith('REGISTRY-ISSUER')) held += v;
      must(held === 10n, 'supply of ' + id);
    }
    void serial;
    return {requests, concurrent: true, accepted: ok, refused, trades: m.s.trades.size, total_ms: +total.toFixed(1), requests_per_sec: +(requests / (total / 1000)).toFixed(1),
      ledger_balanced: inv.ledger.balanced, supply_conserved: true, audit_chain: inv.audit.status, negative_balances: inv.ledger.negatives.length,
      note: 'Commands are serialised inside one Node.js process; concurrency here is many simultaneous HTTP connections, not parallel writers.'};
  });
}

// ---------------------------------------------------------------- run
const sizesA = QUICK ? [100] : [100, 1000, 10000], sizesB = QUICK ? [40] : [100, 1000], naftAvailable = existsSync(join(NAFT, 'scripts/export-market-evidence.mjs'));
const result = {schema: 'nftm-p81-benchmarks/1', mode: QUICK ? 'quick' : 'full', generated_at: new Date().toISOString(),
  environment: {node: process.version, platform: process.platform, arch: process.arch, cpu: (cpus()[0] || {}).model || 'unknown', logical_cpus: cpus().length, total_memory_gb: +(totalmem() / 1073741824).toFixed(1)},
  data: 'Synthetic only. A/C/D use generated receipts in the published naft-edition-bridge-receipt/1 schema; B uses bundles exported by NaFT Core scripts/export-market-evidence.mjs.',
  A: [], B: [], C: null, D: []};
for (const n of sizesA) { result.A.push(benchmarkA(n, 'memory')); console.error('A memory', n, 'done'); }
for (const n of QUICK ? [] : [100, 1000]) { result.A.push(benchmarkA(n, 'file')); console.error('A file', n, 'done'); }
if (naftAvailable) for (const n of sizesB) { result.B.push(benchmarkB(n)); console.error('B', n, 'done'); }
else result.B = {skipped: true, reason: 'NaFT checkout not found at ' + NAFT + ' (pass --naft <path>)'};
result.C = await benchmarkC(QUICK ? 100 : 1000, QUICK ? 10 : 100); console.error('C done');
for (const n of QUICK ? [200] : [200, 1000, 5000]) { result.D.push(await benchmarkD(n)); console.error('D', n, 'done'); }
result.limitations = ['Single process and single machine; no GC control; no confidence intervals beyond percentiles of one run.', 'Memory journal unless stated; the file journal fsyncs every command.',
  'Synthetic assets with small payloads; real evidence packages, networks and storage are slower.', 'Not a production throughput, latency, cost or capacity claim.'];
if (OUT) { mkdirSync(join(OUT, '..'), {recursive: true}); writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n'); console.error('written ' + OUT); }
else console.log(JSON.stringify({mode: result.mode, A: result.A.length, B: Array.isArray(result.B) ? result.B.length : 'skipped', C: !!result.C, D: result.D.length, checks: 'PASS'}));
