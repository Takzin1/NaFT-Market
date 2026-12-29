// Contract tests between the market and OPERATION JUMP (NaFT-Market PR #9 at badc252).
// The PR #9 code is not imported: the fixtures are its committed output, and the market reads
// them through adapters/agricultural-buyer/jump-package.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {checkJumpPackage, toMarketEvidence, JUMP_SOURCE} from '../../adapters/agricultural-buyer/jump-package.mjs';
import {canonical, hashObject} from '../../packages/shared/canonical.mjs';
import {tradability, AXES} from '../../packages/market-domain/asset-model.mjs';

const read = f => JSON.parse(readFileSync(new URL('../../fixtures/jump/' + f, import.meta.url), 'utf8'));
const PACKAGE = read('buyer-package.synthetic.json'), ANCHOR = read('buyer-anchor.synthetic.json');
const copy = x => JSON.parse(JSON.stringify(x));
const codes = r => r.findings.map(f => f.code);
const PIN = {key_sha256: ANCHOR.key_sha256, manifest_sha256: ANCHOR.manifest_sha256};

// An attacker who controls the whole channel re-signs with a new key and ships a new anchor.
function resign(envelope) {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const der = publicKey.export({type: 'spki', format: 'der'});
  const key_sha256 = createHash('sha256').update(der).digest('hex');
  const m = envelope.manifest;
  return {envelope: {manifest: m, signature: {algorithm: 'Ed25519', key_sha256, value: sign(null, Buffer.from(canonical(m)), privateKey).toString('base64')}},
    anchor: {schema: 'naft-evidence-trust-anchor/1', issuer_id: 'SYN-JUMP', key_sha256, spki_base64: der.toString('base64'), manifest_sha256: hashObject(m)}};
}

test('the committed PR #9 package passes the market-side checks but is never replayed or tradable', () => {
  const r = checkJumpPackage(PACKAGE, ANCHOR);
  assert.equal(JUMP_SOURCE.commit, 'badc25242c197411f97d7c203542a63354069ddf');
  assert.equal(r.integrity_status, 'PASS');
  assert.equal(r.original_document_status, 'MATCHES_DECLARED_INPUTS');
  assert.equal(r.reproducibility_status, 'PASS');
  assert.equal(r.recomputed_research_micro, '1500000');
  assert.equal(r.boundary_status, 'PASS');
  assert.equal(r.full_replay_status, 'NOT_REPLAYED');
  assert.equal(r.trust_status, 'SAME_CHANNEL_ONLY', 'an anchor shipped with the package is not an independent pin');
  assert.equal(r.tradable_quantity, null);
  assert.deepEqual(r.findings, []);
  assert.equal(checkJumpPackage(PACKAGE, ANCHOR, {pin: PIN}).trust_status, 'PINNED_OUT_OF_BAND');
});

test('the market keeps the behaviour PR #9 market-contract.mjs relies on', () => {
  // PR #9 pins packages/market-domain/asset-model.mjs by hash and asserts these two facts. The
  // behaviour, not the hash, is the contract kept here.
  assert.deepEqual(AXES.certification_status, ['NOT_CERTIFIED']);
  const asset = {market_status: 'LISTABLE', registry_issuance_status: 'MOCK_ISSUED', legal_rights_status: 'MOCK_RIGHTS_CONFIRMED',
    rights_expires_at_ms: Date.parse('2027-01-01'), retirement_status: 'ACTIVE', double_counting_risk: 'LOW_SYNTHETIC_UNIQUE', risk_flags: []};
  const at = '2026-10-03T00:00:00Z';
  const current = toMarketEvidence(checkJumpPackage(PACKAGE, ANCHOR, {pin: PIN}), {nowIso: at});
  assert.deepEqual(current, {status: 'CURRENT', eligible: false, source: 'naft-market-pr9:badc25242c19'});
  assert.deepEqual(tradability(asset, {nowMs: Date.parse(at), marketHalted: false, evidence: current}), {tradable: false, reasons: ['EVIDENCE_NOT_ELIGIBLE']});
  // After the decision expires the evidence is stale, as in PR #9's duplicate/stale case.
  const stale = toMarketEvidence(checkJumpPackage(PACKAGE, ANCHOR), {nowIso: '2026-11-01T00:00:00Z'});
  assert.deepEqual(tradability(asset, {nowMs: Date.parse('2026-11-01'), marketHalted: false, evidence: stale}), {tradable: false, reasons: ['EVIDENCE_STALE']});
});

