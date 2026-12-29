// Phase IV environmental value: credit rights state inside MarketService.execute (lifecycle, registry relay,
// reconciliation that stops trading, two-person decisions, conflict detection, replay).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {quantify} from '../../packages/quantification-engine/quantify.mjs';
import {readPacks, loadMethodologyRegistry} from '../../packages/quantification-engine/packs.mjs';
import {createMethodologyRegistry} from '../../packages/quantification-engine/methodology-registry.mjs';
import {verifyHistory} from '../../packages/rights-engine/rights-model.mjs';
import {createMockCreditRegistry, createManualRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {A, T0, fixtures, REASON} from '../helpers.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY', MANUAL = 'NFTM-MANUAL-REGISTRY', ASSET = 'AST-000004';
const statement = 'c'.repeat(64);
const codeOf = fn => { try { fn(); } catch (e) { return e.code; } return null; };
const detailOf = fn => { try { fn(); } catch (e) { return e.detail; } return null; };
const ok = m => { const inv = m.invariants(); assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); };
const plain = x => JSON.parse(JSON.stringify(x, (k, v) => typeof v === 'bigint' ? v.toString() + 'n' : v));

async function environment({journal = new MemoryJournal(), methodologies} = {}) {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal, clock: () => clock.now, methodologies});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'rights-test-' + String(++n).padStart(6, '0')});
  const mock = createMockCreditRegistry(), manual = createManualRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock, manual], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const activity = (id, override = {}) => { const a = ACTIVITIES.find(x => x.activity_id === id); return {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring, ...override}; };
  const docs = (id, suffix = '') => DOCS.filter(d => d.activity_id === id).map(d => ({...d, evidence_id: d.evidence_id + suffix}));
  const submit = (id, {suffix = '', override = {}, actor = A.seller} = {}) => ex(actor, 'SUBMIT_CREDIT_EVIDENCE', {activity: activity(id, override), documents: docs(id, suffix)}).subject;
  const party = (cid, transition, evidence, actor = A.seller) => ex(actor, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition, ...(evidence ? {evidence} : {})});
  const staff = (cid, transition, evidence, actor = A.risk) => ex(actor, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition, reason: REASON, ...(evidence ? {evidence} : {})});
  const verify = cid => staff(cid, 'VERIFY', {statement_sha256: statement, attested_result_hash: market.s.credits.get(cid).quantification.result_hash});
  const toVerified = cid => { party(cid, 'QUANTIFY'); party(cid, 'REQUEST_VERIFICATION'); return verify(cid); };
  const reconcile = (actor = A.risk) => ex(actor, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(clock.now)}).reconciliation;
  const issue = (cid, quantity = '60') => { const r = party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: quantity}); relay.step(); reconcile(); return r; };
  const state = cid => market.s.credits.get(cid).state;
  return {market, clock, journal, ex, mock, relay, submit, party, staff, verify, toVerified, reconcile, issue, state, docs};
}

