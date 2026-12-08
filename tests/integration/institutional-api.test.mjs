import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {startApp} from '../http-helpers.mjs';
import {T0} from '../helpers.mjs';
import {signEvent} from '../../packages/risk-engine/risk.mjs';
import {verificationSigningKey} from '../../apps/market-api/server.mjs';
import {createMockProviders} from '../../adapters/verification/mock-providers.mjs';

const buyerId = 'SYN-P-U-BUYER-FOOD';
const rfqRequest = {asset_id: 'AST-000001', quantity: '2', currency: 'SIM-USDC', expires_in_ms: 120000};
const bodyResult = response => {
  assert.equal(response.status, 200, response.text);
  return response.json.result;
};
async function fixture(t) {
  const time = {now: T0};
  const env = await startApp({clock: () => time.now, institutional: true});
  t.after(env.close);
  const [buyer, seller, outsider, reviewer] = await Promise.all(
    ['u-buyer-food', 'u-seller-farm', 'u-buyer-trade', 'u-risk'].map(env.login));
  const mutate = (path, input, token, key) => env.req('POST', '/api/v1' + path, input, {token, key});
  return {...env, time, buyer, seller, outsider, reviewer, mutate};
}

test('API E2E: bilateral invitation isolation, firm quote, atomic DvP and concurrent accept', async t => {
  const {buyer, seller, outsider, mutate, market, req, time} = await fixture(t);
  const {rfq} = bodyResult(await mutate('/rfqs', {...rfqRequest, invited_tenants: ['T-FARM']}, buyer));
  assert.equal(rfq.mode, 'BILATERAL');
  const response = {price: '14.20', valid_for_ms: 60000};
  assert.equal((await mutate(`/rfqs/${rfq.rfq_id}/responses`, response, outsider)).json.error.code, 'RFQ_NOT_FOUND');
  const firm = bodyResult(await mutate(`/rfqs/${rfq.rfq_id}/responses`, response, seller)).response;
  const duplicate = await mutate(`/rfqs/${rfq.rfq_id}/responses`, response, seller);
  assert.equal(duplicate.json.error.code, 'RFQ_RESPONSE_ALREADY_OPEN');
  const path = `/rfq-responses/${firm.response_id}/accept`;
  const payload = {expected_price: '14.20'};
  assert.equal((await mutate(path, payload, outsider)).json.error.code, 'RFQ_RESPONSE_NOT_FOUND');
  time.now = T0 + 60000;                 // The last millisecond of Phase II validity is still valid.
  const accepted = await Promise.all([mutate(path, payload, buyer), mutate(path, payload, buyer)]);
  assert.deepEqual(accepted.map(r => r.status).sort(), [200, 409]);
  const fill = bodyResult(accepted.find(r => r.status === 200));
  assert.equal(fill.venue, 'BILATERAL');
  assert.equal(fill.trade.quantity, '2');
  const state = await req('GET', '/api/v1/settlements/' + fill.trade.settlement_id, undefined, {token: buyer});
  assert.equal(state.json.settlement.status, 'SETTLED');
  assert.equal(market.s.trades.size, 1);
  assert.equal(market.invariants().ok, true);
});

test('API E2E: an idle RFQ and firm quote expire automatically and release units only once', async t => {
  const {buyer, seller, mutate, market, time} = await fixture(t);
  const {rfq} = bodyResult(await mutate('/rfqs', rfqRequest, buyer));
  assert.equal(rfq.mode, 'RFQ');
  const {response} = bodyResult(await mutate(`/rfqs/${rfq.rfq_id}/responses`, {price: '14.20', valid_for_ms: 120000}, seller));
  const order = market.s.orders.get(market.s.rfqResponses.get(response.response_id).order_id);
  assert.equal(order.reserved - order.spent, 2n);
  time.now += 120001;
  for (let i = 0; i < 20 && market.s.rfqs.get(rfq.rfq_id).status === 'OPEN'; i++) await delay(50);
  assert.equal(market.s.rfqs.get(rfq.rfq_id).status, 'EXPIRED');
  assert.equal(market.s.orders.get(order.order_id).spent, order.reserved);
  const filled = await mutate(`/rfq-responses/${response.response_id}/accept`, {expected_price: '14.2'}, buyer);
  assert.equal(filled.json.error.code, 'RFQ_NOT_OPEN');
  assert.equal(market.journal.read().filter(r => r.command.type === 'MAINTAIN_MARKET').length, 1);
  assert.equal(market.invariants().ok, true);
});

