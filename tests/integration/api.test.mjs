// HTTP API: contract, OpenAPI consistency and the DoD flow over real HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import {startApp, fixtures} from '../http-helpers.mjs';
import {ROUTES, buildOpenApi} from '../../apps/market-api/routes.mjs';
import {COMMAND_NAMES} from '../../packages/market-core/market-service.mjs';

test('OpenAPI is generated from the same route table the server uses', async () => {
  const t = await startApp();
  try {
    const spec = (await t.req('GET', '/api/v1/openapi.json')).json;
    assert.equal(spec.openapi, '3.1.0');
    const documented = Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map(m => m.toUpperCase() + ' ' + p)).sort();
    assert.deepEqual(documented, ROUTES.map(r => r.method + ' ' + r.path.replace(/:([a-z_]+)/g, '{$1}')).sort());
    for (const r of ROUTES.filter(x => x.command)) assert.ok(spec.paths[r.path.replace(/:([a-z_]+)/g, '{$1}')][r.method.toLowerCase()].parameters.some(p => p.name === 'Idempotency-Key' && p.required), r.path);
    assert.deepEqual(spec, buildOpenApi());
    for (const required of ['/api/v1/market/assets', '/api/v1/market/assets/{id}', '/api/v1/market/orderbook/{id}', '/api/v1/market/trades', '/api/v1/orders', '/api/v1/orders/{id}/cancel', '/api/v1/quotes',
      '/api/v1/portfolio', '/api/v1/wallet/balance', '/api/v1/settlements/simulate', '/api/v1/settlements/{id}', '/api/v1/evidence/import', '/api/v1/evidence/{id}', '/api/v1/internal/impact-events',
      '/api/v1/risk/alerts', '/api/v1/retirements/simulate', '/api/v1/audit/events']) assert.ok(spec.paths[required], required);
    const commandsWithRoutes = new Set(ROUTES.filter(r => r.command).map(r => r.command));
    const expectedInternalOnly = ['MAINTAIN_MARKET', 'PIN_EVIDENCE', 'RECORD_CHECKPOINT', 'SOURCE_HEARTBEAT'];
    assert.deepEqual(COMMAND_NAMES.filter(c => !commandsWithRoutes.has(c)).sort(), expectedInternalOnly, 'every user command reachable over HTTP');
    assert.ok(COMMAND_NAMES.includes('RECORD_CHECKPOINT') && !commandsWithRoutes.has('RECORD_CHECKPOINT'), 'checkpoints are recorded by the process only, never over HTTP');
    assert.ok(!commandsWithRoutes.has('MAINTAIN_MARKET'), 'automatic maintenance is process-only');
    assert.ok(!JSON.stringify(spec).toLowerCase().includes('production'), 'no production endpoint');
  } finally { await t.close(); }
});

test('DoD flow over HTTP: quote, buy, settle, relayed revocation, targeted suspension, re-verification', async () => {
  const t = await startApp();
  try {
    const buyer = await t.login('u-buyer-food'), admin = await t.login('u-admin'), risk = await t.login('u-risk'), seller = await t.login('u-seller-farm');
    const assets = (await t.req('GET', '/api/v1/market/assets')).json.assets;
    assert.equal(assets.length, 5);
    const quote = (await t.req('POST', '/api/v1/quotes', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', quantity: '5'}, {token: buyer})).json.result;
    assert.equal(quote.estimated_total, '71.213');
    const order = await t.req('POST', '/api/v1/orders', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', price: '14.20', quantity: '5', quote_id: quote.quote_id}, {token: buyer});
    assert.equal(order.status, 200);
    const trade = order.json.result.trades[0];
    assert.equal((await t.req('GET', '/api/v1/settlements/' + trade.settlement_id, undefined, {token: buyer})).json.settlement.status, 'SETTLED');
    const relay = await t.req('POST', '/api/v1/admin/naft/relay-event', {bundle_event_id: 'naft-export-0002'}, {token: admin});
    assert.deepEqual(relay.json.result.affected_assets, ['AST-000001']);
    assert.equal((await t.req('POST', '/api/v1/admin/naft/relay-event', {bundle_event_id: 'naft-export-0002'}, {token: admin})).json.error.code, 'EVENT_ALREADY_RELAYED');
    const after = (await t.req('GET', '/api/v1/market/assets')).json.assets;
    assert.deepEqual(after.filter(a => a.market_status === 'SUSPENDED').map(a => a.asset_id), ['AST-000001']);
    assert.equal((await t.req('GET', '/api/v1/market/trades?asset_id=AST-000001')).json.trades.length, 1);
    const successor = fixtures.bundle.successors.find(s => s.supersedes === fixtures.bundle.packages[0].envelope.package_hash && s.methodology_key === 'NAFT-SYNTHETIC@1');
    assert.equal((await t.req('POST', '/api/v1/evidence/import', {bundle_package_hash: successor.envelope.package_hash}, {token: seller})).status, 200);
    const rv = (await t.req('GET', '/api/v1/risk/reverifications', undefined, {token: risk})).json.reverifications[0];
    const d = await t.req('POST', '/api/v1/risk/reverifications/' + rv.request_id + '/decision', {decision: 'RESUME', reason: 'Successor package verified against the independent pin.'}, {token: risk});
    assert.equal(d.json.result.asset_resumed, true);
    const audit = (await t.req('GET', '/api/v1/audit/events?limit=500', undefined, {token: risk})).json;
    assert.equal(audit.verification.status, 'VALID');
    assert.ok(audit.events.some(e => e.action === 'INGEST_IMPACT_EVENT' && e.actor === 'internal:naft-relay'));
    assert.equal((await t.req('GET', '/api/v1/admin/invariants', undefined, {token: admin})).json.ok, true);
  } finally { await t.close(); }
});

test('public reads, authenticated reads, evidence view redaction and error mapping', async () => {
  const t = await startApp();
  try {
    assert.equal((await t.req('GET', '/api/v1/market/orderbook/AST-000001?currency=SIM-USDC')).json.asks.length, 1);
    assert.equal((await t.req('GET', '/api/v1/portfolio')).status, 401);
    assert.equal((await t.req('GET', '/api/v1/market/assets/AST-999999')).json.error.code, 'ASSET_NOT_FOUND');
    assert.equal((await t.req('GET', '/api/v1/nope')).status, 404);
    assert.equal((await t.req('DELETE', '/api/v1/market/assets')).status, 405);
    const token = await t.login('u-buyer-trade');
    const ev = await t.req('GET', '/api/v1/evidence/' + fixtures.bundle.packages[0].envelope.package_hash, undefined, {token});
    assert.equal(ev.status, 200);
    assert.ok(!/FARMER-DEMO|FIELD-NFTM|normalized_data|area_ha/.test(ev.text), 'no farmer, raw field id or observation data');
    assert.equal((await t.req('GET', '/api/v1/evidence/not-a-hash', undefined, {token})).status, 400);
    const wallet = (await t.req('GET', '/api/v1/wallet/balance', undefined, {token})).json;
    assert.deepEqual([wallet.simulated, wallet.real_stablecoin, wallet.balances['SIM-USDC'].available], [true, false, '20000']);
    assert.equal((await t.req('GET', '/api/v1/market/status')).json.settlement_mode, 'SIMULATED');
  } finally { await t.close(); }
});
