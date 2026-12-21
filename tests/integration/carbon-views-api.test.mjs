// Read-only routes behind the environmental value screens: the methodology registry, a record's what-if under other
// methodology versions, the research valuation (no observed market price, so the headline stays missing), the synthetic
// activities a sandbox seller may submit, and the bounded public market simulation.
import test from 'node:test';
import assert from 'node:assert/strict';
import {startApp} from '../http-helpers.mjs';

const result = r => { assert.equal(r.status, 200, r.text); return r.json.result ?? r.json; };
const REASON = 'Synthetic sandbox decision recorded for the test run.';

test('methodology registry: public list, every version of one methodology with its frozen pack and the changes, 404 for an unknown id', async t => {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const get = (path, token) => env.req('GET', '/api/v1' + path, undefined, {token});
  const list = result(await get('/methodologies'));
  assert.ok(list.methodologies.length >= 1);
  assert.match(list.note, /not an official methodology/);
  for (const m of list.methodologies) {
    assert.match(m.pack_hash, /^[0-9a-f]{64}$/);
    assert.ok(['PUBLIC_METHODOLOGY', 'RESEARCH_ASSUMPTION'].includes(m.provenance) || typeof m.provenance === 'string');
  }
  const ids = [...new Set(list.methodologies.map(m => m.methodology_id))];
  const multi = ids.find(id => list.methodologies.filter(m => m.methodology_id === id).length > 1);
  assert.ok(multi, 'the fixtures carry at least one methodology with two versions');
  const detail = result(await get('/methodologies/' + encodeURIComponent(multi)));
  assert.equal(detail.methodology_id, multi);
  assert.equal(detail.versions.length, list.methodologies.filter(m => m.methodology_id === multi).length);
  for (const v of detail.versions) {
    assert.equal(v.pack.methodology_version, v.methodology_version);
    // Every parameter carries its status and source; formulas are data in the pack, not code.
    const params = Object.values(v.pack.parameters);
    assert.ok(params.length >= 1);
    assert.ok(params.every(p => typeof p.status === 'string' && typeof p.source === 'string' && p.source.length > 0));
    assert.ok(Object.keys(v.pack.formulas).length >= 1);
  }
  assert.ok(detail.changes.length >= 1);
  assert.ok(detail.changes.every(c => c.methodology_id === multi && c.from !== c.to));
  assert.equal((await get('/methodologies/NO-SUCH-METHOD')).status, 404);
});