test('API E2E: mock provider faults, verification signature purpose and webhook redelivery', async t => {
  const {buyer, reviewer, req, mutate, time, market, secret} = await fixture(t);
  const path = `/institutional/participants/${buyerId}`;
  const start = bodyResult(await mutate(path + '/review', {reason: 'PERIODIC_REVIEW'}, reviewer));
  const call = scenario => ({kind: 'KYC', generation: start.generation, sequence: 2, scenario});
  assert.equal((await mutate(path + '/mock-verification', call('CLEAR'), buyer)).status, 403);
  for (const [scenario, status] of [['MALFORMED', 502], ['OUTAGE', 503], ['TIMEOUT', 504], ['EXPIRED', 409]]) {
    assert.equal((await mutate(path + '/mock-verification', call(scenario), reviewer)).status, status);
  }
  assert.equal(bodyResult(await mutate(path + '/mock-verification', call('CLEAR'), reviewer)).status, 'APPLIED');
  const provider = createMockProviders().KYC;
  const body = await provider.verify({participant_id: buyerId, generation: start.generation, sequence: 1, scenario: 'CLEAR'},
    {signal: new AbortController().signal, now: time.now});
  const webhook = (key, token) => req('POST', '/api/v1/internal/verification-events', body, {token, headers: {
    'x-nftm-timestamp': String(time.now), 'x-nftm-signature': signEvent(key, time.now, body)
  }});
  assert.equal((await webhook(secret)).status, 401);
  assert.equal((await webhook(verificationSigningKey(secret), buyer)).status, 403);
  assert.equal(bodyResult(await webhook(verificationSigningKey(secret))).status, 'STALE');
  assert.equal(bodyResult(await webhook(verificationSigningKey(secret))).idempotent_replay, true);
  assert.equal(market.participantFor({tenant_id: 'T-FOOD', user_id: 'u-buyer-food'}).checks.KYC.sequence, 2);
  assert.equal(bodyResult(await mutate(path + '/mock-verification', {...call('FLAG'), sequence: 3}, reviewer)).status, 'APPLIED');
  const queue = await req('GET', '/api/v1/institutional/cases', undefined, {token: reviewer});
  assert.equal(queue.json.cases.length, 1);
  const casePath = '/api/v1/institutional/cases/' + queue.json.cases[0].case_id;
  assert.equal((await req('GET', casePath, undefined, {token: buyer})).status, 403);
  assert.equal((await req('GET', casePath, undefined, {token: reviewer})).json.case.participant_id, buyerId);
});

test('API E2E: strict mode preserves fixed-price buying, board fills and registry-confirmed retirement', async t => {
  const {buyer, mutate, req, login, market} = await fixture(t);
  const {json} = await req('GET', '/api/v1/market/listings');
  const listing = json.listings.find(row => row.asset_id === rfqRequest.asset_id && row.currency === rfqRequest.currency);
  const purchase = bodyResult(await mutate(`/listings/${listing.listing_id}/buy`, {quantity: '2', expected_price: listing.price}, buyer));
  assert.equal(purchase.venue, 'FIXED_PRICE');
  const placed = bodyResult(await mutate('/orders', {asset_id: listing.asset_id, side: 'BUY', currency: listing.currency, price: listing.price, quantity: '2'}, buyer));
  assert.equal(placed.trades.length, 1);
  const requested = bodyResult(await mutate('/retirement-requests', {asset_id: listing.asset_id, quantity: '1', beneficiary_note: 'Synthetic retirement'}, buyer));
  const admin = await login('u-admin');
  const confirmed = await mutate('/admin/registry/mock-retirement-decision', {request_id: requested.subject, decision: 'CONFIRM'}, admin);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.relayed.retirement_request.status, 'REGISTRY_CONFIRMED');
  assert.equal(market.s.trades.size, 2);
  assert.equal(market.invariants().ok, true);
});

test('API E2E: a tenant can review the exact command and only its maker can execute the approved payload once', async t => {
  const env = await startApp({institutional: true, approvalCounts: {'T-FOOD': 1}, clock: () => T0});
  t.after(env.close);
  const maker = await env.login('u-buyer-food'), checker = await env.login('u-buyer-food-checker'), outsider = await env.login('u-buyer-trade');
  const approval_id = 'SYN-APP-API-CONTENT';
  const listing = env.market.listListings()[0];
  const command_payload = {listing_id: listing.listing_id, expected_price: listing.price, quantity: '2'};
  const path = '/api/v1/institutional/approvals';
  const proposal = {approval_id, command_type: 'BUY_LISTING', command_payload, expires_at_ms: T0 + 60000};
  assert.equal((await env.req('POST', path, {...proposal, command_payload: {...command_payload, unexpected: 'PRIVATE-DATA-SENTINEL'}}, {token: maker})).status, 400);
  assert.equal(JSON.stringify(env.market.journal.read()).includes('PRIVATE-DATA-SENTINEL'), false);
  assert.equal((await env.req('POST', path, proposal, {token: maker})).status, 200);
  assert.deepEqual((await env.req('GET', path, undefined, {token: outsider})).json.approvals, []);
  const [approval] = (await env.req('GET', path, undefined, {token: checker})).json.approvals;
  assert.deepEqual(approval.command_payload, command_payload);
  assert.match(approval.command_hash, /^[0-9a-f]{64}$/);
  const draft = env.market.institutionalApprovalCommand({tenant_id: 'T-FOOD', user_id: 'u-buyer-food'}, approval_id);
  draft.payload.quantity = '3';
  assert.equal(env.market.s.institutionalApprovals.get(approval_id).command_payload.quantity, '2');
  const executePath = path + '/' + approval_id + '/execute';
  assert.equal((await env.req('POST', executePath, {}, {token: checker})).status, 404);
  assert.equal((await env.req('POST', executePath, {}, {token: maker})).json.error.code, 'APPROVAL_QUORUM_REQUIRED');
  assert.equal((await env.req('POST', path + '/' + approval_id + '/sign', {}, {token: checker})).status, 200);
  assert.equal((await env.req('POST', '/api/v1/listings/' + listing.listing_id + '/buy', {...command_payload, quantity: '3'},
    {token: maker, headers: {'x-naft-approval': approval_id}, key: 'institutional-execute-' + approval_id})).json.error.code, 'APPROVAL_COMMAND_MISMATCH');
  assert.equal(bodyResult(await env.req('POST', executePath, {}, {token: maker})).trade.quantity, '2');
  assert.equal(bodyResult(await env.req('POST', executePath, {}, {token: maker})).idempotent_replay, true);
  assert.equal(env.market.s.trades.size, 1);
  assert.equal(env.market.invariants().ok, true);
});
