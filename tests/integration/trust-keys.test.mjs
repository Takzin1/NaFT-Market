// PROJECT VERITAS Gate C in the market: anchor-certified registration and rotation, the key history,
// replay with and without the same anchors, and checkpoint statements. Keys are generated at run time.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {stateHash} from '../../packages/market-core/snapshot.mjs';
import {signBody, registrationProof} from '../../packages/evidence-gateway/signed-transport.mjs';
import {makeAnchor, issueCertificate, possessionProof, publicKeyOf, keyIdOf} from '../../packages/trust-infrastructure/trust-domains.mjs';
import {verifyHistory, acceptsSignature} from '../../packages/trust-infrastructure/key-history.mjs';
import {signCheckpoint, verifyCheckpoints} from '../../packages/trust-infrastructure/signed-checkpoints.mjs';
import {buildHistory} from '../../packages/trust-infrastructure/key-history.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, actorOf, RELAY_ACTOR} from '../../apps/market-api/sandbox-config.mjs';
import {toNodeDeltaEvent} from '../../adapters/naft-core/node-delta.mjs';
import {startApp} from '../http-helpers.mjs';

const fixtures = loadNaftFixtures();
const T0 = Date.parse('2026-12-01T01:00:00Z');
const newKey = () => generateKeyPairSync('ed25519').privateKey;
const scenario = id => fixtures.nodeDelta.scenarios.find(s => s.scenario_id === id);
const anchorKey = newKey(), registryAnchorKey = newKey();
const ANCHORS = Object.freeze([makeAnchor({domain: 'NAFT_EVIDENCE', publicKey: publicKeyOf(anchorKey), channel: 'OPERATOR_PINNED_FILE', pinnedAtMs: T0}),
  makeAnchor({domain: 'REGISTRY_STATEMENT', publicKey: publicKeyOf(registryAnchorKey), channel: 'OPERATOR_PINNED_FILE', pinnedAtMs: T0})]);
let n = 0;
const key = p => p + '-' + String(++n).padStart(8, '0');

function market({journal = new MemoryJournal(), anchors = ANCHORS, seed = true} = {}) {
  const clock = {now: T0};
  const m = new MarketService({tenants: TENANTS, journal, clock: () => clock.now, config: anchors ? {trust_anchors: anchors} : {}});
  if (seed) seedSandbox(m, {level: 'demo', fixtures, keyPrefix: 'trustseed'});
  let seq = 0;
  const event = (id, signer, signedAtMs = clock.now) => {
    const body = toNodeDeltaEvent(scenario(id), {sequence: seq + 1});
    body.evidence_signature = signBody(body, {privateKey: signer, signedAtMs});
    return body;
  };
  const ingest = body => { const r = m.execute(RELAY_ACTOR, {type: 'INGEST_NODE_DELTA_EVENT', payload: {body}, idempotency_key: key('ingest')}); if (r.status === 'APPLIED') seq = body.sequence; return r; };
  const cert = (subject, over = {}, by = anchorKey) => issueCertificate({anchorPrivateKey: by, domain: 'NAFT_EVIDENCE', purpose: 'naft-node-delta', subjectPublicKey: publicKeyOf(subject),
    validFromMs: T0 - 1000, issuedAtMs: clock.now, notAfterMs: clock.now + 3600e3, ...over});
  const run = (type, payload, user = 'u-admin') => m.execute(actorOf(user), {type, payload, idempotency_key: key(type.toLowerCase())});
  const register = (subject, c = cert(subject)) => run('REGISTER_CERTIFIED_SIGNING_KEY', {certificate: c, possession_proof: possessionProof(subject, c)});
  const rotate = (from, to, c = cert(to, {action: 'ROTATE', replacesKeyId: keyIdOf(publicKeyOf(from))})) =>
    run('ROTATE_SIGNING_KEY', {certificate: c, possession_proof: possessionProof(to, c), reason: 'scheduled rotation in the research sandbox'});
  const code = fn => { try { fn(); return 'OK'; } catch (e) { return e.code; } };
  return {m, clock, journal, event, ingest, cert, run, register, rotate, code};
}

