// Concurrent HTTP requests: double sale, double settlement, races with suspension, single-writer lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startApp} from '../http-helpers.mjs';

test('concurrent buyers on one indivisible serial lot: exactly one sale', async () => {
  const t = await startApp();
  try {
    const tokens = await Promise.all(['u-buyer-food', 'u-buyer-trade'].map(u => t.login(u)));
    const reqs = [];
    for (let i = 0; i < 40; i++) reqs.push(t.req('POST', '/api/v1/orders', {asset_id: 'AST-000002', side: 'BUY', currency: 'SIM-USDC', price: String(56 + (i % 5)), quantity: '40'}, {token: tokens[i % 2]}));
    const res = await Promise.all(reqs);
    const fills = res.filter(r => r.status === 200 && r.json.result.trades.length).length;
    assert.equal(fills, 1, 'one fill');
    assert.equal((await t.req('GET', '/api/v1/market/trades?asset_id=AST-000002')).json.trades.length, 1);
    assert.equal(t.market.invariants().ok, true);
  } finally { await t.close(); }
});

test('the same order submitted concurrently with one idempotency key executes once', async () => {
  const t = await startApp();
  try {
    const token = await t.login('u-buyer-food');
    const body = {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '3'};
    const res = await Promise.all(Array.from({length: 20}, () => t.req('POST', '/api/v1/orders', body, {token, key: 'same-key-000000001'})));
    assert.ok(res.every(r => r.status === 200));
    assert.equal(new Set(res.map(r => r.json.result.order.order_id)).size, 1);
    assert.equal((await t.req('GET', '/api/v1/market/trades?asset_id=AST-000004')).json.trades.length, 1);
  } finally { await t.close(); }
});

test('orders racing an evidence revocation: no fill on the asset after the suspension, conservation holds', async () => {
  const t = await startApp();
  try {
    const tokens = await Promise.all(['u-buyer-food', 'u-buyer-trade'].map(u => t.login(u)));
    const body = {event_id: 'naft:race-1', source: 'naft-core:Takzin1/NaFT', sequence: 1, type: 'EVIDENCE_REVOKED', reason: 'race test', subject: {claim_ids: ['NFTM-CLM-0001']}};
    const reqs = [];
    for (let i = 0; i < 60; i++) {
      if (i === 30) reqs.push(t.req('POST', '/api/v1/internal/impact-events', body, {headers: t.signed(body)}));
      reqs.push(t.req('POST', '/api/v1/orders', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', price: '14.20', quantity: '1'}, {token: tokens[i % 2]}));
    }
    const res = await Promise.all(reqs);
    const suspendedAt = t.market.s.audit.entries.find(e => e.action === 'INGEST_IMPACT_EVENT').seq;
    const tradesAfter = t.market.s.audit.entries.filter(e => e.action === 'PLACE_ORDER' && e.seq > suspendedAt && e.payload.summary && e.payload.summary.asset_id === 'AST-000001' && e.payload.summary.fills > 0);
    assert.equal(tradesAfter.length, 0, 'no fills recorded after the suspension entry');
    assert.ok(res.some(r => r.json && r.json.error && r.json.error.code === 'ASSET_NOT_TRADABLE'), 'later orders were refused');
    assert.equal(t.market.getAsset('AST-000001').market_status, 'SUSPENDED');
    assert.equal(t.market.orderBook('AST-000001', 'SIM-USDC').bids.length + t.market.orderBook('AST-000001', 'SIM-USDC').asks.length, 0, 'resting orders cancelled');
    assert.equal(t.market.invariants().ok, true);
  } finally { await t.close(); }
});

test('a second process cannot open the same journal (single-writer lock)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-lock-'));
  const start = () => spawn(process.execPath, ['apps/market-api/main.mjs', '--port', '0', '--data-dir', dir, '--seed', 'base'], {stdio: ['ignore', 'pipe', 'pipe']});
  const first = start();
  await new Promise((resolve, reject) => { first.stdout.on('data', d => { if (/research sandbox/.test(String(d))) resolve(); }); first.on('exit', c => reject(new Error('first exited ' + c))); });
  const second = start();
  const stderr = await new Promise(resolve => { let s = ''; second.stderr.on('data', d => { s += d; }); second.on('exit', () => resolve(s)); });
  assert.match(stderr, /JOURNAL_LOCKED_BY_ANOTHER_PROCESS/);
  first.kill('SIGTERM');
  await new Promise(r => first.on('exit', r));
  const third = start();
  await new Promise((resolve, reject) => { third.stdout.on('data', d => { if (/research sandbox/.test(String(d))) resolve(); }); third.on('exit', c => reject(new Error('third exited ' + c))); });
  third.kill('SIGTERM');
  await new Promise(r => third.on('exit', r));
});
