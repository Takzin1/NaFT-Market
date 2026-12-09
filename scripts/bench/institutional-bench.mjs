import {performance} from 'node:perf_hooks';
import {cpus, platform, arch, release, tmpdir} from 'node:os';
import {mkdtempSync, rmSync, statfsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal, MemoryJournal} from '../../packages/market-core/journal.mjs';
import {evaluateRisk} from '../../packages/participant-trust-engine/policy.mjs';
import {assertParticipantEligible, participantKey} from '../../packages/participant-trust-engine/trust.mjs';
import {createMockProviders} from '../../adapters/verification/mock-providers.mjs';
import {actorOf, TENANTS, loadNaftFixtures, seedSandbox, seedInstitutionalSandbox} from '../../apps/market-api/sandbox-config.mjs';

const runs = 3;
const at = Date.parse('2026-12-08T00:00:00Z');
const fixtures = loadNaftFixtures();
const buyer = actorOf('u-buyer-food'), seller = actorOf('u-seller-farm'), admin = actorOf('u-admin');
const providerActor = {tenant_id: 'INTERNAL', user_id: 'internal:verification-mock', roles: ['INTERNAL_EVENT_SOURCE']};
const baselineArg = process.argv.indexOf('--baseline');
const baselineDir = baselineArg === -1 ? null : resolve(process.argv[baselineArg + 1]);
const loadBaseline = path => import(pathToFileURL(resolve(baselineDir, path)));
const baseline = baselineDir ? {
  ...(await loadBaseline('packages/market-core/market-service.mjs')),
  ...(await loadBaseline('apps/market-api/sandbox-config.mjs')),
  ...(await loadBaseline('packages/market-core/journal.mjs'))
} : null;
const current = {MarketService, FileJournal, MemoryJournal, seedSandbox, fixtures};
const rfq = {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '1', expires_in_ms: 60000, invited_tenants: [seller.tenant_id]};
const results = [];
const fileMode = process.argv.includes('--file');

function sample(name, variant, dataset, iterations, operation) {
  const before = process.memoryUsage(), cpu = process.cpuUsage();
  const elapsed = [];
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    const started = performance.now();
    operation(i);
    elapsed.push(performance.now() - started);
  }
  const wall = performance.now() - start, usage = process.cpuUsage(cpu), after = process.memoryUsage();
  elapsed.sort((a, b) => a - b);
  const percentile = q => Number(elapsed[Math.ceil(q * iterations) - 1].toFixed(6));
  results.push({name, variant, dataset, iterations, p50_ms: percentile(0.5), p95_ms: percentile(0.95), p99_ms: percentile(0.99),
    ops_per_s: Math.round(iterations * 1000 / wall), cpu_ms: (usage.user + usage.system) / 1000,
    heap_delta_bytes: after.heapUsed - before.heapUsed, rss_bytes: after.rss});
}

async function environment(implementation, institutional, journal = new implementation.MemoryJournal()) {
  const market = new implementation.MarketService({clock: () => at, tenants: TENANTS,
    journal, config: {institutional}});
  if (institutional) await seedInstitutionalSandbox(market);
  implementation.seedSandbox(market, {fixtures});
  let seq = 0;
  return {market, run: (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'benchmark-' + ++seq})};
}

async function benchmarkFileJournal(name, implementation, strict) {
  const directory = mkdtempSync(join(tmpdir(), 'naft-institutional-bench-'));
  let writer;
  try {
    writer = new implementation.FileJournal(directory);
    const {run} = await environment(implementation, strict, writer);
    sample('RFQ with durable journal', name, writer.count, 18, () => {
      const request = run(buyer, 'CREATE_RFQ', rfq).rfq;
      const quote = run(seller, 'RESPOND_RFQ', {rfq_id: request.rfq_id, price: '14.20', valid_for_ms: 60000}).response;
      const trade = run(buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: quote.response_id, expected_price: '14.20'}).trade;
      if (trade.quantity !== '1') throw new Error('RFQ quantity mismatch');
    });
    while (writer.count < 1000) run(admin, 'MINT_SIM_FUNDS', {tenant_id: buyer.tenant_id, currency: rfq.currency, amount: '1'});
    writer.close();
    writer = null;
    sample('Verified file journal replay', name, 1000, 5, () => {
      const journal = new implementation.FileJournal(directory);
      try {
        const recovered = new implementation.MarketService({tenants: TENANTS, config: {institutional: strict}, journal});
        if (recovered.s.trades.size !== 18 || !recovered.invariants().ok) throw new Error('Durable replay invariant failed');
      } finally {
        journal.close();
      }
    });
  } finally {
    writer?.close();
    rmSync(directory, {recursive: true, force: true});
  }
}

