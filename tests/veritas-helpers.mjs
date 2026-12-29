// Shared setup for the PROJECT VERITAS Gate B tests: a sandbox market with the mock credit registry, and v2
// registry statements built from the mock statement (sequence number, fetch time, completeness added).
import {readFileSync} from 'node:fs';
import {MarketService} from '../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../packages/market-core/journal.mjs';
import {createMockCreditRegistry, createManualRegistry, createCreditRegistryRelay} from '../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, seedInstitutionalSandbox, seedSandbox} from '../apps/market-api/sandbox-config.mjs';
import {A, T0, fixtures, REASON} from './helpers.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
export const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY', MIN = 60 * 1000;

export async function rightsEnvironment({journal = new MemoryJournal(), config = {}} = {}) {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true, ...config}, journal, clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'veritas-test-' + String(++n).padStart(6, '0')});
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock, createManualRegistry()], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const activity = id => { const a = ACTIVITIES.find(x => x.activity_id === id); return {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}; };
  const rev = cid => market.s.credits.get(cid).revision;
  const fenced = config.fencing === 'REQUIRED';
  const fence = cid => fenced ? {expected_revision: rev(cid)} : {};
  const submit = id => ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: activity(id), documents: DOCS.filter(d => d.activity_id === id)}).subject;
  const party = (cid, transition, evidence, actor = A.seller) => ex(actor, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition, ...fence(cid), ...(evidence ? {evidence} : {})});
  const staff = (cid, transition, evidence, actor = A.risk) => ex(actor, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition, reason: REASON, ...fence(cid), ...(evidence ? {evidence} : {})});
  let seq = 0;
  /** A v2 statement from the mock registry: fetched now, complete unless told otherwise. */
  const statement = ({asOf = clock.now, fetched = asOf, complete = true, entries, total, statement_seq} = {}) => {
    const base = mock.statement(asOf), list = entries ?? base.entries;
    return {...base, statement_seq: statement_seq ?? ++seq, fetched_at_ms: fetched, complete, total_entries: total ?? list.length, entries: list};
  };
  const reconcile2 = (opts, actor = A.risk) => ex(actor, 'RECONCILE_CREDIT_REGISTRY_V2', {registry_id: MOCK, statement: statement(opts)}).reconciliation;
  const toIssued = cid => {
    party(cid, 'QUANTIFY'); party(cid, 'REQUEST_VERIFICATION');
    staff(cid, 'VERIFY', {statement_sha256: 'c'.repeat(64), attested_result_hash: market.s.credits.get(cid).quantification.result_hash});
    party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '60'});
    relay.step();
  };
  const tick = (ms = MIN) => { clock.now += ms; };
  return {market, clock, journal, ex, mock, relay, submit, party, staff, statement, reconcile2, toIssued, tick, rev, state: cid => market.s.credits.get(cid).state};
}
