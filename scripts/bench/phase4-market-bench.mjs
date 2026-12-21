#!/usr/bin/env node
/**
 * Phase IV environmental value: latency (P50/P95/P99), throughput and heap of the market path of synthetic credits.
 *
 * Sections
 *   quantify       quantify() of each synthetic fixture activity, one row per methodology pack (no MarketService);
 *   rights_path    the rights commands of one credit through MarketService.execute, from SUBMIT_CREDIT_EVIDENCE to the
 *                  mock registry confirmation, for many credits in one environment, with the MemoryJournal and with
 *                  the FileJournal (fsync on every command); RECONCILE_CREDIT_REGISTRY at growing statement sizes;
 *   list           LIST of an issued credit on a synthetic asset (five assets per seeded environment);
 *   package        building, signing and verifying the credit verification package v2 in process, and the offline
 *                  command-line verifier as a separate process (wall-clock, including Node start-up);
 *   simulation     simulate() and evidenceQualityExperiment() with the arguments of the public research route, at the
 *                  500-tick cap of the comparison and at 2000 ticks;
 *   http           the same reads through the real HTTP server on the loopback interface, one client, sequential.
 *
 * Scope of the numbers. One Node process (plus child processes for the command-line rows), synthetic activities and
 * documents, the in-process mock credit registry, wall-clock time from performance.now(). No network beyond loopback,
 * no real registry, no chain. A throughput figure is 1000 / median latency of sequential calls, not a load test. P99
 * of a small sample is close to its maximum.
 *
 *   node --expose-gc scripts/bench/phase4-market-bench.mjs [--quick] [--out reports/benchmarks/phase4-market-benchmarks.json]
 */
import {performance} from 'node:perf_hooks';
import {cpus, platform, arch, release, tmpdir, totalmem} from 'node:os';
import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {generateKeyPairSync, randomBytes} from 'node:crypto';
import http from 'node:http';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal, MemoryJournal} from '../../packages/market-core/journal.mjs';
import {loadMethodologyRegistry} from '../../packages/quantification-engine/packs.mjs';
import {quantify} from '../../packages/quantification-engine/quantify.mjs';
import {syntheticProgram} from '../../packages/evidence-graph/synthetic-program.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {signCreditPackage, keyIdOf, publicKeyOf} from '../../packages/buyer-verification/credit-package.mjs';
import {verifyCreditPackage} from '../../tools/credit-verifier/verify-credit-package.mjs';
import {simulate, evidenceQualityExperiment} from '../../packages/market-simulation/simulation.mjs';
import {createMockCreditRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, RELAY_ACTOR, actorOf, loadNaftFixtures, loadResearchSummary, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';

const quick = process.argv.includes('--quick');
const arg = name => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const out = arg('--out');
const N = quick
  ? {quantify: 200, credits: 40, file_credits: 10, reconcile_every: 10, list_envs: 1, packages: 10, package_reps: 2, cli: 3, sim: 5, compare: 2, http: 30, http_sim: 5, http_compare: 2}
  : {quantify: 2000, credits: 400, file_credits: 40, reconcile_every: 50, list_envs: 10, packages: 50, package_reps: 4, cli: 10, sim: 30, compare: 10, http: 300, http_sim: 30, http_compare: 10};
const SEED = 7, T0 = Date.parse('2026-12-01T00:00:00Z');
const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY';
const REASON = 'Synthetic sandbox decision recorded for the benchmark run.';
const VERIFIER = fileURLToPath(new URL('../../tools/credit-verifier/verify-credit-package.mjs', import.meta.url));
const FIXTURE_ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const FIXTURE_DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const A = {seller: actorOf('u-seller-farm'), buyer: actorOf('u-buyer-food'), risk: actorOf('u-risk'), admin: actorOf('u-admin')};
const registry = loadMethodologyRegistry();
const fixtures = loadNaftFixtures();
const gc = typeof globalThis.gc === 'function' ? globalThis.gc : null;
const signer = generateKeyPairSync('ed25519').privateKey;
const TRUSTED = {[keyIdOf(publicKeyOf(signer))]: publicKeyOf(signer)};

const stats = list => {
  const s = [...list].sort((a, b) => a - b), q = p => Number(s[Math.max(0, Math.ceil(p * s.length) - 1)].toFixed(4));
  return {samples: s.length, p50_ms: q(0.5), p95_ms: q(0.95), p99_ms: q(0.99), max_ms: Number(s.at(-1).toFixed(4))};
};
const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const perSecond = list => Number((1000 / median(list)).toFixed(1));
const heap = () => { if (gc) { gc(); gc(); } return process.memoryUsage().heapUsed; };
const dirBytes = dir => readdirSync(dir).reduce((sum, n) => sum + statSync(join(dir, n)).size, 0);
const codeOf = e => (e && e.code) || (e && e.message) || String(e);

/** P50 of the first and the last quarter of a series, to show whether a step slows down as the environment grows. */
const drift = list => {
  const k = Math.max(1, Math.floor(list.length / 4));
  return {first_quarter_p50_ms: Number(median(list.slice(0, k)).toFixed(4)), last_quarter_p50_ms: Number(median(list.slice(-k)).toFixed(4))};
};

async function environment({journal = new MemoryJournal(), tag}) {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal, clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'bench-' + tag + '-' + String(++n).padStart(7, '0')});
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  return {market, clock, ex, mock, relay};
}