test('certified registration: anchors of the key domain only, one use per authorization, MARKET_ADMIN only', () => {
  const none = market({anchors: null});
  assert.equal(none.code(() => none.register(newKey())), 'TRUST_ANCHOR_NOT_CONFIGURED', 'without a pinned anchor nothing can be certified');
  const env = market(), k1 = newKey();
  const c = env.cert(k1), payload = {certificate: c, possession_proof: possessionProof(k1, c)};
  assert.equal(env.code(() => env.run('REGISTER_CERTIFIED_SIGNING_KEY', payload, 'u-risk')), 'ROLE_BLOCKED');
  const r = env.run('REGISTER_CERTIFIED_SIGNING_KEY', payload);
  assert.equal(r.authorization.kind, 'ANCHOR_CERTIFIED');
  assert.equal(r.authorization.anchor_key_id, ANCHORS[0].anchor_key_id);
  assert.equal(env.journal.read().at(-1).execution_version, 5);
  assert.equal(env.m.fencingStatus().required, false, 'a trust command alone does not fence the market');
  assert.equal(env.code(() => env.run('REGISTER_CERTIFIED_SIGNING_KEY', payload)), 'KEY_AUTHORIZATION_REUSED', 'a certificate sent again is refused');
  const k2 = newKey();
  assert.equal(env.code(() => env.register(k2, env.cert(k2, {}, registryAnchorKey))), 'KEY_CERTIFICATE_DOMAIN_MISMATCH', 'a registry anchor cannot authorize an evidence key');
  assert.equal(env.code(() => env.register(k2, env.cert(k2, {}, newKey()))), 'KEY_CERTIFICATE_UNKNOWN_ANCHOR');
  assert.equal(env.code(() => env.register(k2, env.cert(k2, {domain: 'MARKET_CHECKPOINT', purpose: 'market-checkpoint'}))), 'KEY_CERTIFICATE_DOMAIN_MISMATCH',
    'an evidence anchor cannot authorize a checkpoint key');
  assert.equal(env.code(() => env.register(k2, env.cert(k2, {domain: 'MARKET_CHECKPOINT', purpose: 'not-a-purpose'}))), 'SIGNING_KEY_PURPOSE_UNKNOWN');
  const late = env.cert(k2);
  env.clock.now += 3600e3 + 1;
  assert.equal(env.code(() => env.register(k2, late)), 'KEY_CERTIFICATE_EXPIRED');
  // The certified key verifies signed events like any registered key.
  assert.equal(env.ingest(env.event('S05-field-note', k1)).status, 'APPLIED');
});

test('rotation: the new key is added and the replaced key retired in one transaction; old signatures keep their meaning', () => {
  const env = market(), k1 = newKey(), k2 = newKey();
  env.register(k1);
  assert.equal(env.ingest(env.event('S05-field-note', k1)).status, 'APPLIED');
  env.clock.now += 60e3;
  assert.equal(env.code(() => env.rotate(k1, k2, env.cert(k2))), 'KEY_CERTIFICATE_ACTION_MISMATCH', 'a registration certificate cannot rotate');
  const r = env.rotate(k1, k2);
  assert.deepEqual([r.retired.status, r.key.status, r.retired.retired_at_ms], ['RETIRED', 'ACTIVE', env.clock.now]);
  const audit = env.m.s.audit.entries.filter(e => e.action === 'ROTATE_SIGNING_KEY');
  assert.equal(audit.length, 1, 'one command, one audit entry for both changes');
  env.clock.now += 1000;
  assert.equal(env.code(() => env.ingest(env.event('S06-field-area', k1))), 'EVIDENCE_SIGNATURE_AFTER_KEY_RETIRED');
  assert.equal(env.ingest(env.event('S06-field-area', k2)).status, 'APPLIED');
  const k3 = newKey();
  assert.equal(env.code(() => env.rotate(k1, k3)), 'SIGNING_KEY_STATUS_FINAL', 'a retired key cannot be rotated again');
  env.run('REVOKE_SIGNING_KEY', {key_id: keyIdOf(publicKeyOf(k2)), reason: 'suspected compromise in the research test'}, 'u-risk');
  assert.equal(env.code(() => env.rotate(k2, k3)), 'SIGNING_KEY_STATUS_FINAL', 'a revoked key cannot be rotated into a new one');
  // A role-only key (the existing command) can be rotated into a certified one.
  const legacy = newKey(), k4 = newKey();
  env.run('REGISTER_SIGNING_KEY', registrationProof({privateKey: legacy, validFromMs: T0 - 1000}));
  assert.equal(env.rotate(legacy, k4).authorization.kind, 'ANCHOR_CERTIFIED');
});

