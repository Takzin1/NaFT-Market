// PROJECT VERITAS Gate B-3: execution version 5 ("fencing required"). Under version 5 the fences that version 4
// allowed to be omitted are required, a two-person approval is bound to the revision it was proposed on, and a held
// settlement is not released while a linked credit is disputed. Version 4 journals replay unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MarketService, COMMAND_NAMES, commandSchema, V5_REQUIRED_FENCES} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {stateHash} from '../../packages/market-core/snapshot.mjs';
import {TENANTS} from '../../apps/market-api/sandbox-config.mjs';
import {A, REASON} from '../helpers.mjs';
import {rightsEnvironment} from '../veritas-helpers.mjs';

const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const ASSET = 'AST-000004';
const errOf = fn => { try { fn(); } catch (e) { return {code: e.code, status: e.status, detail: e.detail}; } return null; };
const codeOf = fn => (errOf(fn) || {}).code ?? null;
const FIELD_DOC = DOCS.find(d => d.activity_id === 'ACT-RICE-A1' && d.type === 'field_record');

test('every optional fence of version 4 is listed as required under version 5', () => {
  const optional = {};
  for (const name of COMMAND_NAMES) {
    const sch = commandSchema(name), props = sch.properties || {}, req = sch.required || [];
    for (const f of ['expected_epoch', 'expected_revision']) if (props[f] && !req.includes(f)) optional[name] = f;
  }
  assert.deepEqual(optional, {...V5_REQUIRED_FENCES});
});

test('a fenced market journals every command as version 5 and refuses decisions without their fence (428)', async () => {
  const env = await rightsEnvironment({config: {fencing: 'REQUIRED'}});
  const {market, journal, ex, submit, rev} = env;
  assert.deepEqual(market.fencingStatus(), {required: true, version: 5, source: 'CONFIG'});
  assert.ok(journal.read().every(r => r.execution_version === 5));
  const cid = submit('ACT-RICE-A1');
  assert.deepEqual(errOf(() => ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'QUANTIFY'})), {code: 'FENCE_REQUIRED:expected_revision', status: 428, detail: undefined});
  assert.equal(codeOf(() => ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'QUANTIFY', expected_revision: rev(cid) - 1})), 'CREDIT_REVISION_STALE');
  assert.equal(ex(A.seller, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition: 'QUANTIFY', expected_revision: rev(cid)}).state, 'QUANTIFIED');
  assert.equal(codeOf(() => ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: cid, document: {...FIELD_DOC, note: 'Synthetic correction.'}, reason: REASON})), 'FENCE_REQUIRED:expected_revision');
  assert.equal(codeOf(() => ex(A.risk, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition: 'VERIFY', reason: REASON, evidence: {statement_sha256: 'c'.repeat(64), attested_result_hash: 'd'.repeat(64)}})), 'FENCE_REQUIRED:expected_revision');
  // A rejected command is journalled as version 5 as well, so a replay refuses it the same way.
  assert.equal(journal.read().at(-1).execution_version, 5);
  assert.ok(journal.read().at(-1).rejected);
});

test('stale approval: a decision proposed before the record changed cannot be approved by a second person', async () => {
  for (const fencing of [undefined, 'REQUIRED']) {
    const env = await rightsEnvironment({config: fencing ? {fencing} : {}});
    const {market, ex, submit, staff, toIssued, reconcile2, tick, state, rev} = env;
    const f = cid => fencing ? {expected_revision: rev(cid)} : {};
    const cid = submit('ACT-RICE-A1');
    toIssued(cid); tick(); reconcile2();
    ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: cid, document: {...FIELD_DOC, note: 'Synthetic correction one.'}, reason: REASON, ...f(cid)});
    assert.equal(state(cid), 'DISPUTED');
    // Risk proposes INVALIDATE; then the registrant corrects the evidence; then a second staff member approves.
    assert.equal(staff(cid, 'INVALIDATE').status, 'PROPOSED');
    const proposedOn = rev(cid);
    ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: cid, document: {...FIELD_DOC, note: 'Synthetic correction two.'}, reason: REASON, ...f(cid)});
    if (!fencing) {
      // Version 4 (kept for its journals): the approval goes through on the changed record. This is the gap version 5 closes.
      assert.equal(staff(cid, 'INVALIDATE', undefined, A.admin).state, 'INVALIDATED');
      continue;
    }
    assert.deepEqual(errOf(() => staff(cid, 'INVALIDATE', undefined, A.admin)), {code: 'CREDIT_APPROVAL_STALE', status: 409, detail: ['proposed on revision ' + proposedOn, 'current ' + rev(cid)]});
    assert.equal(state(cid), 'DISPUTED');
    // The same person cannot approve their own proposal; a new proposal on the current record can be approved.
    const again = staff(cid, 'INVALIDATE');
    assert.equal(again.status, 'PROPOSED');
    assert.equal(market.s.credits.get(cid).pending_decision.replaced_stale, true);
    assert.equal(codeOf(() => staff(cid, 'INVALIDATE')), 'CREDIT_SECOND_APPROVER_REQUIRED');
    assert.equal(staff(cid, 'INVALIDATE', undefined, A.admin).state, 'INVALIDATED');
    assert.deepEqual(market.s.credits.get(cid).history.at(-1).approvers, ['u-risk', 'u-admin']);
  }
});