// -- quantify per methodology pack ------------------------------------------------------------------------------
function quantifySection() {
  const rows = [];
  for (const a of FIXTURE_ACTIVITIES) {
    const docs = FIXTURE_DOCS.filter(d => d.activity_id === a.activity_id);
    const activity = {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring,
      evidence: docs.map(d => ({evidence_id: d.evidence_id, type: d.type, sha256: hashObject(d)}))};
    const entry = registry.get(a.methodology.methodology_id, a.methodology.methodology_version);
    let q = null;
    for (let i = 0; i < 50; i++) q = quantify(registry, a.methodology, activity);
    const times = [];
    for (let i = 0; i < N.quantify; i++) { const t = performance.now(); q = quantify(registry, a.methodology, activity); times.push(performance.now() - t); }
    rows.push({activity_id: a.activity_id, methodology: a.methodology.methodology_id + '@' + a.methodology.methodology_version, provenance: entry.pack.provenance,
      pack_status: entry.pack.status, formulas: Object.keys(entry.pack.formulas || {}).length, parameters: Object.keys(entry.pack.parameters || {}).length,
      documents: docs.length, result_status: q.status, ...stats(times), calls_per_second: perSecond(times)});
  }
  return rows;
}

// -- rights path ------------------------------------------------------------------------------------------------
const STEPS = ['submit', 'quantify', 'request_verification', 'verify', 'request_issuance', 'registry_confirmation'];

/** Activities of a synthetic program whose quantification computes (each has a synthetic verification). */
function computedActivities(count, seed) {
  const program = syntheticProgram({registry, activities: Math.ceil(count * 1.5) + 10, seed});
  const ok = new Set(program.verifications.map(v => v.activity_id));
  const docs = new Map();
  for (const d of program.evidence) { if (!docs.has(d.activity_id)) docs.set(d.activity_id, []); docs.get(d.activity_id).push(d); }
  const list = program.activities.filter(a => ok.has(a.activity_id)).slice(0, count).map(a => ({activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}, documents: docs.get(a.activity_id)}));
  if (list.length < count) throw new Error('synthetic program too small');
  return list;
}

/** One credit from submission to the mock registry confirmation. requested: the declared quantity, or null for the research estimate. */
function issueOne(env, item, steps, requested = null) {
  const timed = (name, fn) => { const t = performance.now(); try { return fn(); } finally { if (steps) steps[name].push(performance.now() - t); } };
  const cid = timed('submit', () => env.ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', item)).subject;
  timed('quantify', () => env.ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'QUANTIFY'}));
  timed('request_verification', () => env.ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'REQUEST_VERIFICATION'}));
  const q = env.market.s.credits.get(cid).quantification;
  timed('verify', () => env.ex(A.risk, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition: 'VERIFY', reason: REASON,
    evidence: {statement_sha256: hashObject({synthetic_statement: cid}), attested_result_hash: q.result_hash}}));
  timed('request_issuance', () => env.ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'REQUEST_ISSUANCE', evidence: {registry_id: MOCK, requested_quantity: requested || q.quantity}}));
  const step = timed('registry_confirmation', () => env.relay.step());
  if (step.delivered.length !== 1) throw new Error('registry confirmation missing for ' + cid);
  const state = env.market.s.credits.get(cid).state;
  if (state !== 'ISSUED') throw new Error('credit ' + cid + ' is ' + state);
  return cid;
}