test('a credit goes from evidence to retirement; the holder moves only on registry confirmations', async () => {
  const env = await environment();
  const {market, ex, relay, submit, party, staff, reconcile, state} = env;
  const cid = submit('ACT-RICE-A1');
  assert.equal(cid, 'CRL-000001');
  assert.equal(state(cid), 'EVIDENCE_SUBMITTED');
  // Quantification runs quantify() on the stored documents; it equals the engine's own result for the fixture.
  const q = party(cid, 'QUANTIFY').credit.quantification;
  const fixture = ACTIVITIES.find(a => a.activity_id === 'ACT-RICE-A1');
  assert.equal(q.result_hash, quantify(loadMethodologyRegistry(), fixture.methodology, fixture).result_hash);
  assert.equal(q.kind, 'RESEARCH_ESTIMATE');
  party(cid, 'REQUEST_VERIFICATION');
  // Only staff decide; the attested hash must be the current result; the registrant cannot verify itself.
  assert.equal(codeOf(() => staff(cid, 'VERIFY', {statement_sha256: statement, attested_result_hash: q.result_hash}, A.seller)), 'ROLE_BLOCKED');
  assert.equal(codeOf(() => staff(cid, 'VERIFY', {statement_sha256: statement, attested_result_hash: 'd'.repeat(64)})), 'CREDIT_CONDITIONS_UNMET');
  assert.deepEqual(detailOf(() => staff(cid, 'VERIFY', {statement_sha256: statement, attested_result_hash: 'd'.repeat(64)})), ['ATTESTED_RESULT_MATCHES:ATTESTED_HASH_IS_NOT_THE_CURRENT_RESULT']);
  assert.equal(env.verify(cid).state, 'VERIFIED');
  // The registrant declares the quantity; above the research estimate it is flagged for a person, not changed.
  const requested = party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '60'});
  assert.equal(requested.state, 'ISSUANCE_PENDING');
  assert.deepEqual(requested.credit.review_flags, ['DECLARED_ABOVE_RESEARCH_ESTIMATE']);
  assert.equal(codeOf(() => party(cid, 'LIST', {asset_id: ASSET})), 'CREDIT_TRANSITION_NOT_ALLOWED_FROM:ISSUANCE_PENDING');
  const step = relay.step();
  assert.equal(step.delivered[0].status, 'APPLIED');
  assert.equal(state(cid), 'ISSUED');
  assert.equal(market.s.credits.get(cid).registry.registry_reference, 'MCR-REF-CRR-000001');
  // Listing waits for a reconciliation after the registry change.
  assert.deepEqual(detailOf(() => party(cid, 'LIST', {asset_id: ASSET})), ['REGISTRY_RECONCILED:NOT_RECONCILED_SINCE_LAST_REGISTRY_CHANGE']);
  assert.equal(reconcile().matched, 1);
  assert.equal(codeOf(() => party(cid, 'LIST', {asset_id: 'AST-000001'})), 'CREDIT_CONDITIONS_UNMET');   // 120 units > 60 issued
  assert.equal(party(cid, 'LIST', {asset_id: ASSET}).state, 'LISTED');
  // Unlisting needs the asset unwound: the seed's resting sell order is cancelled first.
  assert.deepEqual(detailOf(() => party(cid, 'UNLIST')), ['ASSET_UNWOUND:ASSET_HAS_ORDERS_SETTLEMENTS_OR_UNITS_OUTSIDE_HOLDER']);
  for (const o of [...market.s.orders.values()]) if (o.asset_id === ASSET && o.status === 'OPEN') ex(A.seller, 'CANCEL_ORDER', {order_id: o.order_id});
  assert.equal(party(cid, 'UNLIST').state, 'ISSUED');
  assert.equal(codeOf(() => party(cid, 'REQUEST_TRANSFER', {to_tenant: 'T-FARM'})), 'CREDIT_CONDITIONS_UNMET');
  assert.equal(party(cid, 'REQUEST_TRANSFER', {to_tenant: 'T-FOOD'}).state, 'TRANSFER_PENDING');
  assert.equal(codeOf(() => party(cid, 'REQUEST_RETIREMENT', {beneficiary_label: 'Synthetic beneficiary'})), 'CREDIT_TRANSITION_NOT_ALLOWED_FROM:TRANSFER_PENDING');
  // A registry that is ahead of its event is not a mismatch.
  env.mock.submit(market.creditRegistryRequests({status: 'OPEN'})[0]);
  const ahead = reconcile();
  assert.deepEqual(ahead.findings.map(f => [f.code, f.disputing]), [['AWAITING_EVENT', false]]);
  assert.equal(state(cid), 'TRANSFER_PENDING');
  relay.step();
  assert.equal(state(cid), 'TRANSFERRED');
  assert.equal(market.s.credits.get(cid).holder_tenant, 'T-FOOD');
  // The former holder can no longer act; the new holder (a buyer with the TRADER role) can.
  assert.equal(codeOf(() => party(cid, 'REQUEST_RETIREMENT', {beneficiary_label: 'Synthetic beneficiary'})), 'CREDIT_NOT_FOUND');
  assert.deepEqual(detailOf(() => party(cid, 'REQUEST_RETIREMENT', {beneficiary_label: 'Synthetic beneficiary'}, A.buyer)), ['REGISTRY_RECONCILED:NOT_RECONCILED_SINCE_LAST_REGISTRY_CHANGE']);
  reconcile();
  party(cid, 'REQUEST_RETIREMENT', {beneficiary_label: 'Synthetic beneficiary'}, A.buyer);
  relay.step();
  assert.equal(state(cid), 'RETIRED');
  const r = market.s.credits.get(cid);
  assert.equal(verifyHistory(r), null);
  assert.deepEqual(r.history.map(e => e.transition), ['SUBMIT', 'QUANTIFY', 'REQUEST_VERIFICATION', 'VERIFY', 'REQUEST_ISSUANCE', 'CONFIRM_ISSUANCE', 'LIST', 'UNLIST',
    'REQUEST_TRANSFER', 'CONFIRM_TRANSFER', 'REQUEST_RETIREMENT', 'CONFIRM_RETIREMENT']);
  assert.ok(r.history.every(e => Number.isSafeInteger(e.journal_seq)));
  assert.deepEqual(r.history.find(e => e.transition === 'VERIFY').approvers, ['u-risk']);
  assert.equal(r.history.find(e => e.transition === 'CONFIRM_TRANSFER').evidence.source, 'REGISTRY_EVENT:MCR-EVT-CRR-000002');
  // Lineage from the credit back to its evidence: credit -> verification -> result -> calculation -> evidence.
  const lin = market.credit(cid, A.admin).lineage;
  assert.equal(lin.root, 'crd:CRD-000001');
  for (const id of ['crd:CRD-000001', 'ver:VER-000001', 'res:ACT-RICE-A1', 'calc:ACT-RICE-A1:gross_reductions', 'ev:EVD-RICE-A1-W', 'mth:NFTM-RES-RICE-WM@1']) assert.ok(lin.nodes.some(n => n.id === id), id);
  assert.ok(lin.edges.some(e => e.type === 'verified_by'));
  assert.equal(lin.integrity.status, 'INTACT');
  assert.deepEqual(lin.trades, []);
  // Public view: no inputs, no documents.
  const pub = market.credits(null)[0];
  assert.equal(pub.inputs, undefined);
  assert.equal(pub.evidence, undefined);
  assert.equal(pub.evidence_count, 3);
  ok(market);
});

