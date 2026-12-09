// Phase IV over HTTP: DvP routes, outbox delivery to mock providers, signed internal notices, reconciliation with provider
// statements, the read-only auditor, re-verification, and the signed evidence bundle with its independent CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {startApp} from '../http-helpers.mjs';
import {signEvent} from '../../packages/risk-engine/risk.mjs';
import {settlementNoticeKey} from '../../apps/market-api/server.mjs';
import {verifySettlementBundle} from '../../packages/settlement-engine/evidence-bundle.mjs';

const CLI = fileURLToPath(new URL('../../scripts/settlement/verify-settlement-bundle.mjs', import.meta.url));
const result = r => { assert.equal(r.status, 200, r.text); return r.json.result ?? r.json; };

async function fixture(t) {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const names = ['u-seller-farm', 'u-buyer-food', 'u-admin', 'u-risk', 'u-risk-appeal', 'u-auditor', 'u-buyer-trade'];
  const [seller, buyer, admin, risk, riskPeer, auditor, outsider] = await Promise.all(names.map(env.login));
  const post = (path, body, token, opts = {}) => env.req('POST', '/api/v1' + path, body, {token, ...opts});
  const get = (path, token) => env.req('GET', '/api/v1' + path, undefined, {token});
  const open = async method => {
    const proposed = result(await post('/dvp-settlements', {asset_id: 'AST-000001', quantity: '2', buyer_tenant: 'T-FOOD', currency: 'SIM-USDC', price: '14.2', method,
      deadline_ms: Date.now() + 3600000}, seller)).settlement;
    const accepted = result(await post('/dvp-settlements/' + proposed.dvp_id + '/accept', {}, buyer)).settlement;
    return result(await post('/dvp-settlements/' + accepted.dvp_id + '/execute', {expected_context_hash: accepted.context_hash}, admin));
  };
  const step = async (dvpId, scenario) => { const r = await post('/admin/settlement/mock-provider-step', {dvp_id: dvpId, scenario}, admin); assert.equal(r.status, 200, r.text); return r.json; };
  return {...env, seller, buyer, admin, risk, riskPeer, auditor, outsider, post, get, open, step};
}

test('DvP over HTTP: execute once, deliver the instruction through the outbox, settle by provider notices on the signed path', async t => {
  const f = await fixture(t);
  const exec = await f.open('ESCROW');
  const id = exec.settlement.dvp_id;
  assert.equal(exec.settlement.status, 'EXECUTING');
  // The instruction reached the provider once; a redelivery (maintenance tick, restart) is recognised as a duplicate.
  const provider = f.app.settlementProviders.ESCROW;
  assert.equal(provider.getStatus(id).status, 'SUBMITTED');
  assert.deepEqual(f.app.settlementRelay.deliverPending().map(d => d.delivery), ['DUPLICATE_DELIVERY_IGNORED']);
  // Executing again is refused by state, not by the provider.
  const again = await f.post('/dvp-settlements/' + id + '/execute', {expected_context_hash: exec.settlement.context_hash}, f.admin);
  assert.deepEqual([again.status, again.json.error.code], [409, 'DVP_NOT_EXECUTABLE']);
  // Parties see it; other tenants get the 404 of a missing id.
  assert.equal((await f.get('/dvp-settlements/' + id, f.buyer)).json.settlement.status, 'EXECUTING');
  const hidden = await f.get('/dvp-settlements/' + id, f.outsider), missing = await f.get('/dvp-settlements/DVP-999999', f.outsider);
  assert.deepEqual([hidden.status, hidden.json.error.code], [missing.status, missing.json.error.code]);
  assert.equal(hidden.status, 404);
  assert.deepEqual((await f.get('/dvp-settlements', f.outsider)).json.settlements, []);

  const accepted = await f.step(id, 'ACCEPT');
  assert.equal(accepted.provider, 'MOCK');
  assert.equal(accepted.result.notices.length, 1);
  const final = await f.step(id, 'FINALIZE');
  assert.equal(final.result.notices[0].result.effect, 'POST_FINAL_SETTLEMENT');
  assert.equal(f.market.s.dvpSettlements.get(id).status, 'SETTLED');
  // An identical redelivery returns the first result; a contradicting notice with the same id is recorded, not dropped.
  const dup = await f.step(id, 'DUPLICATE');
  assert.equal(dup.result.notices[0].result.idempotent_replay, true);
  const conflict = await f.step(id, 'CONFLICT');
  assert.equal(conflict.result.notices[0].result.effect, 'NOTICE_CONFLICT');
  assert.equal(f.market.s.dvpSettlements.get(id).status, 'SETTLED');
  assert.equal(f.market.s.ledger.entries.filter(e => e.kind === 'SETTLEMENT' && e.ref === id).length, 2, 'both legs posted once');
  assert.equal(f.market.invariants().ok, true);
});