async function rightsSection({journalKind, credits}) {
  const directory = journalKind === 'FileJournal' ? mkdtempSync(join(tmpdir(), 'nftm-market-bench-')) : null;
  const journal = directory ? new FileJournal(directory) : new MemoryJournal();
  try {
    const items = computedActivities(credits, SEED);
    const h0 = heap();
    const env = await environment({journal, tag: journalKind});
    const seededHeap = heap() - h0, linesBefore = env.market.journal.count, bytesBefore = directory ? dirBytes(directory) : null;
    const steps = Object.fromEntries(STEPS.map(s => [s, []])), endToEnd = [], reconcile = [], issued = [];
    let refused = 0;
    const errors = {};
    for (let i = 0; i < items.length; i++) {
      const t = performance.now();
      try { issued.push(issueOne(env, items[i], steps)); endToEnd.push(performance.now() - t); }
      catch (e) { refused++; errors[codeOf(e)] = (errors[codeOf(e)] || 0) + 1; }
      if ((i + 1) % N.reconcile_every === 0) {
        const statement = env.mock.statement(env.clock.now);
        const t1 = performance.now();
        const r = env.ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement}).reconciliation;
        reconcile.push({credits_in_environment: i + 1, statement_entries: statement.entries.length, ms: Number((performance.now() - t1).toFixed(4)), credits_checked: r.credits_checked, matched: r.matched, findings: r.findings.length});
      }
    }
    const heapAfter = heap() - h0;
    const commands = env.market.journal.count - linesBefore;
    const rows = STEPS.map(s => ({step: s, ...stats(steps[s]), ...drift(steps[s]), commands_per_second: perSecond(steps[s])}));
    rows.push({step: 'end_to_end_submit_to_issued', ...stats(endToEnd), ...drift(endToEnd), credits_per_second: perSecond(endToEnd)});
    return {result: {journal: journalKind === 'FileJournal' ? 'FileJournal (fsync on every command)' : 'MemoryJournal', credits_attempted: items.length, credits_issued: issued.length,
      refused, errors, journal_lines_per_credit: Number((commands / items.length).toFixed(2)),
      journal_bytes_per_credit: directory ? Math.round((dirBytes(directory) - bytesBefore) / items.length) : null,
      heap_bytes_seeded_environment: gc ? seededHeap : null, heap_bytes_per_issued_credit: gc && issued.length ? Math.round((heapAfter - seededHeap) / issued.length) : null,
      steps: rows, reconcile}, env, issued};
  } finally {
    if (directory) { journal.close(); rmSync(directory, {recursive: true, force: true}); }
  }
}

// -- LIST on synthetic assets -----------------------------------------------------------------------------------
async function listSection() {
  const times = [], refusals = {};
  let listed = 0, traded = null;
  for (let e = 0; e < N.list_envs; e++) {
    const env = await environment({tag: 'list' + e});
    const items = computedActivities(5, SEED + 100 + e);
    const assets = [...env.market.s.assets.values()].filter(a => a.owner_tenant === A.seller.tenant_id).slice(0, 5);
    for (let i = 0; i < assets.length; i++) {
      // The registrant declares the asset quantity for issuance; above the research estimate the record gets a review flag.
      const cid = issueOne(env, items[i], null, assets[i].quantity_total);
      // LIST needs a reconciliation after the issuance (REGISTRY_RECONCILED); it is not part of the timed row.
      env.ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: env.mock.statement(env.clock.now)});
      const t = performance.now();
      try { env.ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'LIST', evidence: {asset_id: assets[i].asset_id}}); times.push(performance.now() - t); listed++; }
      catch (err) { const k = assets[i].asset_id + ':' + codeOf(err) + (err.details ? ':' + [].concat(err.details).join(',') : ''); refusals[k] = (refusals[k] || 0) + 1; }
    }
    if (e === 0) {
      // One trade on the linked asset, so that the package section also measures a package with a trade.
      const link = [...env.market.s.credits.values()].find(c => c.state === 'LISTED' && c.asset_link && c.asset_link.asset_id === 'AST-000004');
      if (link) {
        const r = env.ex(A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '5'});
        traded = {env, cid: link.credit_id, trades: (r.trades || []).length};
      }
    }
  }
  return {result: {environments: N.list_envs, listed, refusals, ...(times.length ? {...stats(times), commands_per_second: perSecond(times)} : {})}, traded};
}