test('market units bought by another tenant are not rights: the holder stays, the units block unlisting, trades inherit flags', async () => {
  const env = await environment();
  const {market, ex, submit, party, issue, toVerified} = env;
  const cid = submit('ACT-RICE-A1');
  toVerified(cid);
  issue(cid);
  party(cid, 'LIST', {asset_id: ASSET});
  ex(A.buyer, 'PLACE_ORDER', {asset_id: ASSET, side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '5'});
  const view = market.credit(cid, A.seller);
  assert.equal(view.holder_tenant, 'T-FARM');
  assert.deepEqual(view.market_units_outside_holder, [{account: 'TENANT:T-FOOD:AVAILABLE', units: '5'}]);
  assert.equal(view.legal_rights_basis, 'NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS');
  for (const o of [...market.s.orders.values()]) if (o.asset_id === ASSET && (o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED')) ex(A.seller, 'CANCEL_ORDER', {order_id: o.order_id});
  assert.deepEqual(detailOf(() => party(cid, 'UNLIST')), ['ASSET_UNWOUND:ASSET_HAS_ORDERS_SETTLEMENTS_OR_UNITS_OUTSIDE_HOLDER']);
  // The buyer cannot request a registry transfer of a credit it does not hold.
  assert.equal(codeOf(() => party(cid, 'REQUEST_TRANSFER', {to_tenant: 'T-TRADE'}, A.buyer)), 'CREDIT_NOT_FOUND');
  // The trade sits downstream of the credit in the lineage and carries its flag (declared 60 > research estimate).
  const lin = market.credit(cid, A.admin).lineage;
  assert.equal(lin.trades.length, 1);
  assert.equal(lin.trades[0].quantity, '5');
  assert.equal(lin.trades[0].status, 'FLAGGED');
  assert.deepEqual(lin.trades[0].credit_flags, ['ESTIMATE_BELOW_DECLARED']);
  ok(market);
});

test('a registry mismatch stops trading on the linked asset until two people restore the credit and a person resumes the asset', async () => {
  const env = await environment();
  const {market, mock, submit, party, staff, reconcile, state, issue, toVerified, ex} = env;
  const cid = submit('ACT-RICE-A1');
  toVerified(cid);
  issue(cid);
  party(cid, 'LIST', {asset_id: ASSET});
  const before = [...market.s.orders.values()].filter(o => o.asset_id === ASSET && o.status === 'OPEN').length;
  assert.equal(before, 1);
  // The registry changes on its side (a holder the market was not told about).
  mock.alterEntry('MCR-REF-CRR-000001', {holder_tenant: 'T-TRADE'});
  const run = reconcile();
  assert.deepEqual(run.findings.map(f => [f.code, f.disputing]), [['HOLDER_MISMATCH', true]]);
  assert.equal(state(cid), 'DISPUTED');
  assert.equal(market.s.credits.get(cid).disputed_from, 'LISTED');
  assert.equal(market.s.assets.get(ASSET).market_status, 'SUSPENDED');
  assert.equal([...market.s.orders.values()].filter(o => o.asset_id === ASSET && o.status === 'OPEN').length, 0);
  assert.ok([...market.s.alerts.values()].some(a => a.kind === 'CREDIT_DISPUTED' && a.severity === 'HIGH'));
  const rvr = [...market.s.reverifications.values()].find(r => r.asset_id === ASSET && r.status === 'OPEN');
  assert.deepEqual(rvr.preconditions, ['CREDIT_RIGHTS_RESTORED', 'ASSET_EVIDENCE_ELIGIBLE']);
  assert.equal(rvr.requires_human, true);
  const resume = () => ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rvr.request_id, decision: 'RESUME', reason: REASON});
  assert.deepEqual(detailOf(resume), ['CREDIT_RIGHTS_RESTORED']);
  assert.equal(codeOf(() => ex(A.buyer, 'PLACE_ORDER', {asset_id: ASSET, side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '1'})) !== null, true);
  // Two-person restore: a proposal, the same person again is refused, a second person meets the open finding.
  assert.equal(staff(cid, 'RESTORE').status, 'PROPOSED');
  assert.equal(codeOf(() => staff(cid, 'RESTORE')), 'CREDIT_SECOND_APPROVER_REQUIRED');
  assert.deepEqual(detailOf(() => staff(cid, 'RESTORE', undefined, A.admin)), ['NO_OPEN_FINDING:OPEN_FINDING']);
  // The registry is corrected; a matching run resolves the finding (the credit stays disputed).
  mock.alterEntry('MCR-REF-CRR-000001', {holder_tenant: 'T-FARM'});
  assert.equal(reconcile().matched, 1);
  assert.equal(state(cid), 'DISPUTED');
  assert.equal([...market.s.creditFindings.values()].filter(f => f.status === 'OPEN').length, 0);
  assert.equal(staff(cid, 'RESTORE', undefined, A.admin).state, 'LISTED');
  const restored = market.s.credits.get(cid).history.at(-1);
  assert.deepEqual(restored.approvers, ['u-risk', 'u-admin']);
  assert.equal(resume().status, 'RESOLVED_RESUME');
  assert.equal(market.s.assets.get(ASSET).market_status, 'LISTABLE');
  ok(market);
});

