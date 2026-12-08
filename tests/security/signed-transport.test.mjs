// P83-F: Ed25519 signed NaFT events. Research-only keys are generated at run time and never written anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {stateHash} from '../../packages/market-core/snapshot.mjs';
import {signBody, registrationProof, verifySignedBody, prepareKeyRecord, keyIdOf, publicKeyRaw, NODE_DELTA_PURPOSE, MAX_FUTURE_SKEW_MS} from '../../packages/evidence-gateway/signed-transport.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, actorOf, RELAY_ACTOR} from '../../apps/market-api/sandbox-config.mjs';
import {toNodeDeltaEvent} from '../../adapters/naft-core/node-delta.mjs';
import {startApp} from '../http-helpers.mjs';

const fixtures = loadNaftFixtures();
const T0 = Date.parse('2026-12-01T01:00:00Z');
const newKey = () => generateKeyPairSync('ed25519').privateKey;
const scenario = id => fixtures.nodeDelta.scenarios.find(s => s.scenario_id === id);
let k = 0;
const key = p => p + '-' + String(++k).padStart(8, '0');
function market() {
  const clock = {now: T0}, journal = new MemoryJournal();
  const m = new MarketService({tenants: TENANTS, journal, clock: () => clock.now});
  seedSandbox(m, {level: 'demo', fixtures, keyPrefix: 'sigseed'});
  // Only an accepted event uses up a sequence number; a gap would (correctly) put the market on the safe side.
  let seq = 0;
  const event = (id, signer, {signedAtMs = clock.now, mutate} = {}) => {
    const body = toNodeDeltaEvent(scenario(id), {sequence: seq + 1});
    if (signer) body.evidence_signature = signBody(body, {privateKey: signer, signedAtMs});
    if (mutate) mutate(body);
    return body;
  };
  const ingest = body => { const r = m.execute(RELAY_ACTOR, {type: 'INGEST_NODE_DELTA_EVENT', payload: {body}, idempotency_key: key('ingest')}); if (r.status === 'APPLIED') seq = body.sequence; return r; };
  const register = (priv, opts = {}) => m.execute(actorOf('u-admin'), {type: 'REGISTER_SIGNING_KEY', payload: registrationProof({privateKey: priv, validFromMs: T0 - 1000, ...opts}), idempotency_key: key('reg')}).key;
  const status = (type, keyId, user = 'u-admin') => m.execute(actorOf(user), {type, payload: {key_id: keyId, reason: 'research key rotation test'}, idempotency_key: key('ks')}).key;
  const code = fn => { try { fn(); return 'OK'; } catch (e) { return e.code; } };
  return {m, clock, journal, event, ingest, register, status, code};
}