// -- credit verification package --------------------------------------------------------------------------------
function packageRows(env, ids, label, reps = N.package_reps) {
  const build = [], sign = [], verify = [], sizes = [], verdicts = {}, warnings = {};
  for (let r = 0; r < reps; r++) for (const cid of ids) {
    let t = performance.now();
    const unsigned = env.market.creditVerificationPackage(cid, A.risk, {createdAtMs: env.clock.now});
    build.push(performance.now() - t);
    t = performance.now();
    const pkg = signCreditPackage(unsigned, {privateKey: signer, signedAtMs: env.clock.now});
    sign.push(performance.now() - t);
    t = performance.now();
    const report = verifyCreditPackage(pkg, {trustedKeys: TRUSTED});
    verify.push(performance.now() - t);
    if (r === 0) {
      sizes.push(Buffer.byteLength(JSON.stringify(pkg)));
      verdicts[report.verdict] = (verdicts[report.verdict] || 0) + 1;
      for (const c of report.checks) if (c.status !== 'PASS') { const k = c.status + ' ' + c.check + (c.code ? ':' + c.code : ''); warnings[k] = (warnings[k] || 0) + 1; }
    }
  }
  return {credits: label, packages: ids.length, repetitions: reps, verdicts, checks_not_pass: warnings, json_bytes_median: median(sizes), json_bytes_max: Math.max(...sizes),
    build: {...stats(build), per_second: perSecond(build)}, sign: {...stats(sign), per_second: perSecond(sign)}, verify_in_process: {...stats(verify), per_second: perSecond(verify)}};
}

function cliRows(env, cid) {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-market-bench-cli-'));
  try {
    const pkgFile = join(dir, 'package.json'), keysFile = join(dir, 'keys.json');
    writeFileSync(pkgFile, JSON.stringify(signCreditPackage(env.market.creditVerificationPackage(cid, A.risk, {createdAtMs: env.clock.now}), {privateKey: signer, signedAtMs: env.clock.now})));
    writeFileSync(keysFile, JSON.stringify(TRUSTED));
    const verifyTimes = [], baseline = [], exits = {};
    for (let i = 0; i < N.cli; i++) {
      let t = performance.now();
      const o = spawnSync(process.execPath, [VERIFIER, pkgFile, '--trusted-keys', keysFile], {encoding: 'utf8'});
      verifyTimes.push(performance.now() - t);
      exits[o.status] = (exits[o.status] || 0) + 1;
      t = performance.now();
      spawnSync(process.execPath, ['-e', '0']);
      baseline.push(performance.now() - t);
    }
    return {note: 'Wall-clock of a child process: Node start-up, module loading, reading the file and verification. The baseline is an empty Node process.',
      exit_codes: exits, verifier_process: stats(verifyTimes), empty_node_process: stats(baseline)};
  } finally { rmSync(dir, {recursive: true, force: true}); }
}

// -- simulation -------------------------------------------------------------------------------------------------
const routeConfig = (seed, ticks) => ({seed, ticks, lots: [{lot_id: 'LOT-A', evidence_quality: 90, supply_units: 2000}], quality: {discount_bps_per_point: 20, min_quality: {min: 0, max: 0}}});
function simulationSection() {
  const rows = [];
  for (const ticks of [500, 2000]) {
    const times = [];
    for (let i = 0; i < 3; i++) simulate(routeConfig(1000 + i, ticks));
    for (let i = 0; i < N.sim; i++) { const t = performance.now(); simulate(routeConfig(1 + i, ticks)); times.push(performance.now() - t); }
    const repeat = simulate(routeConfig(1, ticks)).result_hash === simulate(routeConfig(1, ticks)).result_hash;
    rows.push({call: 'simulate (one lot, route arguments)', ticks, ...stats(times), same_seed_same_result_hash: repeat});
  }
  for (const ticks of [500, 2000]) {
    const times = [];
    const run = seed => evidenceQualityExperiment({base: {ticks, quality: {discount_bps_per_point: 20, min_quality: {min: 0, max: 0}}}, qualities: [40, 70, 95], seeds: [0, 1, 2, 3, 4].map(i => seed + i)});
    run(1000);
    for (let i = 0; i < N.compare; i++) { const t = performance.now(); run(1 + i); times.push(performance.now() - t); }
    rows.push({call: 'evidenceQualityExperiment (3 qualities x 5 seeds, route arguments)', ticks, allowed_by_route: ticks <= 500, ...stats(times)});
  }
  return rows;
}