test('evidence changed after verification disputes the credit; a refreshed verification and two people restore it', async () => {
  const env = await environment();
  const {market, ex, submit, party, staff, state, issue, toVerified, docs} = env;
  // Before verification a correction sends the record back and clears the quantification.
  const early = submit('ACT-SOIL-S1');
  party(early, 'QUANTIFY');
  const soil = docs('ACT-SOIL-S1')[0];
  const corrected = ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: early, document: {...soil, note: 'Corrected synthetic record.'}, reason: REASON});
  assert.equal(corrected.state, 'EVIDENCE_SUBMITTED');
  assert.equal(market.s.credits.get(early).quantification, null);
  assert.equal(codeOf(() => ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: early, document: {...soil, note: 'Corrected synthetic record.'}, reason: REASON})), 'CREDIT_EVIDENCE_UNCHANGED');
  assert.equal(market.s.creditEvidence.get(soil.evidence_id).versions.length, 2);
  // After issuance a new document version keeps the state and opens a dispute at once.
  const cid = submit('ACT-RICE-A1');
  toVerified(cid);
  issue(cid);
  party(cid, 'LIST', {asset_id: ASSET});
  const doc = docs('ACT-RICE-A1').find(d => d.type === 'field_record');
  const amended = ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: cid, document: {...doc, content: {area_ha: '2.0'}}, reason: REASON});
  assert.equal(amended.disputed, true);
  assert.equal(state(cid), 'DISPUTED');
  assert.equal(market.s.credits.get(cid).dispute.code, 'EVIDENCE_CHANGED_AFTER_VERIFICATION');
  assert.equal(market.s.assets.get(ASSET).market_status, 'SUSPENDED');
  const view = market.credit(cid, A.risk);
  assert.equal(view.current.verification_current, false);
  assert.deepEqual(view.lineage.credit_check.flags.sort(), ['ESTIMATE_BELOW_DECLARED', 'RESULT_CHANGED_SINCE_ISSUANCE', 'VERIFICATION_STALE']);
  // Restoring needs a verification of the current result, by someone independent of the registrant.
  staff(cid, 'RESTORE');
  assert.deepEqual(detailOf(() => staff(cid, 'RESTORE', undefined, A.admin)), ['VERIFICATION_CURRENT:VERIFIED_RESULT_IS_NOT_CURRENT']);
  staff(cid, 'REFRESH_VERIFICATION', {statement_sha256: statement, attested_result_hash: view.current.result_hash});
  assert.equal(state(cid), 'DISPUTED');
  // REFRESH_VERIFICATION cleared the pending proposal; a new proposal and a second person restore.
  staff(cid, 'RESTORE', undefined, A.admin);
  assert.equal(staff(cid, 'RESTORE').state, 'LISTED');
  assert.equal(market.s.credits.get(cid).quantification.result_hash, view.current.result_hash);
  ok(market);
});