test('internal settlement-notice endpoint: only the settlement-specific HMAC key, loopback, no user tokens', async t => {
  const f = await fixture(t);
  const exec = await f.open('EXTERNAL_REGISTRY');
  const body = {notice_id: 'SYN-STN-HTTP-0001', provider_id: exec.settlement.provider_id, dvp_id: exec.settlement.dvp_id, instruction_id: exec.instruction.instruction_id, sequence: 1, kind: 'ACCEPTED'};
  const send = (headers, token) => f.req('POST', '/api/v1/internal/settlement-notices', body, {headers, token, key: null});
  const ts = Date.now();
  // The general internal key (used for impact events) cannot sign a settlement notice.
  const wrongKey = await send({'x-nftm-timestamp': String(ts), 'x-nftm-signature': signEvent(f.secret, ts, body)});
  assert.deepEqual([wrongKey.status, wrongKey.json.error.code], [401, 'EVENT_SIGNATURE_INVALID']);
  const key = settlementNoticeKey(f.secret), good = {'x-nftm-timestamp': String(ts), 'x-nftm-signature': signEvent(key, ts, body)};
  const withToken = await send(good, f.admin);
  assert.deepEqual([withToken.status, withToken.json.error.code], [403, 'USER_TOKENS_NOT_ACCEPTED_ON_INTERNAL_API']);
  const stale = await send({'x-nftm-timestamp': String(ts - 10 * 60 * 1000), 'x-nftm-signature': signEvent(key, ts - 10 * 60 * 1000, body)});
  assert.deepEqual([stale.status, stale.json.error.code], [401, 'EVENT_TIMESTAMP_OUTSIDE_WINDOW']);
  const okNotice = await send(good);
  assert.equal(okNotice.status, 200, okNotice.text);
  assert.equal(f.market.s.dvpNotices.get('SYN-STN-HTTP-0001').kind, 'ACCEPTED');
  // A notice that fails the schema is refused before the command.
  const bad = {...body, notice_id: 'not-a-notice'};
  const badRes = await f.req('POST', '/api/v1/internal/settlement-notices', bad, {headers: {'x-nftm-timestamp': String(ts), 'x-nftm-signature': signEvent(key, ts, bad)}, key: null});
  assert.equal(badRes.status, 400);
  assert.equal(f.market.invariants().ok, true);
});

test('reconciliation with mock provider statements, two-person resolution and the read-only auditor', async t => {
  const f = await fixture(t);
  const exec = await f.open('ESCROW');
  const id = exec.settlement.dvp_id;
  await f.step(id, 'ACCEPT');
  await f.step(id, 'FINALIZE');
  await f.step(id, 'DOUBLE_PAY');        // the provider statement now shows a second payment for the same settlement
  const run = await f.post('/admin/settlement/reconcile-mock', {method: 'ESCROW'}, f.admin);
  assert.equal(run.status, 200, run.text);
  assert.equal(run.json.statements, 'MOCK');
  const view = result(await f.get('/reconciliation', f.auditor));
  const exception = view.exceptions.find(x => x.dvp_id === id && x.kind === 'DOUBLE_POSTING');
  assert.ok(exception, JSON.stringify(view.exceptions.map(x => [x.kind, x.dvp_id])));
  assert.equal(exception.status, 'OPEN');
  // The auditor reads settlements, reconciliation, re-verification and evidence, and can change nothing.
  assert.equal((await f.get('/dvp-settlements', f.auditor)).json.settlements.length, 1);
  for (const [path, body] of [['/dvp-settlements', {}], ['/reconciliation/runs', {}], ['/reconciliation/exceptions/' + exception.exception_id + '/propose', {outcome: 'ACKNOWLEDGE'}],
    ['/admin/settlement/mock-provider-step', {dvp_id: id, scenario: 'ACCEPT'}]]) {
    const r = await f.post(path, body, f.auditor);
    assert.deepEqual([r.status, r.json.error.code], [403, 'ROLE_BLOCKED'], path);
  }
  assert.equal((await f.get('/admin/invariants', f.auditor)).status, 403, 'operator diagnostics stay with operators');
  assert.equal((await f.get('/reconciliation', f.buyer)).status, 403);
  // Resolution needs two different risk officers.
  const proposed = await f.post('/reconciliation/exceptions/' + exception.exception_id + '/propose', {outcome: 'ACKNOWLEDGE', reason: 'DIFFERENCE_EXPLAINED', evidence_reference: 'e'.repeat(64)}, f.risk);
  assert.equal(proposed.status, 200, proposed.text);
  const self = await f.post('/reconciliation/exceptions/' + exception.exception_id + '/approve', {decision: 'APPROVE'}, f.risk);
  assert.deepEqual([self.status, self.json.error.code], [403, 'SECOND_PERSON_REQUIRED']);
  const approved = await f.post('/reconciliation/exceptions/' + exception.exception_id + '/approve', {decision: 'APPROVE'}, f.riskPeer);
  assert.equal(approved.status, 200, approved.text);
  assert.equal(f.market.s.dvpExceptions.get(exception.exception_id).status, 'RESOLVED');
  assert.equal(f.market.invariants().ok, true);
});