test('key history: one chain over role-only and certified keys; later events extend the pinned head without changing it', () => {
  const env = market(), legacy = newKey(), k1 = newKey(), k2 = newKey();
  env.run('REGISTER_SIGNING_KEY', registrationProof({privateKey: legacy, validFromMs: T0 - 1000}));
  env.register(k1);
  env.clock.now += 1000;
  env.run('RETIRE_SIGNING_KEY', {key_id: keyIdOf(publicKeyOf(legacy)), reason: 'retired before the certified keys took over'});
  const h1 = env.m.keyHistory();
  assert.equal(verifyHistory(h1.entries).status, 'VALID');
  assert.deepEqual(h1.entries.map(e => [e.event, e.authorization?.kind ?? null]), [['KEY_REGISTERED', 'ROLE_ONLY'], ['KEY_REGISTERED', 'ANCHOR_CERTIFIED'], ['KEY_RETIRED', null]]);
  env.clock.now += 1000;
  env.rotate(k1, k2);
  env.run('REVOKE_SIGNING_KEY', {key_id: keyIdOf(publicKeyOf(legacy)), reason: 'revoked after retirement in the research test'}, 'u-risk');
  const h2 = env.m.keyHistory(), check = verifyHistory(h2.entries, {pinned: h1.head});
  assert.deepEqual([check.status, check.extends_pinned], ['VALID', true], 'a revocation after a retirement leaves the earlier entries unchanged');
  assert.deepEqual(h2.entries.slice(3).map(e => e.event), ['KEY_REGISTERED', 'KEY_RETIRED', 'KEY_REVOKED']);
  assert.ok(h2.entries.every(e => e.source && Number.isSafeInteger(e.source.audit_seq)), 'every entry names the audit entry it comes from');
  // The history alone answers what the market's key records answer.
  const at = env.clock.now + 1;
  assert.equal(acceptsSignature(h2.entries, keyIdOf(publicKeyOf(k1)), {signedAtMs: at, nowMs: at, domain: 'NAFT_EVIDENCE'}).code, 'SIGNED_AFTER_KEY_RETIRED');
  assert.equal(acceptsSignature(h2.entries, keyIdOf(publicKeyOf(legacy)), {signedAtMs: T0, nowMs: at, domain: 'NAFT_EVIDENCE'}).code, 'KEY_REVOKED');
  assert.equal(acceptsSignature(h2.entries, keyIdOf(publicKeyOf(k2)), {signedAtMs: at, nowMs: at, domain: 'NAFT_EVIDENCE'}).code, 'ACCEPTED');
  const status = env.m.trustStatus();
  assert.deepEqual(status.history_head, h2.head);
  assert.equal(status.time.trusted_external_timestamp, 'NOT_AVAILABLE');
  assert.ok(status.keys.some(k => k.authorization === 'ROLE_ONLY') && status.keys.some(k => k.authorization === 'ANCHOR_CERTIFIED'));
});

test('replay: the same anchors give the same state; other anchors or none refuse to start', () => {
  const env = market(), k1 = newKey(), k2 = newKey();
  env.register(k1);
  env.clock.now += 1000;
  env.rotate(k1, k2);
  env.m.checkpoint();
  const replayed = new MarketService({tenants: TENANTS, journal: env.journal, clock: () => env.clock.now, config: {trust_anchors: ANCHORS}});
  assert.equal(stateHash(replayed.s), stateHash(env.m.s));
  assert.deepEqual(replayed.keyHistory().head, env.m.keyHistory().head);
  for (const config of [{}, {trust_anchors: [makeAnchor({domain: 'NAFT_EVIDENCE', publicKey: publicKeyOf(newKey()), channel: 'OPERATOR_PINNED_FILE', pinnedAtMs: T0})]}]) {
    assert.throws(() => new MarketService({tenants: TENANTS, journal: env.journal, clock: () => env.clock.now, config}), e => /REPLAY|JOURNAL|RESULT/.test(e.code), JSON.stringify(Object.keys(config)));
  }
});