test('double issuance and double counting are refused; tampering and an unauthorized change are detected', async () => {
  const packs = readPacks();
  const alt = structuredClone(packs.find(p => p.methodology_id === 'NFTM-RES-RICE-WM' && p.methodology_version === '1'));
  alt.methodology_id = 'NFTM-RES-RICE-ALT';
  const env = await environment({methodologies: createMethodologyRegistry(packs.concat([alt]))});
  const {market, submit, party, issue, toVerified} = env;
  const first = submit('ACT-RICE-A1');
  toVerified(first);
  issue(first);
  // Evidence ids are unique in the market: the same documents cannot be submitted again.
  assert.equal(codeOf(() => submit('ACT-RICE-A1')), 'CREDIT_EVIDENCE_ID_IN_USE:EVD-RICE-A1-F');
  // The same claim under new evidence ids: verified again, refused at the registry request.
  const again = submit('ACT-RICE-A1', {suffix: '-2'});
  toVerified(again);
  assert.deepEqual(detailOf(() => party(again, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '1'})), ['NO_DOUBLE_ISSUANCE:SAME_CLAIM_IN:CRL-000001']);
  // The same activity and period under another methodology would count the reduction twice.
  const other = submit('ACT-RICE-A1', {suffix: '-3', override: {methodology: {methodology_id: 'NFTM-RES-RICE-ALT', methodology_version: '1'}}});
  toVerified(other);
  assert.deepEqual(detailOf(() => party(other, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '1'})), ['NO_DOUBLE_COUNTING:SAME_REDUCTION_IN:CRL-000001']);
  ok(market);
  // Changes outside the command path: a stored document and a history entry.
  const slot = market.s.creditEvidence.get('EVD-RICE-A1-W'), v = slot.versions.at(-1);
  market.s.creditEvidence.set('EVD-RICE-A1-W', {...slot, versions: slot.versions.slice(0, -1).concat([{...v, doc: {...v.doc, content: {...v.doc.content, drainage: 'NONE'}}}])});
  assert.ok(market.invariants().problems.includes('CREDIT_EVIDENCE_TAMPERED:CRL-000001:EVD-RICE-A1-W'));
  assert.deepEqual(detailOf(() => party(first, 'LIST', {asset_id: ASSET})), ['EVIDENCE_INTACT:STORED_DOCUMENT_HASH_DIFFERS']);
  market.s.creditEvidence.set('EVD-RICE-A1-W', slot);
  const rec = market.s.credits.get(again);
  market.s.credits.set(again, {...rec, state: 'ISSUED'});
  assert.ok(market.invariants().problems.includes('CREDIT_UNAUTHORIZED_CHANGE:' + again + ':STATE_NOT_FROM_HISTORY'));
  market.s.credits.set(again, rec);
  ok(market);
});