// -- HTTP -------------------------------------------------------------------------------------------------------
async function httpSection() {
  const market = new MarketService({tenants: TENANTS, journal: new MemoryJournal(), config: {institutional: true}});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {level: 'demo', fixtures});
  const app = createMarketApp({market, bundle: fixtures.bundle, nodeDelta: fixtures.nodeDelta, research: loadResearchSummary(), internalSecret: randomBytes(32).toString('hex'),
    rateLimit: {capacity: 1000000, refill_per_sec: 1000000}});
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port, agent = new http.Agent({keepAlive: true, maxSockets: 1});
  const req = (method, path, body, token) => new Promise((resolve, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const headers = Object.assign({}, text !== null ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(text)} : {}, token ? {authorization: 'Bearer ' + token} : {});
    const r = http.request({host: '127.0.0.1', port, method, path, headers, agent}, res => { const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({status: res.statusCode, bytes: Buffer.concat(chunks).length, text: Buffer.concat(chunks).toString('utf8')})); });
    r.on('error', reject);
    if (text !== null) r.write(text);
    r.end();
  });
  try {
    let n = 0;
    const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'bench-http-' + String(++n).padStart(7, '0')});
    const item = computedActivities(1, SEED + 999)[0];
    const cid = ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', item).subject;
    ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'QUANTIFY'});
    ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'REQUEST_VERIFICATION'});
    ex(A.risk, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition: 'VERIFY', reason: REASON,
      evidence: {statement_sha256: hashObject({synthetic_statement: cid}), attested_result_hash: market.s.credits.get(cid).quantification.result_hash}});
    const token = JSON.parse((await req('POST', '/api/v1/session/demo-login', {user_id: 'u-risk'})).text).token;
    const measure = async (label, path, count, auth) => {
      const times = [], statuses = {};
      let bytes = 0;
      for (let i = 0; i < 3; i++) await req('GET', path, undefined, auth);
      for (let i = 0; i < count; i++) { const t = performance.now(); const r = await req('GET', path, undefined, auth); times.push(performance.now() - t); statuses[r.status] = (statuses[r.status] || 0) + 1; bytes = r.bytes; }
      return {request: label, path_template: path.replace(cid, ':id'), statuses, response_bytes: bytes, ...stats(times), sequential_requests_per_second: perSecond(times)};
    };
    return [
      await measure('credit detail with lineage (VERIFIED credit)', '/api/v1/credits/' + cid, N.http, token),
      await measure('signed credit verification package', '/api/v1/credits/' + cid + '/verification-package', N.http, token),
      await measure('public credit summaries', '/api/v1/market/credits', N.http, null),
      await measure('research market simulation, 500 ticks', '/api/v1/research/market-simulation', N.http_sim, null),
      await measure('research market simulation, 2000 ticks', '/api/v1/research/market-simulation?ticks=2000', N.http_sim, null),
      await measure('research market simulation with comparison, 500 ticks', '/api/v1/research/market-simulation?compare=1', N.http_compare, null),
      await measure('comparison above the cap, 501 ticks (refused)', '/api/v1/research/market-simulation?compare=1&ticks=501', N.http_sim, null)
    ];
  } finally {
    agent.destroy();
    await new Promise(r => app.server.close(r));
  }
}