test('signature: verification refuses every changed field, a foreign key, and keys outside their window', () => {
  const priv = newKey(), other = newKey(), body = {schema: 'x', event_id: 'e-1', n: 1};
  const rec = prepareKeyRecord(registrationProof({privateKey: priv, validFromMs: T0, validUntilMs: T0 + 1e6}), {now: T0, registeredBy: 'u-admin'});
  assert.equal(rec.key_id, keyIdOf(publicKeyRaw(generateKeyPairSync('ed25519').publicKey)).length === rec.key_id.length ? rec.key_id : null);
  const sig = signBody(body, {privateKey: priv, signedAtMs: T0 + 10});
  const v = (s, b = body, keys = [rec], now = T0 + 20) => verifySignedBody(s, b, keys, {purpose: NODE_DELTA_PURPOSE, now}).code || 'OK';
  assert.equal(v(sig), 'OK');
  assert.equal(v(sig, Object.assign({}, body, {n: 2})), 'EVIDENCE_SIGNATURE_BODY_MISMATCH');
  assert.equal(v(Object.assign({}, sig, {signed_at_ms: T0 + 11})), 'EVIDENCE_SIGNATURE_INVALID', 'the signing time is covered by the signature');
  const forged = signBody(body, {privateKey: other, signedAtMs: T0 + 10});
  assert.equal(v(Object.assign({}, forged, {key_id: rec.key_id})), 'EVIDENCE_SIGNATURE_INVALID', 'another key cannot sign under this key id');
  assert.equal(v(forged), 'EVIDENCE_SIGNATURE_UNKNOWN_KEY');
  // Flip one bit in the first and in the last byte. (Replacing the last two characters with 'AA' left the
  // signature unchanged whenever its last byte was 0, about one run in 256 with a random key.)
  for (const i of [0, 63]) {
    const bytes = Buffer.from(sig.signature, 'base64url');
    bytes[i] ^= 0x01;
    assert.equal(v(Object.assign({}, sig, {signature: bytes.toString('base64url')})), 'EVIDENCE_SIGNATURE_INVALID');
  }
  assert.equal(v(signBody(body, {privateKey: priv, signedAtMs: T0 - 1})), 'EVIDENCE_SIGNATURE_BEFORE_KEY_VALID');
  assert.equal(v(signBody(body, {privateKey: priv, signedAtMs: T0 + 2e6}), body, [rec], T0 + 2e6), 'EVIDENCE_SIGNATURE_KEY_EXPIRED');
  assert.equal(v(signBody(body, {privateKey: priv, signedAtMs: T0 + 20 + MAX_FUTURE_SKEW_MS + 1})), 'EVIDENCE_SIGNATURE_FROM_FUTURE');
  assert.equal(v(Object.assign({}, sig, {purpose: 'other'})), 'EVIDENCE_SIGNATURE_PURPOSE_MISMATCH');
  assert.equal(v(null), 'EVIDENCE_SIGNATURE_MISSING');
  // Registration: the proof must be made with the registered key, and a key id is derived, never chosen.
  const proof = registrationProof({privateKey: priv, validFromMs: T0});
  assert.throws(() => prepareKeyRecord(Object.assign({}, proof, {public_key: publicKeyRaw(generateKeyPairSync('ed25519').publicKey)}), {now: T0}), /SIGNING_KEY_PROOF_INVALID/);
  assert.throws(() => prepareKeyRecord(Object.assign({}, proof, {valid_from_ms: T0 + 1}), {now: T0}), /SIGNING_KEY_PROOF_INVALID/, 'the window is part of the proof');
  assert.throws(() => prepareKeyRecord(Object.assign({}, proof, {public_key: 'A'.repeat(43)}), {now: T0}), /SIGNING_KEY_INVALID|SIGNING_KEY_PROOF_INVALID/);
});

test('market: unsigned events are accepted only until a key is registered; then a valid signature is required (no downgrade)', () => {
  const {m, event, ingest, register, code} = market(), k1 = newKey(), stranger = newKey();
  assert.equal(ingest(event('S02-metadata')).status, 'APPLIED', 'no key registered yet: the HMAC transport alone, as before');
  assert.equal(code(() => ingest(event('S05-field-note', stranger))), 'EVIDENCE_SIGNATURE_UNKNOWN_KEY', 'a signature that cannot be checked is refused, not ignored');
  const rec = register(k1);
  assert.equal(rec.status, 'ACTIVE');
  assert.equal(code(() => ingest(event('S05-field-note'))), 'EVIDENCE_SIGNATURE_REQUIRED');
  const tampered = event('S05-field-note', k1, {mutate: b => { b.analysis.claims[0].classification = 'NO_OP'; }});
  assert.equal(code(() => ingest(tampered)), 'EVIDENCE_SIGNATURE_BODY_MISMATCH', 'the analysis cannot be edited after signing');
  const ok = ingest(event('S01-withdraw', k1));
  assert.equal(ok.status, 'APPLIED');
  assert.deepEqual(ok.affected_assets, ['AST-000001']);
  assert.equal(ok.signature.key_id, rec.key_id);
  assert.equal(m.controlDecision(ok.decision_id).transport_signature.key_id, rec.key_id, 'the decision record names the verifying key');
  // A refused event changes nothing but the audit trail.
  assert.equal(m.s.assets.get('AST-000002').market_status, 'LISTABLE');
  assert.equal(m.invariants().ok, true);
});

