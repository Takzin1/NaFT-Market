// P83 over HTTP: the signed internal node-delta endpoint, the admin relay and the staff-only views.
import test from 'node:test';
import assert from 'node:assert/strict';
import {startApp, fixtures} from '../http-helpers.mjs';
import {toNodeDeltaEvent} from '../../adapters/naft-core/node-delta.mjs';

const scenario = id => fixtures.nodeDelta.scenarios.find(s => s.scenario_id === id);

test('node-delta events: HMAC-signed loopback only; relay, decision records and the impact view are staff-only', async () => {
  const t = await startApp();
  try {
    const admin = await t.login('u-admin'), risk = await t.login('u-risk'), buyer = await t.login('u-buyer-food');
    const body = toNodeDeltaEvent(scenario('S02-metadata'), {sequence: 1});
    assert.equal((await t.req('POST', '/api/v1/internal/node-delta-events', body, {key: null})).status, 401, 'unsigned');
    assert.equal((await t.req('POST', '/api/v1/internal/node-delta-events', body, {key: null, token: buyer, headers: t.signed(body)})).status, 403, 'user token refused');
    const ok = await t.req('POST', '/api/v1/internal/node-delta-events', body, {key: null, headers: t.signed(body)});
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.result.follow_up_assets, ['AST-000002']);
    assert.deepEqual(ok.json.result.affected_assets, []);
    const tampered = Object.assign({}, toNodeDeltaEvent(scenario('S01-withdraw'), {sequence: 2}));
    const headers = t.signed(tampered); tampered.reason = 'changed after signing';
    assert.equal((await t.req('POST', '/api/v1/internal/node-delta-events', tampered, {key: null, headers})).status, 401, 'signature covers the body');

    const relay = await t.req('POST', '/api/v1/admin/naft/relay-node-delta', {scenario_id: 'S01-withdraw'}, {token: admin});
    assert.equal(relay.status, 200);
    assert.deepEqual(relay.json.result.affected_assets, ['AST-000001']);
    assert.equal((await t.req('POST', '/api/v1/admin/naft/relay-node-delta', {scenario_id: 'S01-withdraw'}, {token: admin})).json.error.code, 'EVENT_ALREADY_RELAYED');
    assert.equal((await t.req('POST', '/api/v1/admin/naft/relay-node-delta', {scenario_id: 'S01-withdraw'}, {token: risk})).status, 403);

    const list = await t.req('GET', '/api/v1/risk/control-decisions', undefined, {token: risk});
    assert.equal(list.json.decisions.length, 2);
    const one = await t.req('GET', '/api/v1/risk/control-decisions/' + relay.json.result.decision_id, undefined, {token: risk});
    assert.equal(one.json.decision.record_hash, relay.json.result.decision_hash);
    const impact = await t.req('GET', '/api/v1/risk/assets/AST-000001/impact', undefined, {token: risk});
    assert.equal(impact.json.impact.market_status, 'SUSPENDED');
    assert.equal(impact.json.impact.decisions[0].decision, 'STOP');
    assert.equal((await t.req('GET', '/api/v1/risk/assets/AST-000001/impact', undefined, {token: buyer})).status, 403);
    assert.equal((await t.req('GET', '/api/v1/risk/control-decisions', undefined, {})).status, 401);
    const sc = await t.req('GET', '/api/v1/admin/naft/node-delta-scenarios', undefined, {token: admin});
    assert.equal(sc.json.scenarios.length, 10);
    assert.equal(sc.json.scenarios.find(s => s.scenario_id === 'S01-withdraw').relayed, true);
    // Public asset view exposes the epoch counters only (no paths, no claim-level analysis).
    const pub = await t.req('GET', '/api/v1/market/assets/AST-000001');
    assert.equal(pub.json.asset.evidence_epoch, 1);
    assert.ok(!JSON.stringify(pub.json).includes('naft:evidence'));
    const inv = await t.req('GET', '/api/v1/admin/invariants', undefined, {token: admin});
    assert.equal(inv.json.ok, true, JSON.stringify(inv.json.problems));
  } finally { await t.close(); }
});
