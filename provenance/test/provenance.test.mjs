import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {sha} from '../../buyer/src/verify.mjs';
import {draftEvidence, methodDescriptor, verifyEvidence} from '../src/evidence.mjs';
import {authenticate, bytesOf, canonical, issuerKey, signManifest, trustAnchor} from '../src/manifest.mjs';
import {provenanceGraph} from '../src/graph.mjs';
import {EvidenceObjects, ReverificationEngine} from '../src/reverify.mjs';

const fixture = name => readFileSync(new URL('../../ingestion/fixtures/' + name, import.meta.url));
const raw = fixture('rice-intake.csv'), source = fixture('rice-source.json'), mapping = fixture('rice-mapping.json');
const issuerId = 'SYN-ISSUER';
const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const issuer = issuerKey(issuerId, privateKey);
const issuedOn = '2026-12-10';
function signed(options, inputs = {raw, source, mapping}) {
  const draft = draftEvidence(inputs, {issuerId, issuedOn, version: 1, ...options});
  const envelope = signManifest(draft.manifest, privateKey);
  return {envelope, anchor: trustAnchor(envelope, issuer), objects: draft.objects};
}
const a = signed({row: 2, lotId: 'SYN-RICE-A'});
const b = signed({row: 4, lotId: 'SYN-RICE-B'}, {source, mapping, raw: Buffer.from(raw.toString().replace('3200', '3250'))});
const read = (entry, hash) => entry.objects.get(hash);
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const independent = fileURLToPath(new URL('../verify.py', import.meta.url));
const run = (processPath, args) => spawnSync(processPath, args, {encoding: 'utf8', timeout: 15000,
  env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
function result(proc) { assert.equal(proc.status, 0, proc.error?.message ?? proc.stderr); return JSON.parse(proc.stdout); }

test('signed manifest verifies raw CSV to the same Japanese yen estimate with independent Fraction', () => {
  const proof = verifyEvidence(a.envelope, {anchor: a.anchor, read: hash => read(a, hash)});
  assert.equal(proof.python, 'PYTHON_FRACTION_MATCH');
  assert.equal(proof.result.expected_net_jpy, '4387');
  assert.equal(proof.formal_certification, false);
  assert.equal(proof.market_quote, false);
  assert.equal(canonical({'稲': '収穫🌾', a: 3}), '{"a":3,"稲":"収穫🌾"}');
  assert.throws(() => canonical({number: 0.1}), /CANONICAL_INTEGER_REQUIRED/);
  assert.throws(() => canonical('\uD800'), /CANONICAL_UNPAIRED_SURROGATE/);
});

test('missing independent anchor, incorrect digest, key substitution and signature tamper fail closed', () => {
  assert.throws(() => authenticate(a.envelope, null), /TRUST_ANCHOR_REQUIRED/);
  assert.throws(() => authenticate(a.envelope, b.anchor), /MANIFEST_PIN_MISMATCH/);
  const rogue = generateKeyPairSync('ed25519').privateKey;
  assert.throws(() => authenticate(signManifest(a.envelope.manifest, rogue), a.anchor), /TRUST_ANCHOR_REQUIRED/);
  assert.throws(() => authenticate(a.envelope, {...a.anchor, spki_base64: issuerKey(issuerId, rogue).spki_base64}), /KEY_PIN_MISMATCH/);
  const signature = Buffer.from(a.envelope.signature.value, 'base64');
  signature[0] ^= 1;
  assert.throws(() => authenticate({...a.envelope, signature: {...a.envelope.signature, value: signature.toString('base64')}}, a.anchor),
    /SIGNATURE_MISMATCH/);
});

test('damaged artifact and internally signed wrong normalization cannot reproduce', () => {
  const rawHash = a.envelope.manifest.artifacts.raw_csv;
  assert.throws(() => verifyEvidence(a.envelope, {anchor: a.anchor, read: hash => hash === rawHash ? Buffer.from('changed') : read(a, hash)}),
    /OBJECT_MISMATCH:raw_csv/);
  const normalized = bytesOf({lot_id: 'SYN-RICE-A', quantity_tco2e: '9'});
  const hash = sha(normalized);
  const m = {...a.envelope.manifest, artifacts: {...a.envelope.manifest.artifacts, normalized: hash}};
  const envelope = signManifest(m, privateKey);
  assert.throws(() => verifyEvidence(envelope, {anchor: trustAnchor(envelope, issuer), read: h => h === hash ? normalized : read(a, h)}),
    /NORMALIZATION_MISMATCH/);
});

test('unknown row terms, unknown source terms and an asserted observed price are refused', () => {
  assert.throws(() => signed({row: 8, lotId: 'SYN-RICE-UNKNOWN'}), /INTAKE_ROW_UNVERIFIABLE/);
  const meta = JSON.parse(source);
  meta.rights.redistribution = 'UNKNOWN';
  assert.throws(() => signed({row: 2, lotId: 'SYN-RICE-A'}, {raw, source: bytesOf(meta), mapping}), /SOURCE_RIGHTS_UNCONFIRMED/);
  assert.throws(() => signManifest({...a.envelope.manifest, price_kind: 'MEASURED'}, privateKey), /MANIFEST_SCHEMA/);
});

test('typed provenance graph links original and methodology through valuation and revision', () => {
  const correction = signed({row: 2, lotId: 'SYN-RICE-A', version: 2, predecessor: a.anchor.manifest_sha256});
  const graph = provenanceGraph([a.envelope.manifest, correction.envelope.manifest]);
  const refs = a.envelope.manifest.artifacts;
  assert.ok(graph.edges.some(edge => edge.source === 'raw_csv:' + refs.raw_csv && edge.target === 'normalized:' + refs.normalized));
  assert.ok(graph.edges.some(edge => edge.source === 'methodology:' + refs.methodology && edge.target === 'buyer_pack:' + refs.buyer_pack));
  assert.ok(graph.edges.some(edge => edge.source === 'buyer_pack:' + refs.buyer_pack && edge.target === 'valuation:' + refs.valuation));
  assert.ok(graph.edges.some(edge => edge.source === 'manifest:' + a.anchor.manifest_sha256 && edge.target === 'manifest:' + correction.anchor.manifest_sha256));
  assert.equal(new Set(graph.nodes.map(node => node.id)).size, graph.nodes.length);
});

test('correction, original revocation and methodology update agree with full re-verification', () => {
  const old = a.envelope.manifest.artifacts;
  const correction = signed({row: 2, lotId: 'SYN-RICE-A', version: 2, predecessor: a.anchor.manifest_sha256},
    {raw: Buffer.from(raw.toString().replace(',3000,', ',3200,')), source, mapping});
  const nextMethod = bytesOf(methodDescriptor('synthetic-research-2'));
  const objects = new EvidenceObjects([...a.objects, ...b.objects, ...correction.objects, [sha(nextMethod), nextMethod]]);
  const incremental = new ReverificationEngine([a, b], objects, {python: false});
  const full = new ReverificationEngine([a, b], objects, {python: false});
  assert.deepEqual(incremental.full(), full.full());
  const phases = [
    [{type: 'CORRECTION', envelope: correction.envelope}, correction.anchor, ['SYN-RICE-A']],
    [{type: 'REVOCATION', sha256: old.raw_csv}, undefined, []],
    [{type: 'REVOCATION', sha256: b.envelope.manifest.artifacts.raw_csv}, undefined, ['SYN-RICE-B']],
    [{type: 'METHODOLOGY_UPDATE', previous_sha256: old.methodology, replacement_sha256: sha(nextMethod)}, undefined, ['SYN-RICE-A', 'SYN-RICE-B']]
  ];
  for (const [event, anchor, affected] of phases) {
    assert.deepEqual(incremental.apply(event, {anchor}).affected, affected);
    assert.equal(full.apply(event, {anchor, recompute: 'full'}).recomputed, 2);
    assert.deepEqual(incremental.snapshot(), full.snapshot());
  }
  assert.equal(incremental.historical(a.anchor.manifest_sha256).currently_revoked, true);
  assert.equal(incremental.historical(a.anchor.manifest_sha256).status, 'REPRODUCED');
  assert.equal(incremental.snapshot()[0].reason, 'METHODOLOGY_SUPERSEDED');
  assert.equal(incremental.snapshot()[1].reason, 'EVIDENCE_REVOKED');
  assert.ok(incremental.graph().edges.some(edge => edge.relation === 'superseded_by'));
  const reissued = signed({row: 2, lotId: 'SYN-RICE-A', version: 3, predecessor: correction.anchor.manifest_sha256,
    method: methodDescriptor('synthetic-research-2')}, {raw: Buffer.from(raw.toString().replace(',3000,', ',3200,')), source, mapping});
  objects.add(reissued.objects);
  const restore = {type: 'CORRECTION', envelope: reissued.envelope};
  assert.deepEqual(incremental.apply(restore, {anchor: reissued.anchor}).affected, ['SYN-RICE-A']);
  full.apply(restore, {anchor: reissued.anchor, recompute: 'full'});
  assert.deepEqual(incremental.snapshot(), full.snapshot());
  assert.equal(incremental.snapshot()[0].status, 'REPRODUCED');
});

test('baseline required, arbitrary digest and forged lineage leave active state unchanged', () => {
  const objects = new EvidenceObjects(a.objects);
  const engine = new ReverificationEngine([a], objects, {python: false});
  assert.throws(() => engine.apply({type: 'REVOCATION', sha256: '0'.repeat(64)}), /FULL_BASELINE_REQUIRED/);
  const before = engine.full();
  assert.throws(() => engine.apply({type: 'REVOCATION', sha256: '0'.repeat(64)}), /EVENT_TARGET_UNKNOWN/);
  const bad = signed({row: 2, lotId: 'SYN-RICE-A', version: 2, predecessor: '1'.repeat(64)});
  assert.throws(() => engine.apply({type: 'CORRECTION', envelope: bad.envelope}, {anchor: bad.anchor}), /CORRECTION_LINEAGE_MISMATCH/);
  const malformed = bytesOf(methodDescriptor(''));
  objects.add([[sha(malformed), malformed]]);
  assert.throws(() => engine.apply({type: 'METHODOLOGY_UPDATE', previous_sha256: a.envelope.manifest.artifacts.methodology,
    replacement_sha256: sha(malformed)}), /METHODOLOGY_UNSUPPORTED/);
  assert.deepEqual(engine.snapshot(), before);
  const [hash, data] = [...a.objects.entries()][0];
  const copied = objects.read(hash);
  copied[0] ^= 255;
  assert.deepEqual(objects.read(hash), data);
  assert.throws(() => objects.add([[hash, copied]]), /OBJECT_DIGEST_MISMATCH/);
});

test('approved intake CLI bundle is portable and independent Python refuses altered bytes', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'naft-provenance-test-'));
  try {
    const demo = result(run(process.execPath, [cli, 'demo', join(tmp, 'demo')]));
    const js = result(run(process.execPath, [cli, 'verify', demo.bundle, '--anchor', demo.anchor]));
    const py = result(run('python3', [independent, demo.bundle, '--anchor', demo.anchor]));
    assert.equal(js.manifest_sha256, py.manifest_sha256);
    assert.deepEqual(js.result, py.result);
    assert.equal(py.python, 'INDEPENDENT_FRACTION_AND_SOURCE_MATCH');
    const record = JSON.parse(readFileSync(join(demo.bundle, 'manifest.json')));
    const plan = join(tmp, 'review-plan.json');
    writeFileSync(plan, JSON.stringify({baseline: [demo], events: [{type: 'REVOCATION', sha256: record.manifest.artifacts.raw_csv}]}));
    const runReport = result(run(process.execPath, [cli, 'reverify', plan]));
    assert.equal(runReport.baseline[0].status, 'REPRODUCED');
    assert.equal(runReport.final[0].reason, 'EVIDENCE_REVOKED');
    writeFileSync(join(demo.bundle, 'objects', record.manifest.artifacts.raw_csv), 'wrong bytes');
    const refused = run('python3', [independent, demo.bundle, '--anchor', demo.anchor]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /OBJECT_MISMATCH:raw_csv/);
    const publicPem = join(tmp, 'issuer.pem'), pin = join(tmp, 'pin.json');
    writeFileSync(publicPem, publicKey.export({type: 'spki', format: 'pem'}));
    result(run(process.execPath, [cli, 'pin', issuerId, publicPem, a.anchor.manifest_sha256, pin]));
    assert.deepEqual(JSON.parse(readFileSync(pin)), a.anchor);
  } finally { rmSync(tmp, {recursive: true, force: true}); }
});
