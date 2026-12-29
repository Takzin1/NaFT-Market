// PROJECT VERITAS Gate B over HTTP: the assurance view, registry reconciliation v2 and the finding fingerprints.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startApp} from '../http-helpers.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY';
const result = r => { assert.equal(r.status, 200, r.text); return r.json.result ?? r.json; };
const REASON = 'Synthetic sandbox decision recorded for the test run.';

test('assurance view and reconciliation v2 over HTTP: roles, validation, fingerprints', async t => {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const [seller, buyer, admin, risk, auditor] = await Promise.all(['u-seller-farm', 'u-buyer-food', 'u-admin', 'u-risk', 'u-auditor'].map(env.login));
  const post = (path, body, token) => env.req('POST', path, body, {token});
  const get = (path, token) => env.req('GET', path, undefined, {token});
  const a = ACTIVITIES.find(x => x.activity_id === 'ACT-RICE-A1');
  const id = result(await post('/api/v1/credits', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring},
    documents: DOCS.filter(d => d.activity_id === a.activity_id)}, seller)).subject;
  const q = result(await post('/api/v1/credits/' + id + '/transitions', {transition: 'QUANTIFY'}, seller)).credit.quantification;
  result(await post('/api/v1/credits/' + id + '/transitions', {transition: 'REQUEST_VERIFICATION'}, seller));
  result(await post('/api/v1/credits/' + id + '/decisions', {transition: 'VERIFY', reason: REASON, evidence: {statement_sha256: 'c'.repeat(64), attested_result_hash: q.result_hash}}, risk));
  result(await post('/api/v1/credits/' + id + '/transitions', {transition: 'REQUEST_ISSUANCE', evidence: {registry_id: MOCK, requested_quantity: '60'}}, seller));
  result(await post('/api/v1/admin/credit-registry/mock-step', {}, admin));
  // The assurance view: ten layers for the registrant; another tenant and an anonymous caller see nothing.
  const view = result(await get('/api/v1/credits/' + id + '/assurance', seller));
  assert.equal(view.schema, 'nftm-credit-assurance-layers/1');
  assert.equal(view.layers.length, 10);
  assert.equal(view.layers.find(l => l.layer === 'LEGAL_RIGHTS_BASIS').status, 'NOT_ESTABLISHED');
  assert.equal(view.layers.find(l => l.layer === 'REGISTRY_RECORD').status, 'CONFIRMED_NOT_RECONCILED');
  assert.equal((await get('/api/v1/credits/' + id + '/assurance', buyer)).status, 404);
  assert.equal((await get('/api/v1/credits/' + id + '/assurance')).status, 401);
  // Reconciliation v2 with a statement the caller assembled; only risk officers and admins may run it.
  const entry = {registry_reference: 'MCR-REF-CRR-000001', credit_id: id, status: 'ISSUED', holder_tenant: 'T-FARM', quantity: '60'};
  const stmt = (seq, entries, over = {}) => { const now = Date.now(); return {registry_id: MOCK, source: 'MOCK_API', statement_seq: seq, as_of_ms: now - 1000, fetched_at_ms: now - 500, complete: true, total_entries: entries.length, entries, ...over}; };
  assert.equal((await post('/api/v2/credit-registry/reconciliations', {registry_id: MOCK, statement: stmt(1, [entry])}, seller)).status, 403);
  const {statement_seq, ...noSeq} = stmt(1, [entry]);
  assert.equal((await post('/api/v2/credit-registry/reconciliations', {registry_id: MOCK, statement: noSeq}, risk)).status, 400);
  void statement_seq;
  const full = result(await post('/api/v2/credit-registry/reconciliations', {registry_id: MOCK, statement: stmt(1, [entry])}, risk)).reconciliation;
  assert.deepEqual([full.effect, full.matched], ['FULL', 1]);
  assert.equal(result(await get('/api/v1/credits/' + id + '/assurance', seller)).layers.find(l => l.layer === 'REGISTRY_RECORD').status, 'CONFIRMED_RECONCILED');
  const diff = result(await post('/api/v2/credit-registry/reconciliations', {registry_id: MOCK, statement: stmt(2, [{...entry, holder_tenant: 'T-TRADE'}])}, risk)).reconciliation;
  assert.deepEqual(diff.transitions.map(x => [x.transition, x.code]), [['FIRST_DETECTED', 'HOLDER_MISMATCH']]);
  // A statement older than the last one is recorded only.
  const old = result(await post('/api/v2/credit-registry/reconciliations', {registry_id: MOCK, statement: stmt(3, [entry], {as_of_ms: Date.now() - 3600 * 1000, fetched_at_ms: Date.now() - 3600 * 1000})}, risk)).reconciliation;
  assert.equal(old.effect, 'RECORDED_ONLY');
  // Fingerprints: auditor reads, filter by registry, the registrant may not.
  const fps = result(await get('/api/v2/credit-registry/finding-fingerprints', auditor));
  assert.equal(fps.length, 1);
  assert.equal(fps[0].status, 'OPEN');
  assert.deepEqual(result(await get('/api/v2/credit-registry/finding-fingerprints?registry_id=NFTM-MANUAL-REGISTRY', auditor)), []);
  assert.equal((await get('/api/v2/credit-registry/finding-fingerprints', seller)).status, 403);
  assert.equal(result(await get('/api/v1/credits/' + id, risk)).credit.state, 'DISPUTED');
});