test('trading resumption and held-settlement release need the current epoch; release waits for the credit rights', async () => {
  const env = await rightsEnvironment({config: {fencing: 'REQUIRED'}});
  const {market, ex, mock, submit, party, staff, toIssued, reconcile2, tick, state} = env;
  const cid = submit('ACT-RICE-A1');
  toIssued(cid); tick(); reconcile2();
  party(cid, 'LIST', {asset_id: ASSET});
  // A trade whose settlement fails once stays pending; the dispute then puts it on hold.
  ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const sell = [...market.s.orders.values()].find(o => o.asset_id === ASSET && o.side === 'SELL' && o.status === 'OPEN');
  const trade = ex(A.buyer, 'PLACE_ORDER', {asset_id: ASSET, side: 'BUY', currency: sell.currency, price: market.orderView(sell, sell.tenant).price, quantity: '1'}).trades[0];
  mock.alterEntry(market.s.credits.get(cid).registry.registry_reference, {holder_tenant: 'T-TRADE'});
  tick();
  reconcile2();
  assert.equal(state(cid), 'DISPUTED');
  assert.equal(market.s.settlements.get(trade.settlement_id).status, 'ON_HOLD');
  const epoch = market.epochOf(ASSET);
  const release = extra => ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: trade.settlement_id, action: 'RELEASE', reason: REASON, ...extra});
  assert.deepEqual(errOf(() => release({})), {code: 'FENCE_REQUIRED:expected_epoch', status: 428, detail: undefined});
  assert.equal(codeOf(() => release({expected_epoch: epoch - 1})), 'STALE_EVIDENCE_EPOCH');
  assert.equal(codeOf(() => release({expected_epoch: epoch})), 'ASSET_STILL_SUSPENDED');
  assert.equal(codeOf(() => ex(A.buyer, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: trade.settlement_id, action: 'RELEASE', reason: REASON, expected_epoch: epoch})), 'ROLE_BLOCKED');
  const rvr = [...market.s.reverifications.values()].find(r => r.asset_id === ASSET && r.status === 'OPEN');
  const resume = extra => ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rvr.request_id, decision: 'RESUME', reason: REASON, ...extra});
  assert.equal(codeOf(() => resume({})), 'FENCE_REQUIRED:expected_epoch');
  assert.equal(codeOf(() => resume({expected_epoch: epoch + 1})), 'STALE_EVIDENCE_EPOCH');
  assert.deepEqual(errOf(() => resume({expected_epoch: market.epochOf(ASSET)})).detail, ['CREDIT_RIGHTS_RESTORED']);
  // Defense in depth: even if the asset were listable while its credit is disputed, the release is refused.
  const asset = market.s.assets.get(ASSET);
  market.s.assets.set(ASSET, {...asset, market_status: 'LISTABLE'});
  assert.equal(codeOf(() => release({expected_epoch: market.epochOf(ASSET)})), 'CREDIT_RIGHTS_NOT_RESTORED');
  market.s.assets.set(ASSET, asset);
  // Unwinding is always allowed with the current epoch.
  assert.equal(ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: trade.settlement_id, action: 'UNWIND', reason: REASON, expected_epoch: market.epochOf(ASSET)}).status ?? market.s.settlements.get(trade.settlement_id).status, 'UNWOUND');
  // The registry is corrected; two people restore; trading resumes with the current epoch.
  mock.alterEntry(market.s.credits.get(cid).registry.registry_reference, {holder_tenant: 'T-FARM'});
  tick();
  reconcile2();
  staff(cid, 'RESTORE');
  assert.equal(staff(cid, 'RESTORE', undefined, A.admin).state, 'LISTED');
  assert.equal(resume({expected_epoch: market.epochOf(ASSET)}).status, 'RESOLVED_RESUME');
  assert.equal(market.s.assets.get(ASSET).market_status, 'LISTABLE');
  assert.deepEqual(market.invariants().problems, []);
});

test('no downgrade: a journal with version 5 lines keeps fencing on after a restart, and replays to the same state', async () => {
  const journal = new MemoryJournal();
  const env = await rightsEnvironment({journal, config: {fencing: 'REQUIRED'}});
  const cid = env.submit('ACT-RICE-A1');
  env.party(cid, 'QUANTIFY');
  const reopened = new MarketService({tenants: TENANTS, config: {institutional: true}, journal, clock: () => env.clock.now});
  assert.deepEqual(reopened.fencingStatus(), {required: true, version: 5, source: 'JOURNAL'});
  assert.equal(stateHash(reopened.s), stateHash(env.market.s));
  assert.equal(codeOf(() => reopened.execute(A.seller, {type: 'REQUEST_CREDIT_TRANSITION', payload: {credit_id: cid, transition: 'REQUEST_VERIFICATION'}, idempotency_key: 'veritas-reopen-000001'})), 'FENCE_REQUIRED:expected_revision');
  assert.equal(journal.read().at(-1).execution_version, 5);
});