test('market: rotation, revocation and duplicates; the registry never holds private material', () => {
  const {m, clock, journal, event, ingest, register, status, code} = market(), k1 = newKey(), k2 = newKey();
  const r1 = register(k1), r2 = register(k2);
  assert.equal(code(() => register(k1)), 'SIGNING_KEY_ALREADY_REGISTERED');
  const early = event('S02-metadata', k1, {signedAtMs: clock.now});
  clock.now += 60_000;
  status('RETIRE_SIGNING_KEY', r1.key_id);
  assert.equal(ingest(early).status, 'APPLIED', 'signed before retirement: still verifiable (in flight during rotation)');
  assert.equal(code(() => ingest(event('S05-field-note', k1))), 'EVIDENCE_SIGNATURE_AFTER_KEY_RETIRED');
  const viaK2 = event('S05-field-note', k2);
  assert.equal(ingest(viaK2).status, 'APPLIED');
  // The same event re-signed (or re-sent) is a duplicate, not new content.
  const resent = Object.assign({}, viaK2, {evidence_signature: signBody((({evidence_signature, ...b}) => b)(viaK2), {privateKey: k2, signedAtMs: clock.now + 1})});
  assert.equal(ingest(resent).status, 'DUPLICATE_EVENT_IGNORED');
  // Revocation by the risk officer: nothing signed with k2 is accepted, whenever it claims to have been signed.
  const backdated = event('S06-field-area', k2, {signedAtMs: T0});
  status('REVOKE_SIGNING_KEY', r2.key_id, 'u-risk');
  assert.equal(code(() => ingest(backdated)), 'EVIDENCE_SIGNATURE_KEY_REVOKED');
  assert.equal(code(() => status('RETIRE_SIGNING_KEY', r2.key_id)), 'SIGNING_KEY_STATUS_FINAL');
  assert.equal(code(() => ingest(event('S06-field-area'))), 'EVIDENCE_SIGNATURE_REQUIRED', 'with every key retired or revoked the market stops taking events; it never falls back to unsigned');
  assert.equal(code(() => m.execute(actorOf('u-seller-farm'), {type: 'REGISTER_SIGNING_KEY', payload: registrationProof({privateKey: newKey(), validFromMs: T0}), idempotency_key: key('reg')})), 'ROLE_BLOCKED');
  assert.equal(code(() => m.execute(actorOf('u-admin'), {type: 'REGISTER_SIGNING_KEY', payload: Object.assign(registrationProof({privateKey: newKey(), validFromMs: T0}), {private_key: 'x'}), idempotency_key: key('reg')})), 'INVALID_INPUT:payload.private_key:UNKNOWN_FIELD', 'a private key field is refused by the schema');
  // Nothing private reaches the state or the journal; replay reproduces the same state.
  const pem = k1.export({format: 'pem', type: 'pkcs8'}), d = k1.export({format: 'jwk'}).d;
  const text = JSON.stringify(journal.read()) + JSON.stringify(m.signingKeys());
  assert.ok(!text.includes(d) && !text.includes('PRIVATE KEY') && !text.includes(pem.split('\n')[1]));
  const again = new MarketService({tenants: TENANTS, journal: Object.assign(new MemoryJournal(), {records: journal.read(), count: journal.count, head: journal.head}), clock: () => clock.now});
  assert.equal(stateHash(again.s), stateHash(m.s));
});

test('HTTP: key routes are staff-only; the relay signs with an in-memory key; the list shows public keys and the boundary', async () => {
  const signer = newKey();
  const t = await startApp({evidenceSigner: {privateKey: signer}});
  try {
    const admin = await t.login('u-admin'), risk = await t.login('u-risk'), buyer = await t.login('u-buyer-food');
    assert.equal((await t.req('GET', '/api/v1/admin/signing-keys', undefined, {token: buyer})).status, 403);
    const reg = await t.req('POST', '/api/v1/admin/signing-keys', registrationProof({privateKey: signer, validFromMs: 0}), {token: admin});
    assert.equal(reg.status, 200, JSON.stringify(reg.json));
    assert.equal((await t.req('POST', '/api/v1/admin/signing-keys', registrationProof({privateKey: newKey(), validFromMs: 0}), {token: risk})).status, 403);
    const relayed = await t.req('POST', '/api/v1/admin/naft/relay-node-delta', {scenario_id: 'S01-withdraw'}, {token: admin});
    assert.equal(relayed.status, 200, JSON.stringify(relayed.json));
    assert.equal(relayed.json.result.signature.key_id, reg.json.result.key.key_id);
    const list = await t.req('GET', '/api/v1/admin/signing-keys', undefined, {token: risk});
    assert.equal(list.json.keys.length, 1);
    assert.match(list.json.boundary, /does not show that the observations are true/);
    assert.ok(!JSON.stringify(list.json).includes(signer.export({format: 'jwk'}).d));
    const revoke = await t.req('POST', '/api/v1/admin/signing-keys/' + reg.json.result.key.key_id + '/revoke', {reason: 'research: simulated compromise'}, {token: risk});
    assert.equal(revoke.json.result.key.status, 'REVOKED');
    const refused = await t.req('POST', '/api/v1/admin/naft/relay-node-delta', {scenario_id: 'S02-metadata'}, {token: admin});
    assert.equal(refused.json.error.code, 'EVIDENCE_SIGNATURE_KEY_REVOKED');
  } finally { await t.close(); }
});