test('a record under every version of its methodology, and the research valuation without an observed price', async t => {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const [seller, buyer, admin, risk, auditor] = await Promise.all(['u-seller-farm', 'u-buyer-food', 'u-admin', 'u-risk', 'u-auditor'].map(env.login));
  const post = (path, body, token) => env.req('POST', '/api/v1' + path, body, {token});
  const get = (path, token) => env.req('GET', '/api/v1' + path, undefined, {token});
  // The seller reads the synthetic fixtures through the API; other roles cannot.
  const fx = result(await get('/sandbox/carbon-activities', seller));
  assert.match(fx.note, /Synthetic/);
  assert.equal((await get('/sandbox/carbon-activities', buyer)).status, 403);
  assert.equal((await get('/sandbox/carbon-activities')).status, 401);
  const rice = fx.activities.find(x => x.activity.activity_id === 'ACT-RICE-A1');
  assert.ok(rice.documents.length >= 1);
  const id = result(await post('/credits', rice, seller)).subject;
  // Before quantification there is no computed result to value.
  assert.equal(result(await get('/credits/' + id + '/valuation', seller)).status, 'NO_COMPUTED_ESTIMATE');
  const q = result(await post('/credits/' + id + '/transitions', {transition: 'QUANTIFY'}, seller)).credit.quantification;
  const impact = result(await get('/credits/' + id + '/methodology-impact', seller));
  assert.equal(impact.credit_id, id);
  assert.equal(impact.recorded_result_hash, q.result_hash);
  const used = impact.results.filter(r => r.used);
  assert.equal(used.length, 1);
  assert.equal(used[0].methodology_version, impact.used_version);
  assert.equal(used[0].result_hash, q.result_hash);
  assert.ok(impact.results.length >= 1);
  const v = result(await get('/credits/' + id + '/valuation', seller));
  assert.equal(v.valuation.market_price_status, 'MISSING');
  assert.equal(v.valuation.headline.total_value, null);
  assert.equal(v.valuation.headline.reason, 'MARKET_PRICE_MISSING');
  assert.equal(v.valuation.quantity.point, q.quantity);
  assert.equal(v.valuation.quantity.kind, 'RESEARCH_ESTIMATE');
  assert.deepEqual(v.sandbox_trades, []);
  assert.match(JSON.stringify(v.boundary), /not/i);
  // Parties and staff read these; another tenant gets 404, an anonymous caller 401.
  for (const token of [risk, auditor]) result(await get('/credits/' + id + '/methodology-impact', token));
  assert.equal((await get('/credits/' + id + '/methodology-impact', buyer)).status, 404);
  assert.equal((await get('/credits/' + id + '/valuation', buyer)).status, 404);
  assert.equal((await get('/credits/' + id + '/valuation')).status, 401);
  // After issuance, listing and a sandbox trade, the trade is shown but never used as a price.
  result(await post('/credits/' + id + '/transitions', {transition: 'REQUEST_VERIFICATION'}, seller));
  result(await post('/credits/' + id + '/decisions', {transition: 'VERIFY', reason: REASON, evidence: {statement_sha256: 'c'.repeat(64), attested_result_hash: q.result_hash}}, risk));
  result(await post('/credits/' + id + '/transitions', {transition: 'REQUEST_ISSUANCE', evidence: {registry_id: 'NFTM-MOCK-CREDIT-REGISTRY', requested_quantity: '60'}}, seller));
  result(await post('/admin/credit-registry/mock-step', {}, admin));
  result(await post('/admin/credit-registry/reconcile-mock', {}, risk));
  assert.equal(result(await post('/credits/' + id + '/transitions', {transition: 'LIST', evidence: {asset_id: 'AST-000004'}}, seller)).state, 'LISTED');
  const bought = await post('/orders', {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '5'}, buyer);
  assert.equal(result(bought).trades.length, 1);
  const after = result(await get('/credits/' + id + '/valuation', seller));
  assert.equal(after.sandbox_trades.length, 1);
  assert.equal(after.valuation.market_price_status, 'MISSING');
  assert.equal(after.valuation.headline.total_value, null);
  for (const tr of after.sandbox_trades) { assert.equal(tr.price_kind, 'MARKET_TRADE_SANDBOX'); assert.equal(tr.used_as_price, false); }
  assert.equal((await get('/credits/CRL-999999/methodology-impact', risk)).status, 404);
});

test('market simulation: public, seeded and repeatable, bounded query values, SIMULATION prices only, the quality comparison on request', async t => {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const get = path => env.req('GET', '/api/v1' + path);
  const a = result(await get('/research/market-simulation?seed=7&ticks=200&quality=80'));
  const b = result(await get('/research/market-simulation?seed=7&ticks=200&quality=80'));
  assert.deepEqual(a.simulation, b.simulation);
  assert.equal(a.compare, null);
  assert.match(JSON.stringify(a.boundary), /SIMULATION|simulat/i);
  assert.equal(a.simulation.lots.length, 1);
  assert.equal(a.simulation.lots[0].lot_id, 'LOT-A');
  assert.equal(a.simulation.assumptions.reference_price.kind, 'ASSUMPTION_NOT_MARKET_DATA');
  const c = result(await get('/research/market-simulation?seed=7&ticks=200&quality=80&compare=1'));
  assert.ok(Array.isArray(c.compare.rows) && c.compare.rows.length === 3);
  for (const [q, v] of [['ticks', '5'], ['ticks', '2001'], ['seed', '0'], ['seed', 'abc'], ['quality', '101'], ['quality', '-1'], ['discount_bps_per_point', '201'], ['min_quality', '1.5']]) {
    const r = await get('/research/market-simulation?' + q + '=' + encodeURIComponent(v));
    assert.equal(r.status, 400, q + '=' + v);
    assert.match(r.text, new RegExp('SIMULATION_QUERY_INVALID:' + q));
  }
  // The comparison (15 runs) is limited to 500 ticks; a single run may use up to 2000.
  assert.equal((await get('/research/market-simulation?ticks=501&compare=1')).status, 400);
  assert.equal((await get('/research/market-simulation?ticks=500&compare=1')).status, 200);
  assert.equal((await get('/research/market-simulation?ticks=2000')).status, 200);
  // A lot below the minimum quality gets no trades.
  const gated = result(await get('/research/market-simulation?seed=7&ticks=200&quality=30&min_quality=50'));
  assert.equal(gated.simulation.lots[0].trades, 0);
});