test('tampering without re-signing breaks integrity', () => {
  const p = copy(PACKAGE); p.manifest.claim.micro = 3000000;
  const r = checkJumpPackage(p, ANCHOR);
  assert.equal(r.integrity_status, 'FAIL');
  assert.ok(codes(r).includes('MANIFEST_HASH_MISMATCH') && codes(r).includes('SIGNATURE_INVALID'));
  assert.equal(r.reproducibility_status, 'FAIL', 'the declared result no longer follows from the inputs');
});

test('a re-signed forgery passes integrity in its own channel and is caught only by an independent pin', () => {
  const p = copy(PACKAGE);
  p.manifest.claim.inputs.area = 40000; // declared input no longer matches the original CSV
  p.manifest.claim.micro = 3000000;      // and the result is made consistent with the forged input
  const forged = resign(p);
  const r = checkJumpPackage(forged.envelope, forged.anchor);
  assert.equal(r.integrity_status, 'PASS', 'signature and hash are consistent in the forged channel');
  assert.equal(r.reproducibility_status, 'PASS', 'the formula follows the forged input');
  assert.equal(r.original_document_status, 'MISMATCH_OR_UNREADABLE', 'the original CSV still says 20000 m2');
  assert.ok(codes(r).includes('INPUT_DIFFERS_FROM_ORIGINAL'));
  assert.equal(checkJumpPackage(forged.envelope, forged.anchor, {pin: PIN}).trust_status, 'PIN_MISMATCH');
  // Forging the CSV too keeps every package-internal check consistent; only the pin catches it.
  const q = copy(PACKAGE);
  const csv = Buffer.from(q.manifest.raw, 'base64').toString('utf8').replace('area,20000', 'area,40000');
  q.manifest.raw = Buffer.from(csv).toString('base64');
  const rawHash = createHash('sha256').update(csv).digest('hex');
  for (const e of q.manifest.claim.evidence) e.rawHash = rawHash;
  q.manifest.claim.evidence.find(e => e.kind === 'area').value = '40000';
  q.manifest.claim.inputs.area = 40000; q.manifest.claim.micro = 3000000;
  const deep = resign(q);
  const d = checkJumpPackage(deep.envelope, deep.anchor);
  assert.deepEqual([d.integrity_status, d.original_document_status, d.reproducibility_status], ['PASS', 'MATCHES_DECLARED_INPUTS', 'PASS']);
  assert.equal(d.trust_status, 'SAME_CHANNEL_ONLY');
  assert.equal(checkJumpPackage(deep.envelope, deep.anchor, {pin: PIN}).trust_status, 'PIN_MISMATCH');
  assert.equal(toMarketEvidence(checkJumpPackage(deep.envelope, deep.anchor, {pin: PIN}), {nowIso: '2026-10-03T00:00:00Z'}).status, 'STALE');
});

test('a package that claims eligibility or certification fails the boundary', () => {
  for (const edit of [m => { m.market.eligible = true; }, m => { m.market.certifiedMicro = 1500000; }, m => { m.market.registry = 'ISSUED'; },
    m => { m.claim.method.officialFactor = 750; }]) {
    const p = copy(PACKAGE); edit(p.manifest);
    const f = resign(p);
    const r = checkJumpPackage(f.envelope, f.anchor);
    assert.equal(r.boundary_status, 'FAIL');
    assert.equal(toMarketEvidence(r, {nowIso: '2026-10-03T00:00:00Z'}).status, 'STALE');
  }
});

test('unknown formula operators and unreadable originals fail closed', () => {
  const p = copy(PACKAGE); p.manifest.claim.method.formula = ['pow', 'area', 2];
  p.manifest.claim.methodHash = hashObject(p.manifest.claim.method);
  const f = resign(p);
  const r = checkJumpPackage(f.envelope, f.anchor);
  assert.equal(r.reproducibility_status, 'FAIL');
  assert.ok(codes(r).includes('CALCULATION_NOT_EVALUABLE'));
  const q = copy(PACKAGE); q.manifest.raw = Buffer.from('not,a,known,header\n').toString('base64');
  const g = resign(q);
  assert.equal(checkJumpPackage(g.envelope, g.anchor).original_document_status, 'MISMATCH_OR_UNREADABLE');
  assert.throws(() => checkJumpPackage({manifest: {schema: 'other/1'}, signature: {}}, ANCHOR), {code: 'JUMP_UNKNOWN_SCHEMA'});
});