// -- run --------------------------------------------------------------------------------------------------------
const started = performance.now();
const quantifyRows = quantifySection();
console.error('quantify: ' + quantifyRows.map(r => r.methodology + ' ' + r.result_status + ' p50 ' + r.p50_ms + ' ms').join('; '));
const memoryRun = await rightsSection({journalKind: 'MemoryJournal', credits: N.credits});
console.error('rights path (MemoryJournal): ' + memoryRun.result.steps.map(s => s.step + ' p50 ' + s.p50_ms).join(', ') + ' ms; refused ' + memoryRun.result.refused);
const fileRun = await rightsSection({journalKind: 'FileJournal', credits: N.file_credits});
console.error('rights path (FileJournal): end to end p50 ' + fileRun.result.steps.at(-1).p50_ms + ' ms; refused ' + fileRun.result.refused);
const list = await listSection();
console.error('list: ' + list.result.listed + ' listed, p50 ' + list.result.p50_ms + ' ms, refusals ' + JSON.stringify(list.result.refusals));
const sample = memoryRun.issued.filter((_, i) => i % Math.max(1, Math.floor(memoryRun.issued.length / N.packages)) === 0).slice(0, N.packages);
const packages = [packageRows(memoryRun.env, sample, 'ISSUED credits of the MemoryJournal run (' + memoryRun.issued.length + ' credits in the environment)')];
if (list.traded) packages.push(packageRows(list.traded.env, [list.traded.cid], 'LISTED credit with ' + list.traded.trades + ' trade on its linked asset', N.package_reps * 25));
const cli = cliRows(memoryRun.env, sample[0]);
console.error('package: build p50 ' + packages[0].build.p50_ms + ' ms, verify p50 ' + packages[0].verify_in_process.p50_ms + ' ms, CLI p50 ' + cli.verifier_process.p50_ms + ' ms');
const simulation = simulationSection();
console.error('simulation: ' + simulation.map(r => r.ticks + ' ticks p50 ' + r.p50_ms + ' ms').join('; '));
const httpRows = await httpSection();
console.error('http: ' + httpRows.map(r => r.path_template + ' p50 ' + r.p50_ms + ' ms ' + JSON.stringify(r.statuses)).join('; '));

const checks = {
  every_credit_issued: memoryRun.result.refused === 0 && fileRun.result.refused === 0,
  every_listing_accepted: list.result.listed === 5 * N.list_envs && Object.keys(list.result.refusals).length === 0,
  package_with_trade_measured: Boolean(list.traded && list.traded.trades === 1),
  reconciliations_matched: memoryRun.result.reconcile.every(r => r.matched === r.statement_entries) && fileRun.result.reconcile.every(r => r.matched === r.statement_entries),
  no_package_fails: packages.every(p => !p.verdicts.FAIL) && Object.keys(cli.exit_codes).every(c => c === '0'),
  simulation_repeatable: simulation.filter(r => 'same_seed_same_result_hash' in r).every(r => r.same_seed_same_result_hash),
  http_statuses_as_expected: httpRows.every(r => Object.keys(r.statuses).every(s => s === (r.request.includes('refused') ? '400' : '200')))
};
const report = {
  benchmark: 'phase4-market-bench',
  assumptions: 'Synthetic activities and documents (fixtures/carbon and packages/evidence-graph/synthetic-program.mjs, seed ' + SEED + '), the in-process mock credit registry, '
    + 'wall-clock measurements in one Node process. Rights commands go through MarketService.execute with schema checks, conditions, one transaction and one journal record each. '
    + 'The MemoryJournal rows exclude disk; the FileJournal rows fsync every command. The registry confirmation row is the relay step: the mock registry answer plus the '
    + 'INGEST_CREDIT_REGISTRY_EVENT command. HTTP rows are sequential requests from one client over loopback with keep-alive, not a load test. P99 of a small sample is close to its maximum.',
  quick, seed: SEED, repetitions: N, gc_available: Boolean(gc),
  environment: {node: process.version, platform: platform(), kernel: release(), architecture: arch(), cpu: cpus()[0]?.model, visible_cpus: cpus().length, total_memory_bytes: totalmem()},
  not_measured: ['A real registry, a real API or a chain', 'Concurrent clients or several processes', 'TRANSFER and RETIREMENT transitions', 'Disputes, restores and two-person decisions',
    'Real evidence documents or measurements', 'Environments larger than the listed credit counts'],
  checks,
  quantify: quantifyRows,
  rights_path: [memoryRun.result, fileRun.result],
  list: list.result,
  package: {in_process: packages, command_line: cli},
  simulation,
  http: httpRows,
  wall_clock_s: Number(((performance.now() - started) / 1000).toFixed(1))
};
const text = JSON.stringify(report, null, 2);
if (out) writeFileSync(out, text + '\n');
const pass = Object.values(checks).every(Boolean);
if (!out || quick) console.log(quick ? JSON.stringify({benchmark: report.benchmark, quick, checks: pass ? 'PASS' : 'FAIL', detail: checks}) : text);
if (!pass) process.exit(1);
