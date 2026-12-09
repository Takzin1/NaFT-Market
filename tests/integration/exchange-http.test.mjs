// Carbon Exchange, Phase II over HTTP: public profile and listings, fixed-price purchase, RFQ,
// retirement confirmed only through the signed internal registry path, and the staff-only audit export.
import test from 'node:test';
import assert from 'node:assert/strict';
import {startApp} from '../http-helpers.mjs';
import {mockRetirementDecision} from '../../adapters/registry/synthetic-registry.mjs';

test('public views: asset profile and listings need no token and expose no tenant or balance', async () => {
  const t = await startApp();
  try {
    const p = await t.req('GET', '/api/v1/market/assets/AST-000001/profile');
    assert.equal(p.status, 200);
    assert.equal(p.json.profile.schema, 'nftm-asset-profile/1');
    assert.doesNotMatch(p.text, /T-FARM|T-FOOD|T-TRADE|registrant_holds/);
    assert.equal((await t.req('GET', '/api/v1/market/assets/AST-999999/profile')).status, 404);
    const l = await t.req('GET', '/api/v1/market/listings?asset_id=AST-000001');
    assert.equal(l.status, 200);
    assert.deepEqual(l.json.listings.map(x => x.listing_id), ['LST-000001']);
    assert.doesNotMatch(l.text, /T-FARM|order_id/);
  } finally { await t.close(); }
});

test('fixed price and RFQ over HTTP; reads need a session', async () => {
  const t = await startApp();
  try {
    const buyer = await t.login('u-buyer-food'), seller = await t.login('u-seller-farm');
    const buy = await t.req('POST', '/api/v1/listings/LST-000001/buy', {quantity: '3', expected_price: '14.2'}, {token: buyer});
    assert.equal(buy.status, 200);
    assert.equal(buy.json.result.trade.quantity, '3');
    assert.equal((await t.req('POST', '/api/v1/listings/LST-000001/buy', {quantity: '3', expected_price: '14.2'}, {})).status, 401);
    assert.equal((await t.req('GET', '/api/v1/rfqs')).status, 401);
    const rfq = (await t.req('POST', '/api/v1/rfqs', {asset_id: 'AST-000003', currency: 'SIM-JPYC', quantity: '2', expires_in_ms: 3600000}, {token: buyer})).json.result.rfq;
    const resp = await t.req('POST', '/api/v1/rfqs/' + rfq.rfq_id + '/responses', {price: '2650', valid_for_ms: 600000}, {token: seller});
    assert.equal(resp.status, 200);
    const seen = (await t.req('GET', '/api/v1/rfqs', undefined, {token: seller})).json.rfqs.find(x => x.rfq_id === rfq.rfq_id);
    assert.equal(seen.responses.length, 1);
    const acc = await t.req('POST', '/api/v1/rfq-responses/' + resp.json.result.response.response_id + '/accept', {expected_price: '2650'}, {token: buyer});
    assert.equal(acc.status, 200);
    assert.equal(acc.json.result.trade.price, '2650');
    assert.equal((await t.req('GET', '/api/v1/admin/invariants', undefined, {token: await t.login('u-admin')})).json.ok, true);
  } finally { await t.close(); }
});

test('retirement over HTTP: only a signed registry event confirms it; users cannot reach the internal path', async () => {
  const t = await startApp();
  try {
    const buyer = await t.login('u-buyer-food'), admin = await t.login('u-admin'), risk = await t.login('u-risk');
    await t.req('POST', '/api/v1/listings/LST-000001/buy', {quantity: '5', expected_price: '14.2'}, {token: buyer});
    const req = (await t.req('POST', '/api/v1/retirement-requests', {asset_id: 'AST-000001', quantity: '2', beneficiary_note: 'Synthetic beneficiary'}, {token: buyer})).json.result.retirement_request;
    assert.equal(req.status, 'PENDING_REGISTRY');
    const body = mockRetirementDecision(req.request_id, 'CONFIRM');
    assert.equal((await t.req('POST', '/api/v1/internal/registry-events', body, {key: null})).status, 401, 'unsigned');
    assert.equal((await t.req('POST', '/api/v1/internal/registry-events', body, {key: null, token: buyer, headers: t.signed(body)})).status, 403, 'user token refused');
    assert.equal((await t.req('POST', '/api/v1/admin/registry/mock-retirement-decision', {request_id: req.request_id, decision: 'CONFIRM'}, {token: risk})).status, 403);
    const done = await t.req('POST', '/api/v1/admin/registry/mock-retirement-decision', {request_id: req.request_id, decision: 'CONFIRM'}, {token: admin});
    assert.equal(done.status, 200);
    assert.equal(done.json.relayed.retirement_request.status, 'REGISTRY_CONFIRMED');
    const signedAgain = await t.req('POST', '/api/v1/internal/registry-events', body, {key: null, headers: t.signed(body)});
    assert.equal(signedAgain.json.result.idempotent_replay, true, 'the same event id is the same command');
    const list = (await t.req('GET', '/api/v1/retirement-requests', undefined, {token: buyer})).json.retirement_requests;
    assert.equal(list[0].registry_reference, 'SYN-REG-RET-' + req.request_id);
  } finally { await t.close(); }
});

test('audit export: staff only, verified chain, one document', async () => {
  const t = await startApp();
  try {
    const risk = await t.login('u-risk'), buyer = await t.login('u-buyer-food');
    const exp = await t.req('GET', '/api/v1/audit/export', undefined, {token: risk});
    assert.equal(exp.status, 200);
    assert.equal(exp.json.verification.status, 'VALID');
    assert.equal(exp.json.exported_entries, exp.json.entries.length);
    assert.equal((await t.req('GET', '/api/v1/audit/export', undefined, {token: buyer})).status, 403);
  } finally { await t.close(); }
});
