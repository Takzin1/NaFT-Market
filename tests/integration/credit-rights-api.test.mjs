// Phase IV environmental value over HTTP: credit routes, the mock credit registry on the signed internal path,
// reconciliation that stops trading, the read-only auditor and the public summary without inputs or documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startApp} from '../http-helpers.mjs';
import {signEvent} from '../../packages/risk-engine/risk.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const result = r => { assert.equal(r.status, 200, r.text); return r.json.result ?? r.json; };
const REASON = 'Synthetic sandbox decision recorded for the test run.';

test('credits over HTTP: submit, verify, issue through the signed mock registry, list, reconcile a mismatch, restore by two people', async t => {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const [seller, buyer, admin, risk, auditor] = await Promise.all(['u-seller-farm', 'u-buyer-food', 'u-admin', 'u-risk', 'u-auditor'].map(env.login));
  const post = (path, body, token) => env.req('POST', '/api/v1' + path, body, {token});
  const get = (path, token) => env.req('GET', '/api/v1' + path, undefined, {token});
  const a = ACTIVITIES.find(x => x.activity_id === 'ACT-RICE-A1');
  const submitted = result(await post('/credits', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring},
    documents: DOCS.filter(d => d.activity_id === a.activity_id)}, seller));
  const id = submitted.subject;
  assert.equal((await post('/credits', {activity: {}, documents: []}, buyer)).status, 403);
  const q = result(await post('/credits/' + id + '/transitions', {transition: 'QUANTIFY'}, seller)).credit.quantification;
  result(await post('/credits/' + id + '/transitions', {transition: 'REQUEST_VERIFICATION'}, seller));
  assert.equal((await post('/credits/' + id + '/decisions', {transition: 'VERIFY', reason: REASON, evidence: {statement_sha256: 'c'.repeat(64), attested_result_hash: q.result_hash}}, seller)).status, 403);
  result(await post('/credits/' + id + '/decisions', {transition: 'VERIFY', reason: REASON, evidence: {statement_sha256: 'c'.repeat(64), attested_result_hash: q.result_hash}}, risk));
  result(await post('/credits/' + id + '/transitions', {transition: 'REQUEST_ISSUANCE', evidence: {registry_id: 'NFTM-MOCK-CREDIT-REGISTRY', requested_quantity: '60'}}, seller));
  // The mock registry answers through the signed internal path; the internal route refuses unsigned calls.
  const step = result(await post('/admin/credit-registry/mock-step', {}, admin));
  assert.equal(step.delivered[0].status, 'APPLIED');
  const unsigned = await env.req('POST', '/api/v1/internal/credit-registry-events', {event_id: 'MCR-EVT-X', registry_id: 'NFTM-MOCK-CREDIT-REGISTRY', type: 'ISSUANCE_CONFIRMED',
    request_id: 'CRR-000001', credit_id: id, mock: true}, {key: null});
  assert.notEqual(unsigned.status, 200);
  assert.equal(result(await post('/admin/credit-registry/reconcile-mock', {}, risk)).reconciliation.matched, 1);
  assert.equal(result(await post('/credits/' + id + '/transitions', {transition: 'LIST', evidence: {asset_id: 'AST-000004'}}, seller)).state, 'LISTED');
  // A registry event that matches no request of this credit: not applied, a finding, the credit disputed, the asset suspended.
  const body = {event_id: 'MCR-EVT-FOREIGN-1', registry_id: 'NFTM-MOCK-CREDIT-REGISTRY', type: 'TRANSFER_CONFIRMED', request_id: 'CRR-000009', credit_id: id, registry_reference: 'MCR-REF-CRR-000001', to_tenant: 'T-TRADE', mock: true};
  const ts = Date.now();
  const signed = await env.req('POST', '/api/v1/internal/credit-registry-events', body, {key: null, headers: {'x-nftm-timestamp': String(ts), 'x-nftm-signature': signEvent(env.secret, ts, body)}});
  assert.equal(result(signed).status, 'NOT_APPLIED');
  const detail = result(await get('/credits/' + id, risk)).credit;
  assert.equal(detail.state, 'DISPUTED');
  assert.equal(detail.dispute.code, 'REGISTRY_MISMATCH');
  assert.equal(detail.history_check, 'INTACT');
  assert.ok(detail.lineage.nodes.some(n => n.id === 'ev:EVD-RICE-A1-F'));
  assert.equal((await get('/market/assets/AST-000004')).json.asset.market_status, 'SUSPENDED');
  // Two people restore (the finding from the refused event does not block: the credit was already disputed by it).
  const overview = result(await get('/credit-registry', auditor));
  assert.ok(overview.findings.some(f => f.code === 'REGISTRY_EVENT_NOT_APPLICABLE'));
  assert.equal((await get('/credit-registry', seller)).status, 403);
  assert.equal(result(await post('/admin/credit-registry/reconcile-mock', {}, risk)).reconciliation.matched, 1);
  assert.equal(result(await post('/credits/' + id + '/decisions', {transition: 'RESTORE', reason: REASON}, risk)).status, 'PROPOSED');
  assert.equal(result(await post('/credits/' + id + '/decisions', {transition: 'RESTORE', reason: REASON}, admin)).state, 'LISTED');
  // The auditor reads but cannot change anything; another tenant sees nothing; the public summary has no inputs or documents.
  assert.equal((await post('/credits/' + id + '/decisions', {transition: 'DISPUTE', reason: REASON, evidence: {dispute_code: 'REVIEW_REQUESTED'}}, auditor)).status, 403);
  assert.equal((await get('/credits/' + id, buyer)).status, 404);
  assert.equal(result(await get('/credits', auditor)).credits.length, 1);
  const pub = result(await get('/market/credits')).credits;
  assert.equal(pub.length, 1);
  const text = JSON.stringify(pub);
  for (const forbidden of ['area_ha', 'water_management', 'content', 'EVD-RICE-A1-F', 'submitted_by', 'u-seller-farm']) assert.ok(!text.includes(forbidden), forbidden);
  const model = result(await get('/rights/model'));
  assert.equal(model.states.length, 12);
});