test('registry answers that do not match are not applied: a finding, a dispute, and invalidation by two people', async () => {
  const env = await environment();
  const {market, ex, mock, relay, submit, party, staff, reconcile, state, toVerified} = env;
  const cid = submit('ACT-RICE-A1');
  toVerified(cid);
  party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '2'});
  mock.setScenario('CRR-000001', 'QUANTITY:3');
  const step = relay.step();
  assert.equal(step.delivered[0].status, 'NOT_APPLIED');
  assert.equal(state(cid), 'DISPUTED');
  assert.equal(market.s.credits.get(cid).registry, null);
  const finding = market.s.creditFindings.get(step.delivered[0].finding_id);
  assert.deepEqual(finding.detail.reasons, ['QUANTITY_AS_REQUESTED:QUANTITY_DIFFERS_FROM_REQUEST']);
  // Answers for a disputed credit are held; a repeated delivery adds nothing.
  assert.deepEqual(relay.step().delivered, []);
  const body = mock.submit(market.creditRegistryRequests({status: 'OPEN'})[0]);
  assert.equal(ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body}).status, 'NOT_APPLIED_AGAIN');
  assert.equal(codeOf(() => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body: {...body, quantity: '4'}})), 'EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT');
  // Reconciliation sees the same difference; it is not resolved, so the credit cannot be restored.
  assert.deepEqual(reconcile().findings.map(f => f.code), ['QUANTITY_MISMATCH']);
  staff(cid, 'RESTORE');
  assert.deepEqual(detailOf(() => staff(cid, 'RESTORE', undefined, A.admin)), ['NO_OPEN_FINDING:OPEN_FINDING']);
  // A new proposal replaces the pending one; two people invalidate the internal record.
  assert.equal(staff(cid, 'INVALIDATE', undefined, A.admin).replaced, 'RESTORE');
  assert.equal(codeOf(() => staff(cid, 'INVALIDATE', undefined, A.admin)), 'CREDIT_SECOND_APPROVER_REQUIRED');
  assert.equal(staff(cid, 'INVALIDATE').state, 'INVALIDATED');
  assert.equal(market.s.creditRegistryRequests.get('CRR-000001').status, 'CLOSED_BY_INVALIDATION');
  assert.ok([...market.s.alerts.values()].some(a => a.kind === 'CREDIT_INVALIDATED'));
  assert.equal(codeOf(() => party(cid, 'QUANTIFY')), 'CREDIT_TRANSITION_NOT_ALLOWED_FROM:INVALIDATED');
  ok(market);
});