for (let trial = 1; trial <= runs; trial++) {
  const {market} = await environment(current, true);
  const template = market.participantFor(buyer), policy = market.activeInstitutionalPolicy(at);
  for (const size of [100, 1000, 10000]) {
    market.s.participants.clear();
    market.s.participantSubjects.clear();
    const actors = [];
    for (let i = 0; i < size; i++) {
      const actor = {tenant_id: buyer.tenant_id, user_id: 'synthetic-bench-' + i};
      const p = {...template, user_id: actor.user_id, participant_id: 'SYN-P-BENCH-' + i};
      actors.push(actor);
      market.s.participantSubjects.set(participantKey(actor), p.participant_id);
      market.s.participants.set(p.participant_id, p);
    }
    const riskFact = {quantity_atoms: '50', frequency: 2, deviation_bps: 400, same_organization: false, reversal: false, cycle: false,
      unusual_transfer: false, authority_age_ms: 120000, evidence_references: []};
    const baseListing = market.listListings()[0].listing_id;
    for (let i = 0; i < 2000; i++) {
      market.assertParticipant(actors[i % size], 'TRADE', at);
      evaluateRisk(policy, riskFact);
    }
    sample('Participant lookup', 'Phase III', size, 20000, i => market.participantFor(actors[i % size]));
    sample('Participant policy', 'Phase III', size, 20000, i => assertParticipantEligible(market.participantFor(actors[i % size]), 'TRADE', at, policy));
    sample('assertParticipant and organization ABAC', 'Phase III', size, 20000, i => market.assertParticipant(actors[i % size], 'TRADE', at));
    sample('Risk evaluation', 'Phase III', size, 20000, () => evaluateRisk(policy, riskFact));
    sample('Indexed listing miss', 'Phase III', size, 20000, () => market.orderOfListing('LST-999999'));
    if (!market.orderOfListing(baseListing)) throw new Error('Listing missing');
  }

  const variants = [['Phase II compatibility', baseline ?? current, false], ['Phase III', current, true]];
  for (const [name, implementation, strict] of variants) {
    if (fileMode) await benchmarkFileJournal(name, implementation, strict);
    const rfqFixture = await environment(implementation, strict);
    sample('RFQ create, reserve and take', name, rfqFixture.market.journal.count, 18, () => {
      const request = rfqFixture.run(buyer, 'CREATE_RFQ', rfq).rfq;
      const quote = rfqFixture.run(seller, 'RESPOND_RFQ', {rfq_id: request.rfq_id, price: '14.20', valid_for_ms: 60000}).response;
      const trade = rfqFixture.run(buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: quote.response_id, expected_price: '14.20'}).trade;
      if (trade.quantity !== '1') throw new Error('RFQ quantity mismatch');
    });
    const bookFixture = await environment(implementation, strict);
    sample('Order match and settlement', name, bookFixture.market.journal.count, 18, () => {
      const r = bookFixture.run(buyer, 'PLACE_ORDER', {asset_id: rfq.asset_id, currency: rfq.currency, side: 'BUY', quantity: '1', price: '14.20'});
      if (r.trades.length !== 1) throw new Error('Match not executed');
    });
    for (const count of [100, 500, 2000]) {
      while (bookFixture.market.journal.count < count) bookFixture.run(admin, 'MINT_SIM_FUNDS', {tenant_id: buyer.tenant_id, currency: rfq.currency, amount: '1'});
      sample('Full journal replay', name, count, 5, () => {
        const restored = new implementation.MarketService({tenants: TENANTS, config: {institutional: strict}, journal: bookFixture.market.journal});
        if (restored.s.trades.size !== 18) throw new Error('Replay trade count mismatch');
      });
    }
  }

  const cases = await environment(current, true);
  const provider = createMockProviders().AML;
  const events = await Promise.all(Array.from({length: 30}, (_, i) => provider.verify({participant_id: template.participant_id,
    generation: 1, sequence: i + 2, scenario: 'FLAG'}, {now: at, signal: new AbortController().signal})));
  sample('Case creation on provider signal', 'Phase III', cases.market.s.participants.size, events.length,
    i => cases.run(providerActor, 'INGEST_VERIFICATION_EVENT', {body: events[i]}));
  if (cases.market.s.complianceCases.size !== events.length) throw new Error('Case creation count mismatch');

  if (baseline) {
    for (const size of [100, 1000, 10000]) {
      const old = new baseline.MarketService(), modern = new MarketService();
      for (let i = 1; i <= size; i++) {
        const order = {order_id: 'ORD-' + i, listing_id: 'LST-' + i, tenant: 'SYN-TENANT', status: 'OPEN', asset_id: 'AST-1', seq: i};
        old.s.orders.set(order.order_id, order);
        modern.s.orders.set(order.order_id, order);
      }
      modern.rebuildIndexes();
      sample('Listing lookup miss by order count', 'Phase II', size, 1000, () => old.orderOfListing('LST-MISSING'));
      sample('Listing lookup miss by order count', 'Phase III', size, 1000, () => modern.orderOfListing('LST-MISSING'));
    }
  }
}
console.log(JSON.stringify({
  assumptions: 'Synthetic data, wall-clock measurements, one Node process. In --file mode the named durable samples use fsync and a FileJournal in the temporary filesystem. The other samples use a memory journal.',
  temporary_filesystem_type: fileMode ? statfsSync(tmpdir()).type.toString(16) : null,
  environment: {node: process.version, platform: platform(), kernel: release(), architecture: arch(), cpu: cpus()[0]?.model, visible_cpus: cpus().length},
  runs, baseline: baseline ? 'External Phase II checkout' : 'Phase II compatibility rules in this checkout', results
}, null, 2));