test('checkpoint statements: a signer outside the market signs them; a verifier with its own key history detects a rollback', () => {
  const env = market();
  for (let i = 0; i < 4; i++) { env.clock.now += 1000; env.run('REGISTER_SIGNING_KEY', registrationProof({privateKey: newKey(), validFromMs: T0 - 1000})); env.m.checkpoint(); }
  const view = env.m.checkpointStatements();
  assert.equal(view.unsigned, true);
  assert.equal(view.statements.length, 4);
  assert.ok(view.statements.every((s, i) => s.seq === i + 1 && s.market_id === 'NFTM-SIMULATION-ONLY'));
  const signer = newKey(), pub = publicKeyOf(signer);
  const hist = buildHistory([{event: 'KEY_REGISTERED', key_id: keyIdOf(pub), public_key: pub, domain: 'MARKET_CHECKPOINT', purpose: 'market-checkpoint', at_ms: T0, valid_from_ms: T0, valid_until_ms: null}]);
  const signed = view.statements.map(s => signCheckpoint(s, {privateKey: signer, signedAtMs: env.clock.now}));
  const v = (list, pinned) => verifyCheckpoints(list, {history: hist, nowMs: env.clock.now, marketId: 'NFTM-SIMULATION-ONLY', pinned});
  assert.equal(v(signed).status, 'VALID');
  const pinned = {seq: 3, checkpoint_hash: v(signed).head.checkpoint_hash && v(signed.slice(0, 3)).head.checkpoint_hash};
  assert.equal(v(signed.slice(0, 2), pinned).problems[0].code, 'CHECKPOINT_ROLLBACK_BELOW_PINNED');
  // The statements are derived from the journal: a restarted market gives the same ones.
  const replayed = new MarketService({tenants: TENANTS, journal: env.journal, clock: () => env.clock.now, config: {trust_anchors: ANCHORS}});
  assert.deepEqual(replayed.checkpointStatements().statements, view.statements);
});

test('trust routes over HTTP: roles, the unconfigured default and the history view', async t => {
  const env = await startApp();
  t.after(env.close);
  const [admin, risk, auditor, buyer] = await Promise.all(['u-admin', 'u-risk', 'u-auditor', 'u-buyer-food'].map(env.login));
  for (const path of ['/api/v1/trust/status', '/api/v1/trust/key-history']) {
    for (const tok of [admin, risk, auditor]) assert.equal((await env.req('GET', path, undefined, {token: tok})).status, 200, path);
    assert.equal((await env.req('GET', path, undefined, {token: buyer})).status, 403, path);
  }
  assert.equal((await env.req('GET', '/api/v1/trust/checkpoints', undefined, {token: risk})).status, 403);
  const cps = await env.req('GET', '/api/v1/trust/checkpoints', undefined, {token: auditor});
  assert.equal(cps.json.unsigned, true);
  const trust = (await env.req('GET', '/api/v1/trust/status', undefined, {token: auditor})).json;
  assert.deepEqual(trust.anchors, []);
  assert.match(trust.independence, /not pinned them independently/);
  const k = newKey(), c = issueCertificate({anchorPrivateKey: anchorKey, domain: 'NAFT_EVIDENCE', purpose: 'naft-node-delta', subjectPublicKey: publicKeyOf(k), validFromMs: Date.now(),
    issuedAtMs: Date.now(), notAfterMs: Date.now() + 3600e3});
  const r = await env.req('POST', '/api/v1/admin/signing-keys/certified', {certificate: c, possession_proof: possessionProof(k, c)}, {token: admin});
  assert.deepEqual([r.status, r.json.error.code], [409, 'TRUST_ANCHOR_NOT_CONFIGURED']);
  assert.equal((await env.req('POST', '/api/v1/admin/signing-keys/rotations', {certificate: c, possession_proof: possessionProof(k, c), reason: 'scheduled rotation in the research sandbox'}, {token: risk})).status, 403);
  assert.equal((await env.req('POST', '/api/v1/admin/signing-keys/certified', {certificate: c}, {token: admin})).status, 400);
});