test('a registry without an API is confirmed by two staff members with the document hash; refusals of actors and data', async () => {
  const env = await environment();
  const {market, ex, relay, submit, party, staff, state, toVerified} = env;
  const cid = submit('ACT-RICE-A1');
  toVerified(cid);
  party(cid, 'REQUEST_ISSUANCE', {registry_id: MANUAL, requested_quantity: '2'});
  const step = relay.step();
  assert.equal(step.manual.length, 1);
  assert.equal(step.delivered.length, 0);
  const evidence = {registry_reference: 'MANUAL-REF-0001', issued_quantity: '2', document_sha256: 'e'.repeat(64)};
  assert.equal(codeOf(() => staff(cid, 'CONFIRM_ISSUANCE', {registry_reference: 'MANUAL-REF-0001', issued_quantity: '2'})), 'CREDIT_REGISTRY_DOCUMENT_HASH_REQUIRED');
  assert.equal(staff(cid, 'CONFIRM_ISSUANCE', evidence).status, 'PROPOSED');
  assert.equal(state(cid), 'ISSUANCE_PENDING');
  assert.equal(staff(cid, 'CONFIRM_ISSUANCE', evidence, A.admin).state, 'ISSUED');
  const r = market.s.credits.get(cid);
  assert.equal(r.registry.confirmed_by, 'MANUAL_CONFIRMATION');
  assert.equal(r.registry.document_sha256, 'e'.repeat(64));
  assert.deepEqual(r.history.at(-1).approvers, ['u-risk', 'u-admin']);
  // A manual registry never sends events; a mock registry is not confirmed by hand.
  assert.equal(codeOf(() => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body: {event_id: 'MAN-EVT-1', registry_id: MANUAL, type: 'ISSUANCE_CONFIRMED', request_id: 'CRR-000001', credit_id: cid, mock: true}})),
    'CREDIT_REGISTRY_EVENT_FROM_MANUAL_REGISTRY');
  const second = submit('ACT-RICE-A2');
  toVerified(second);
  party(second, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '1'});
  assert.equal(codeOf(() => staff(second, 'CONFIRM_ISSUANCE', {...evidence, registry_reference: 'MANUAL-REF-0002'})), 'CREDIT_REGISTRY_HAS_API_USE_EVENTS');
  // Actors: another tenant sees nothing; a buyer cannot submit evidence; a staff transition is not a party transition.
  assert.equal(codeOf(() => party(cid, 'REQUEST_TRANSFER', {to_tenant: 'T-FOOD'}, A.buyer)), 'CREDIT_NOT_FOUND');
  assert.equal(codeOf(() => market.credit(cid, A.buyer)), 'CREDIT_NOT_FOUND');
  assert.equal(codeOf(() => env.submit('ACT-RICE-A3', {actor: A.buyer})), 'ROLE_BLOCKED');
  assert.equal(codeOf(() => party(cid, 'VERIFY')), 'INSTITUTIONAL_INPUT_INVALID');
  // Personal data and field geometry are refused in synthetic documents.
  const d = env.docs('ACT-RICE-A3');
  const sub = documents => ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: {activity_id: 'ACT-RICE-A3', methodology: {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'},
    inputs: {area_ha: '1'}, monitoring: {start: '2026-06-01', end: '2026-08-29'}}, documents});
  assert.equal(codeOf(() => sub([{...d[0], content: {latitude: '35.1'}}])), 'CREDIT_EVIDENCE_FIELD_REFUSED:latitude');
  assert.equal(codeOf(() => sub([{...d[0], content: {farmer_name: 'X'}}])), 'CREDIT_EVIDENCE_FIELD_REFUSED:farmer_name');
  assert.equal(codeOf(() => sub([{...d[0], note: 'contact someone@example.com'}])), 'CREDIT_EVIDENCE_NOTE_REFUSED');
  assert.equal(codeOf(() => sub([{...d[0], synthetic: false}])), 'CREDIT_EVIDENCE_INVALID');
  assert.equal(codeOf(() => sub([{...d[0], activity_id: 'ACT-RICE-A1'}])), 'CREDIT_EVIDENCE_INVALID');
  ok(market);
});