test('re-verification and the signed evidence bundle: verified by a pinned key, tampering and unknown keys fail, CLI exit codes', async t => {
  const f = await fixture(t);
  const exec = await f.open('INTERNAL_ATOMIC');
  const id = exec.settlement.dvp_id;
  assert.equal(exec.settlement.status, 'SETTLED');
  const rv = result(await f.get('/dvp-settlements/' + id + '/reverification', f.buyer)).reverification;
  assert.equal(rv.historical.validity, 'VALID_WHEN_PREPARED');
  assert.equal(rv.finalized_trade_unchanged, true);
  assert.equal(rv.current.conformity, 'CONFORMING');

  const providers = result(await f.get('/settlement/providers', f.buyer));
  for (const p of providers.providers.concat(providers.support)) {
    assert.equal(p.real_value, false, p.provider_id);
    assert.ok(['MOCK', 'LOCAL_RESEARCH'].includes(p.integration), p.provider_id);
  }
  assert.ok(providers.candidates.length >= 1 && providers.candidates.every(c => c.status === 'CANDIDATE_NOT_INTEGRATED' && /^NONE/.test(c.integration)));
  const pinned = {[providers.evidence_signing_key.key_id]: providers.evidence_signing_key.public_key};

  assert.equal((await f.get('/dvp-settlements/' + id + '/evidence', f.outsider)).status, 404);
  const {bundle} = result(await f.get('/dvp-settlements/' + id + '/evidence', f.auditor));
  const journal = f.market.journal.read();
  const report = verifySettlementBundle(bundle, {trustedKeys: pinned, journal});
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.checks));
  assert.ok(report.checks.every(c => c.status === 'PASS'), JSON.stringify(report.checks));
  assert.ok(bundle.body.journal.refs.length >= 3);
  // Tampering with the body, an unknown key, and a broken journal are each detected.
  const tampered = structuredClone(bundle);
  tampered.body.settlement.buyer_pays_minor = String(BigInt(tampered.body.settlement.buyer_pays_minor) - 1n);
  assert.deepEqual(verifySettlementBundle(tampered, {trustedKeys: pinned}).failed.sort(), ['AMOUNTS', 'BODY_HASH', 'SETTLEMENT_LEGS']);
  const unknown = verifySettlementBundle(bundle, {trustedKeys: {}});
  assert.deepEqual(unknown.failed.sort(), ['SIGNATURE', 'TRUSTED_KEY']);
  const relabelled = {...structuredClone(bundle), public_key: 'A'.repeat(43)};
  assert.equal(verifySettlementBundle(relabelled, {trustedKeys: pinned}).verdict, 'PASS', 'the key inside the bundle is never trusted on its own');
  const brokenJournal = journal.map(r => ({...r}));
  brokenJournal[0] = {...brokenJournal[0], ts: 'changed'};
  assert.deepEqual(verifySettlementBundle(bundle, {trustedKeys: pinned, journal: brokenJournal}).failed, ['JOURNAL_REFERENCES']);
  assert.match(report.boundary, /does not show/);

  const dir = mkdtempSync(join(tmpdir(), 'nftm-bundle-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, 'bundle.json'), JSON.stringify(bundle));
  writeFileSync(join(dir, 'tampered.json'), JSON.stringify(tampered));
  writeFileSync(join(dir, 'keys.json'), JSON.stringify(pinned));
  writeFileSync(join(dir, 'journal.jsonl'), journal.map(r => JSON.stringify(r)).join('\n') + '\n');
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], {encoding: 'utf8'});
  const pass = run(join(dir, 'bundle.json'), '--trusted-keys', join(dir, 'keys.json'), '--journal', join(dir, 'journal.jsonl'), '--out', join(dir, 'report.json'));
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(JSON.parse(pass.stdout).verdict, 'PASS');
  const fail = run(join(dir, 'tampered.json'), '--trusted-keys', join(dir, 'keys.json'));
  assert.equal(fail.status, 1);
  assert.equal(JSON.parse(fail.stdout).verdict, 'FAIL');
  assert.equal(run(join(dir, 'bundle.json')).status, 2, 'trusted keys are required');
  assert.equal(run(join(dir, 'missing.json'), '--trusted-keys', join(dir, 'keys.json')).status, 2);
});
