// Security boundaries of the HTTP layer.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {startApp} from '../http-helpers.mjs';

test('host, content type, origin, idempotency key and body size are enforced', async () => {
  const t = await startApp({maxBodyBytes: 64 * 1024});
  try {
    const token = await t.login('u-buyer-food'), body = {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '1'};
    assert.equal((await t.req('GET', '/api/v1/market/status', undefined, {headers: {host: 'evil.example'}})).json.error.code, 'HOST_NOT_ALLOWED');
    assert.equal((await t.req('POST', '/api/v1/orders', body, {token, key: null})).json.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
    assert.equal((await t.req('POST', '/api/v1/orders', body, {token, headers: {'content-type': 'text/plain'}})).status, 415);
    assert.equal((await t.req('POST', '/api/v1/orders', body, {token, headers: {origin: 'https://evil.example'}})).json.error.code, 'CROSS_ORIGIN_MUTATION_REFUSED');
    assert.equal((await t.req('POST', '/api/v1/orders', body, {token, headers: {origin: 'http://127.0.0.1:' + t.port}})).status, 200);
    assert.equal((await t.req('POST', '/api/v1/orders', undefined, {token, raw: '{bad json'})).json.error.code, 'INVALID_JSON');
    assert.equal((await t.req('POST', '/api/v1/orders', undefined, {token, raw: JSON.stringify({pad: 'x'.repeat(70 * 1024)})})).status, 413);
    assert.equal((await t.req('POST', '/api/v1/orders', Object.assign({}, body, {admin: true}), {token})).json.error.code, 'INVALID_INPUT:payload.admin:UNKNOWN_FIELD');
    assert.equal((await t.req('POST', '/api/v1/orders', undefined, {token, raw: '{"__proto__":{"isAdmin":true},"asset_id":"AST-000004"}'})).json.error.code, 'INVALID_INPUT:payload.__proto__:UNKNOWN_FIELD');
    assert.equal(({}).isAdmin, undefined);
  } finally { await t.close(); }
});

test('sessions: unauthenticated, forged and expired tokens; logout', async () => {
  let now = Date.parse('2026-11-30T00:00:00Z');
  const t = await startApp({clock: () => now, sessionTtlMs: 60_000});
  try {
    assert.equal((await t.req('GET', '/api/v1/portfolio', undefined, {headers: {authorization: 'Bearer ' + 'a'.repeat(64)}})).status, 401);
    assert.equal((await t.req('GET', '/api/v1/portfolio', undefined, {headers: {authorization: 'Basic abc'}})).status, 401);
    assert.equal((await t.req('POST', '/api/v1/session/demo-login', {user_id: 'root'}, {key: null})).json.error.code, 'UNKNOWN_SANDBOX_PERSONA');
    const token = await t.login('u-buyer-food');
    assert.equal((await t.req('GET', '/api/v1/portfolio', undefined, {token})).status, 200);
    now += 61_000;
    assert.equal((await t.req('GET', '/api/v1/portfolio', undefined, {token})).status, 401, 'expired');
    const t2 = await t.login('u-buyer-food');
    await t.req('POST', '/api/v1/session/logout', {}, {token: t2});
    assert.equal((await t.req('GET', '/api/v1/portfolio', undefined, {token: t2})).status, 401, 'logged out');
  } finally { await t.close(); }
});

test('RBAC, tenant isolation and IDOR', async () => {
  const t = await startApp();
  try {
    const buyer = await t.login('u-buyer-food'), other = await t.login('u-buyer-trade'), seller = await t.login('u-seller-farm');
    for (const [path, body] of [['/api/v1/admin/funds/mint', {tenant_id: 'T-FOOD', currency: 'SIM-USDC', amount: '1'}], ['/api/v1/admin/market/halt', {reason: 'not my job at all'}],
      ['/api/v1/admin/naft/relay-event', {bundle_event_id: 'naft-export-0001'}], ['/api/v1/risk/reverifications/RVR-000001/decision', {decision: 'RESUME', reason: 'x'.repeat(30)}],
      ['/api/v1/assets', {}], ['/api/v1/evidence/import', {bundle_package_hash: 'a'.repeat(64)}]]) {
      assert.equal((await t.req('POST', path, body, {token: buyer})).status, 403, path);
    }
    for (const path of ['/api/v1/risk/alerts', '/api/v1/audit/events', '/api/v1/admin/invariants', '/api/v1/risk/reverifications']) assert.equal((await t.req('GET', path, undefined, {token: buyer})).status, 403, path);
    const order = (await t.req('POST', '/api/v1/orders', {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '2'}, {token: buyer})).json.result;
    const stl = order.trades[0].settlement_id;
    assert.equal((await t.req('GET', '/api/v1/settlements/' + stl, undefined, {token: other})).status, 404, 'other tenant cannot read a settlement');
    assert.equal((await t.req('GET', '/api/v1/settlements/' + stl, undefined, {token: seller})).status, 200, 'counterparty can');
    const resting = (await t.req('POST', '/api/v1/orders', {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '9', quantity: '1'}, {token: buyer})).json.result.order;
    assert.equal((await t.req('POST', '/api/v1/orders/' + resting.order_id + '/cancel', {}, {token: other})).json.error.code, 'ORDER_NOT_FOUND');
    const pOther = (await t.req('GET', '/api/v1/portfolio', undefined, {token: other})).json;
    assert.deepEqual([pOther.trades.length, pOther.orders.length, pOther.holdings.length], [0, 0, 0]);
    const book = (await t.req('GET', '/api/v1/market/orderbook/AST-000004?currency=SIM-USDC', undefined, {token: other})).json;
    assert.ok(book.bids.every(b => b.order_id === null), 'other tenants see prices and sizes, not order IDs');
    assert.ok(!(await t.req('GET', '/api/v1/market/trades')).text.includes('T-FOOD'), 'public trades are anonymised');
  } finally { await t.close(); }
});

test('internal impact-event endpoint: HMAC only, loopback only, replay-safe', async () => {
  const t = await startApp();
  try {
    const body = {event_id: 'naft:http-1', source: 'naft-core:Takzin1/NaFT', sequence: 1, type: 'EVIDENCE_REVOKED', reason: 'http test', subject: {claim_ids: ['NFTM-CLM-0002']}};
    const buyer = await t.login('u-buyer-food');
    assert.equal((await t.req('POST', '/api/v1/internal/impact-events', body, {token: buyer, headers: t.signed(body)})).json.error.code, 'USER_TOKENS_NOT_ACCEPTED_ON_INTERNAL_API');
    assert.equal((await t.req('POST', '/api/v1/internal/impact-events', body)).json.error.code, 'EVENT_TIMESTAMP_OUTSIDE_WINDOW');
    assert.equal((await t.req('POST', '/api/v1/internal/impact-events', body, {headers: Object.assign(t.signed(body), {'x-nftm-signature': '0'.repeat(64)})})).json.error.code, 'EVENT_SIGNATURE_INVALID');
    assert.equal((await t.req('POST', '/api/v1/internal/impact-events', body, {headers: t.signed(body, Date.now() - 10 * 60 * 1000)})).json.error.code, 'EVENT_TIMESTAMP_OUTSIDE_WINDOW');
    const tampered = Object.assign({}, body, {subject: {claim_ids: ['NFTM-CLM-0003']}});
    assert.equal((await t.req('POST', '/api/v1/internal/impact-events', tampered, {headers: t.signed(body)})).json.error.code, 'EVENT_SIGNATURE_INVALID');
    const ok = await t.req('POST', '/api/v1/internal/impact-events', body, {headers: t.signed(body)});
    assert.deepEqual([ok.status, ok.json.result.affected_assets], [200, ['AST-000002']]);
    const again = await t.req('POST', '/api/v1/internal/impact-events', body, {headers: t.signed(body)});
    assert.equal(again.json.result.idempotent_replay, true, 'same signed event delivered twice is applied once');
    const conflicting = Object.assign({}, body, {reason: 'different body, same event id'});
    assert.equal((await t.req('POST', '/api/v1/internal/impact-events', conflicting, {headers: t.signed(conflicting)})).status, 409);
  } finally { await t.close(); }
});

test('rate limiting returns 429 with Retry-After', async () => {
  const t = await startApp({rateLimit: {capacity: 5, refill_per_sec: 0.001}});
  try {
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push((await t.req('GET', '/api/v1/market/status')).status);
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
    const r = await t.req('GET', '/api/v1/market/status');
    assert.equal(r.headers['retry-after'], '1');
  } finally { await t.close(); }
});

test('security headers, static file allowlist and no HTML injection sinks in the client', async () => {
  const t = await startApp();
  try {
    const page = await t.req('GET', '/');
    assert.match(page.headers['content-security-policy'], /default-src 'self'; script-src 'self'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.match(page.headers['x-nftm-sandbox'], /no-real-value/);
    for (const p of ['/../package.json', '/%2e%2e/package.json', '/app.js/../../package.json', '/.nftm-data/internal-event-secret']) assert.equal((await t.req('GET', p)).status, 404, p);
    assert.equal((await t.req('GET', '/app.js')).status, 200);
    const client = readdirSync(new URL('../../apps/market-web/', import.meta.url)).filter(f => f.endsWith('.js') || f.endsWith('.html')).map(f => readFileSync(new URL('../../apps/market-web/' + f, import.meta.url), 'utf8')).join('\n');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|\son[a-z]+\s*=\s*["']/.test(client), 'no HTML string sinks or inline handlers');
    // A hostile title is stored and returned as data only.
    const seller = await t.login('u-seller-farm');
    await t.req('POST', '/api/v1/evidence/import', {bundle_package_hash: (await import('../http-helpers.mjs')).fixtures.bundle.packages[6].envelope.package_hash}, {token: seller});
    const hostile = '<img src=x onerror=alert(1)>';
    const reg = await t.req('POST', '/api/v1/assets', {category: 'BIOCHAR', title: hostile, quantity: '1', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: 'x', vintage: 2026, project_id: 'PRJ-X', registry_serial: 'SYN-XSS-1', divisible: true,
      evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: (await import('../http-helpers.mjs')).fixtures.bundle.packages[6].envelope.package_hash, research_claim_id: 'NFTM-CLM-0007'}}, {token: seller});
    assert.equal(reg.json.result.asset.title, hostile);
    assert.equal(reg.headers['content-type'], 'application/json; charset=utf-8');
  } finally { await t.close(); }
});