test('replaying the journal rebuilds the same credits, findings and registry records', async () => {
  const journal = new MemoryJournal();
  const env = await environment({journal});
  const {market, mock, submit, party, reconcile, issue, toVerified, staff} = env;
  const a = submit('ACT-RICE-A1'), b = submit('ACT-BIOCHAR-B1');
  toVerified(a); toVerified(b);
  issue(a);
  party(a, 'LIST', {asset_id: ASSET});
  mock.alterEntry('MCR-REF-CRR-000001', {quantity: '59'});
  reconcile();
  staff(a, 'RESTORE');
  const r = new MarketService({tenants: TENANTS, config: {institutional: true}, journal});
  for (const part of ['credits', 'creditEvidence', 'creditRegistryRequests', 'creditRegistryEvents', 'creditReconciliations', 'creditFindings', 'reverifications'])
    assert.deepEqual(plain([...r.s[part]]), plain([...market.s[part]]), part);
  assert.equal(r.journal.head, market.journal.head);
  assert.equal(r.s.credits.get(a).state, 'DISPUTED');
  assert.equal(hashObject(plain([...r.s.credits])), hashObject(plain([...market.s.credits])));
  ok(r);
});

// PROJECT VERITAS Gate G: the implementation side of the model check mutant DUPLICATE_EVENT_APPLIED
// (formal/tla/VeritasRights.tla, MarketFollowsRegistry and HolderOnlyByConfirmedTransfer).
test('a registry answer delivered again is ignored: the holder moves once, and the same event id with other content is refused', async () => {
  const env = await environment();
  const {market, ex, mock, submit, party, toVerified, reconcile, state} = env;
  const bodies = [];
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => { bodies.push(body); return ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body}); }});
  const cid = submit('ACT-RICE-A1');
  toVerified(cid);
  party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '60'});
  relay.step();
  reconcile();
  party(cid, 'REQUEST_TRANSFER', {to_tenant: 'T-FOOD'});
  assert.equal(relay.step().delivered[0].status, 'APPLIED');
  assert.equal(state(cid), 'TRANSFERRED');
  const before = market.s.credits.get(cid), transfer = bodies.at(-1);
  assert.equal(transfer.type, 'TRANSFER_CONFIRMED');
  assert.equal(before.holder_tenant, 'T-FOOD');
  const again = ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body: transfer});
  assert.equal(again.status, 'DUPLICATE_EVENT_IGNORED');
  const after = market.s.credits.get(cid);
  assert.equal(after.holder_tenant, 'T-FOOD');
  assert.equal(after.state, 'TRANSFERRED');
  assert.equal(after.history.length, before.history.length);
  assert.equal(after.revision, before.revision);
  assert.equal(after.registry.reconciled, before.registry.reconciled);
  assert.equal(codeOf(() => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body: {...transfer, to_tenant: 'T-TRADE'}})), 'EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT');
  assert.equal(market.s.credits.get(cid).holder_tenant, 'T-FOOD');
  ok(market);
});
