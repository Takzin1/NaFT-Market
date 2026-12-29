// Buyer Verification v3 (PROJECT VERITAS, Gate D): dimensions, eligibility, key lifecycle, registry statements,
// backward compatibility with version 2, the command line, and agreement with the independent Python checker.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync, cpSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {verifyCreditPackageV3, DIMENSIONS, REPORT_SCHEMA} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';
import {verifyCreditPackage} from '../../tools/credit-verifier/verify-credit-package.mjs';
import {assembleCreditPackage, signCreditPackage} from '../../packages/buyer-verification/credit-package.mjs';
import {possessionProof, publicKeyOf, keyIdOf} from '../../packages/trust-infrastructure/trust-domains.mjs';
import {v3World, newKey, DOCS} from '../buyer-v3-helpers.mjs';
import {oracleCase, summary, runOracle, GIVEN} from '../buyer-v3-oracle-bridge.mjs';
import {A, REASON} from '../helpers.mjs';

const VERIFIER = fileURLToPath(new URL('../../tools/credit-verifier/verify-credit-package-v3.mjs', import.meta.url));
const json = x => JSON.parse(JSON.stringify(x));
const dims = r => Object.fromEntries(DIMENSIONS.map(d => [d, r.dimensions[d].status]));
const codes = (r, d) => r.dimensions[d].codes;
const ALL_PASS = Object.fromEntries(DIMENSIONS.map(d => [d, 'PASS']));
const only = (over) => ({...ALL_PASS, ...over});

test('a listed credit with independently obtained material passes every dimension; the result is still not a purchase decision', async () => {
  const w = await v3World();
  const cid = w.tradedForest(), p = w.pkg(cid), r = verifyCreditPackageV3(p, w.context(cid));
  assert.equal(r.schema, REPORT_SCHEMA);
  assert.deepEqual(dims(r), ALL_PASS);
  assert.equal(r.market_eligibility.status, 'PASS');
  assert.equal(r.human_review_required, false);
  assert.equal(r.decision.made_by_verifier, false);
  assert.equal(r.legal_rights.status, 'NOT_ESTABLISHED');
  assert.equal(r.time.status, 'UNVERIFIED');
  assert.equal(r.time.signed_time, 'CLAIMED_BY_SIGNER');
  assert.equal(r.dimensions.provenance.detail.trust_path.kind, 'ANCHOR_CERTIFIED');
  assert.equal(r.dimensions.provenance.detail.evidence_content.status, 'ORIGINALS_MATCH');
  assert.match(r.dimensions.provenance.detail.evidence_content.note, /No check here shows an observation is true/);
  assert.match(r.boundary, /not a purchase decision, a certification, a registry holding or a legal right/);
  // Backward compatibility: the embedded version 2 report is what version 2 gives with the same key.
  assert.deepEqual(r.v2, verifyCreditPackage(p, {trustedKeys: {[w.packageKeyId]: publicKeyOf(w.packageKey)}}));
  assert.equal(r.v2.verdict, 'PASS');
});

test('a version 2 key list and nothing else: the checks version 2 makes pass, the rest is UNKNOWN, not FAIL', async () => {
  const w = await v3World();
  const cid = w.tradedForest(), p = w.pkg(cid);
  const r = verifyCreditPackageV3(p, {trust: {[w.packageKeyId]: publicKeyOf(w.packageKey)}, nowMs: w.clock.now + 60000});
  assert.deepEqual(dims(r), only({provenance: 'UNKNOWN', attestation: 'UNKNOWN', registry: 'UNKNOWN'}));
  assert.deepEqual(codes(r, 'provenance'), ['KEY_CHANNEL_NOT_INDEPENDENT:UNDECLARED', 'NO_KEY_HISTORY', 'EVIDENCE_INCLUDED_COPIES_ONLY']);
  assert.deepEqual(codes(r, 'attestation'), ['VERIFICATION_STATEMENT_NOT_SUPPLIED']);
  assert.equal(r.dimensions.attestation.detail.statement, 'HASH_RECORDED_ONLY');
  assert.deepEqual(codes(r, 'registry'), ['REGISTRY_STATEMENT_NOT_SUPPLIED']);
  assert.equal(r.market_eligibility.status, 'UNKNOWN');
  assert.equal(r.human_review_required, true);
  assert.equal(r.v2.verdict, 'PASS');
  // A key the buyer does not trust at all: version 2 fails the signature; version 3 says the integrity is unknown.
  const none = verifyCreditPackageV3(p, {trust: {}, nowMs: w.clock.now});
  assert.equal(none.v2.verdict, 'FAIL');
  assert.equal(none.dimensions.integrity.status, 'UNKNOWN');
  assert.deepEqual(codes(none, 'integrity'), ['SIGNING_KEY_NOT_TRUSTED']);
});

test('each piece of independent material, taken away or obtained through the package channel, leaves one dimension short of PASS', async () => {
  const w = await v3World();
  const cid = w.tradedForest(), p = w.pkg(cid), base = w.context(cid), DAY = 86400000;
  const cases = [
    ['no trust bundle', {bundle: null}, {integrity: 'UNKNOWN', provenance: 'UNKNOWN'}, 'provenance', ['NO_TRUST_PATH', 'NO_KEY_HISTORY']],
    ['originals from the same response', {originalsChannel: 'SAME_RESPONSE'}, {provenance: 'UNKNOWN'}, 'provenance', ['EVIDENCE_ORIGINALS_MATCH_SAME_CHANNEL']],
    ['one original missing', {originals: Object.fromEntries(Object.entries(base.originals).slice(1))}, {provenance: 'UNKNOWN'}, 'provenance', ['EVIDENCE_PARTIAL']],
    ['no originals, evidence root pinned', {originals: null, pins: {evidence_root: p.sections.evidence.evidence_root}}, {}, 'provenance', []],
    ['no verification statement', {verificationStatement: null}, {attestation: 'UNKNOWN'}, 'attestation', ['VERIFICATION_STATEMENT_NOT_SUPPLIED']],
    ['statement from the market API', {statementChannel: 'MARKET_API'}, {attestation: 'UNKNOWN'}, 'attestation', ['STATEMENT_NOT_INDEPENDENT:MARKET_API']],
    ['no registry statement', {registryStatement: null}, {registry: 'UNKNOWN'}, 'registry', ['REGISTRY_STATEMENT_NOT_SUPPLIED']],
    ['registry statement of undeclared origin', {registryStatement: {...base.registryStatement, obtained_via: {channel: 'UNDECLARED'}}}, {registry: 'UNKNOWN'}, 'registry', ['STATEMENT_NOT_INDEPENDENT:UNDECLARED']],
    ['eight days later', {nowMs: base.nowMs + 8 * DAY}, {registry: 'STALE', freshness: 'STALE'}, 'freshness', ['PACKAGE_OLDER_THAN_POLICY']],
    // The verifier clock is before the key was registered: the history does not hold the key yet either.
    ['package time after the verifier clock', {nowMs: w.clock.now - 3600e3}, {freshness: 'UNKNOWN', provenance: 'UNKNOWN'}, 'freshness', ['PACKAGE_TIME_AFTER_VERIFIER_CLOCK']],
    ['a later history the buyer saw', {pins: {history_position: {seq: 99, entry_hash: 'a'.repeat(64)}}}, {freshness: 'STALE'}, 'freshness', ['PACKAGE_OLDER_THAN_PINNED_HISTORY']]];
  for (const [label, over, expected, d, c] of cases) {
    const r = verifyCreditPackageV3(p, {...base, ...over});
    assert.deepEqual(dims(r), only(expected), label);
    assert.deepEqual(codes(r, d), c, label);
    assert.equal(r.market_eligibility.status === 'PASS', Object.keys(expected).length === 0, label);
  }
  // The anchor pinned through the market API itself is not independent.
  const same = await v3World({anchorChannel: 'MARKET_API'});
  const c2 = same.tradedForest(), r2 = verifyCreditPackageV3(same.pkg(c2), same.context(c2));
  assert.deepEqual(dims(r2), only({provenance: 'UNKNOWN'}));
  assert.deepEqual(codes(r2, 'provenance'), ['KEY_CHANNEL_NOT_INDEPENDENT:MARKET_API']);
});

test('contradictions fail: an original, the statement, the registry quantity, holder or status, a reconciled statement that differs', async () => {
  const w = await v3World();
  const cid = w.tradedForest(), p = w.pkg(cid), base = w.context(cid), ref = w.market.s.credits.get(cid).registry.registry_reference;
  const first = Object.keys(base.originals)[0];
  let r = verifyCreditPackageV3(p, {...base, originals: {...base.originals, [first]: {...base.originals[first], content: {...base.originals[first].content, revised: '1'}}}});
  assert.equal(r.dimensions.provenance.status, 'FAIL');
  assert.deepEqual(r.dimensions.provenance.detail.evidence_content.differ, [first]);
  r = verifyCreditPackageV3(p, {...base, verificationStatement: Buffer.from('another statement')});
  assert.deepEqual(codes(r, 'attestation'), ['VERIFICATION_STATEMENT_DIFFERS']);
  const later = (patch, label) => {
    w.mock.alterEntry(ref, patch);
    const st = w.mock.statement(w.clock.now + 1000);
    w.mock.alterEntry(ref, Object.fromEntries(Object.keys(patch).map(k => [k, {quantity: '60', holder_tenant: w.market.s.credits.get(cid).holder_tenant, status: 'ISSUED'}[k]])));
    const x = verifyCreditPackageV3(p, {...base, registryStatement: {obtained_via: {channel: 'REGISTRY_PORTAL'}, statement: st}});
    assert.equal(x.dimensions.registry.status, 'FAIL', label);
    assert.ok(x.added_checks.find(c => c.check === 'REGISTRY_STATEMENT').detail.notes.includes('STATEMENT_IS_NOT_THE_RECONCILED_ONE'), label);
    return x;
  };
  assert.ok(codes(later({quantity: '59'}, 'quantity'), 'registry').includes('REGISTRY_QUANTITY_DIFFERS'));
  r = later({holder_tenant: 'T-TRADE'}, 'holder: suspected transfer outside the market');
  assert.ok(codes(r, 'registry').includes('REGISTRY_HOLDER_DIFFERS'));
  assert.equal(r.market_eligibility.never_purchasable, false);
  r = later({status: 'RETIRED'}, 'retired at the registry, listed here');
  assert.ok(codes(r, 'registry').includes('REGISTRY_SHOWS_RETIRED'));
  assert.equal(r.market_eligibility.status, 'FAIL');
  assert.equal(r.market_eligibility.never_purchasable, true);
  // Same as-of time as the reconciliation, different content.
  const st = json(base.registryStatement.statement); st.entries[0].quantity = '61';
  r = verifyCreditPackageV3(p, {...base, registryStatement: {obtained_via: {channel: 'REGISTRY_PORTAL'}, statement: st}});
  assert.ok(codes(r, 'registry').includes('RECONCILED_STATEMENT_DIFFERS'));
  // A second registry entry for the same credit.
  const two = json(base.registryStatement.statement); two.entries.push({...two.entries[0], registry_reference: 'MCR-REF-FOREIGN-1'});
  r = verifyCreditPackageV3(p, {...base, registryStatement: {obtained_via: {channel: 'REGISTRY_PORTAL'}, statement: two}});
  assert.ok(codes(r, 'registry').includes('MORE_THAN_ONE_REGISTRY_ENTRY_FOR_CREDIT'));
});

test('key lifecycle: a revoked key fails; a key rotated after signing is accepted only on the claimed time and goes to a person', async () => {
  const w = await v3World();
  const cid = w.tradedForest(), before = w.pkg(cid);
  w.clock.now += 600e3;
  const next = newKey(), cert = w.certify(next, {action: 'ROTATE', replacesKeyId: w.packageKeyId});
  w.ex(A.admin, 'ROTATE_SIGNING_KEY', {certificate: cert, possession_proof: possessionProof(next, cert), reason: 'scheduled rotation in the research sandbox'});
  w.clock.now += 1000;
  const ctx = w.context(cid);
  let r = verifyCreditPackageV3(before, ctx);
  assert.equal(r.dimensions.provenance.status, 'UNKNOWN');
  assert.equal(r.dimensions.provenance.detail.key_status.code, 'ACCEPTED_RETIRED_KEY_ON_CLAIMED_TIME');
  assert.equal(r.dimensions.provenance.detail.key_status.time_basis, 'CLAIMED_SIGNING_TIME');
  assert.ok(r.human_review_reasons.includes('SIGNED_WITH_RETIRED_KEY_ON_CLAIMED_TIME'));
  r = verifyCreditPackageV3(w.pkg(cid), ctx);
  assert.equal(r.dimensions.provenance.status, 'FAIL');
  assert.deepEqual(codes(r, 'provenance'), ['SIGNED_AFTER_KEY_RETIRED']);
  r = verifyCreditPackageV3(w.pkg(cid, {key: next}), ctx);
  assert.equal(r.dimensions.provenance.status, 'PASS');
  // Revocation is final: even packages signed before it fail.
  w.ex(A.risk, 'REVOKE_SIGNING_KEY', {key_id: keyIdOf(publicKeyOf(next)), reason: 'suspected key exposure in the research sandbox'});
  r = verifyCreditPackageV3(w.pkg(cid, {key: next}), w.context(cid));
  assert.deepEqual(codes(r, 'provenance'), ['KEY_REVOKED']);
  // A history that does not extend the head the buyer pinned.
  r = verifyCreditPackageV3(before, {...w.context(cid), trust: {...ctx.trust, pinned_history_head: {seq: 1, entry_hash: 'b'.repeat(64)}}});
  assert.equal(r.dimensions.provenance.detail.key_status.code, 'KEY_HISTORY_BROKEN');
});

test('record states: RETIRED is never purchasable, ISSUED is not listed, a correction after verification holds the record', async () => {
  const w = await v3World();
  const cid = w.submit('ACT-FOREST-F1');
  w.toVerified(cid);
  w.state.reconciledAt = w.issue(cid, '60');
  let r = verifyCreditPackageV3(w.pkg(cid), w.context(cid));
  assert.deepEqual(dims(r), ALL_PASS);
  assert.deepEqual(r.market_eligibility.blocking, ['NOT_LISTED:ISSUED']);
  assert.equal(r.market_eligibility.status, 'FAIL');
  w.party(cid, 'REQUEST_RETIREMENT', {beneficiary_label: 'Synthetic beneficiary for the research sandbox'});
  w.relay.step();
  w.state.reconciledAt = w.reconcile();
  assert.equal(w.market.s.credits.get(cid).state, 'RETIRED');
  r = verifyCreditPackageV3(w.pkg(cid), w.context(cid));
  assert.equal(r.dimensions.registry.status, 'PASS', 'the registry agrees that the credit is retired');
  assert.deepEqual(codes(r, 'rights'), ['STATE:RETIRED']);
  assert.equal(r.market_eligibility.status, 'FAIL');
  assert.equal(r.market_eligibility.never_purchasable, true);
  // Correction after verification: attestation fails, the record is disputed, the result still recomputes.
  const w2 = await v3World();
  const c2 = w2.tradedForest(), doc = DOCS.filter(d => d.activity_id === 'ACT-FOREST-F1')[0];
  w2.ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: c2, document: {...doc, content: {...doc.content, revised: '1'}}, reason: REASON});
  const ctx = w2.context(c2);
  ctx.originals[doc.evidence_id] = {...doc, content: {...doc.content, revised: '1'}};
  r = verifyCreditPackageV3(w2.pkg(c2), ctx);
  assert.equal(r.dimensions.reproducibility.status, 'PASS');
  assert.deepEqual(codes(r, 'attestation'), ['VERIFIED_RESULT_IS_NOT_CURRENT']);
  assert.deepEqual(codes(r, 'rights'), ['STATE:DISPUTED']);
  assert.equal(r.market_eligibility.never_purchasable, false);
  // A methodology with a newer version: the package is stale, not failed.
  const w3 = await v3World();
  const c3 = w3.submit('ACT-RICE-A1');
  w3.toVerified(c3);
  r = verifyCreditPackageV3(w3.pkg(c3), w3.context(c3));
  assert.equal(r.dimensions.freshness.status, 'STALE');
  assert.deepEqual(codes(r, 'freshness'), ['NEWER_METHODOLOGY_VERSION_KNOWN']);
  // The rice formulas read the derived input monitoring_days, whose lineage node is the monitoring node (Gate F fix).
  assert.equal(r.dimensions.integrity.status, 'PASS');
  assert.equal(r.added_checks.find(c => c.check === 'LINEAGE_FORMULA_EDGES').status, 'PASS');
  assert.equal(r.dimensions.registry.status, 'NOT_APPLICABLE');
});

test('property: taking material away or marking it dependent never improves a dimension, and never turns one into FAIL', async t => {
  const w = await v3World();
  const cid = w.tradedForest(), p = w.pkg(cid), base = w.context(cid);
  const rank = {FAIL: 0, STALE: 1, UNKNOWN: 2, NOT_APPLICABLE: 3, PASS: 4};
  const full = dims(verifyCreditPackageV3(p, base));
  let seed = 7, runs = 0, held = 0; const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296;
  const removals = [c => ({...c, bundle: null}), c => ({...c, originals: null}), c => ({...c, originalsChannel: 'BUNDLED_WITH_ARTIFACT'}), c => ({...c, verificationStatement: null}),
    c => ({...c, statementChannel: 'SAME_RESPONSE'}), c => ({...c, registryStatement: null}), c => (c.registryStatement ? {...c, registryStatement: {...c.registryStatement, obtained_via: {channel: 'MARKET_API'}}} : c),
    c => ({...c, trust: {[w.packageKeyId]: publicKeyOf(w.packageKey)}})];
  for (let i = 0; i < 200; i++) {
    let c = {...base};
    const picked = removals.filter(() => rnd() < 0.4);
    for (const f of picked) c = f(c);
    const r = verifyCreditPackageV3(p, c), d = dims(r);
    for (const k of DIMENSIONS) { assert.ok(rank[d[k]] <= rank[full[k]], k); assert.notEqual(d[k], 'FAIL', k + ' after removing material'); }
    if (picked.length) { assert.notEqual(r.market_eligibility.status, 'PASS'); held++; }
    runs++;
  }
  t.diagnostic(runs + ' random subsets of the buyer material; ' + held + ' with something removed, none PASS, none FAIL');
});

test('the independent Python checker agrees on every dimension, eligibility and added check', async t => {
  const w = await v3World();
  const cid = w.tradedForest(), p = json(w.pkg(cid)), base = w.context(cid);
  const contexts = [base, {...base, bundle: null}, {...base, originalsChannel: 'SAME_RESPONSE'}, {...base, verificationStatement: null}, {...base, registryStatement: null},
    {...base, nowMs: base.nowMs + 8 * 86400000}, {...base, trust: {}}, {...base, originals: null, pins: {evidence_root: p.sections.evidence.evidence_root}},
    {...base, verificationStatement: Buffer.from('other')}, {...base, pins: {history_position: {seq: 99, entry_hash: 'a'.repeat(64)}}},
    {...base, pins: {history_position: {seq: 2, entry_hash: 'a'.repeat(64)}}}, {...base, trust: {...base.trust, pinned_history_head: {seq: 1, entry_hash: 'b'.repeat(64)}}}];
  const leaves = (v, path = [], out = []) => { if (v === null || typeof v !== 'object') { out.push(path); return out; } for (const k of Array.isArray(v) ? v.keys() : Object.keys(v)) leaves(v[k], path.concat([k]), out); return out; };
  const op = v => typeof v === 'string' ? (/[0-9a-f]$/.test(v) ? v.slice(0, -1) + (v.at(-1) === '0' ? '1' : '0') : v + 'x') : typeof v === 'number' ? v + 1 : typeof v === 'boolean' ? !v : 'x';
  const reseal = path => { const s = json(p.sections), parent = path.slice(0, -1).reduce((o, k) => o[k], s); parent[path.at(-1)] = op(parent[path.at(-1)]);
    return signCreditPackage(assembleCreditPackage(s, {creditId: p.manifest.credit_id, createdAtMs: Date.parse(p.manifest.created_at), asOfJournalSeq: p.manifest.as_of_journal_seq}), {privateKey: w.packageKey, signedAtMs: w.clock.now}); };
  // A seeded sample of the value changes by default; NFTM_V3_FULL=1 runs all of them.
  const all = leaves(p.sections), full = process.env.NFTM_V3_FULL === '1';
  let seed = 20261229; const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296;
  const picked = full ? all : all.filter(() => rnd() < 0.15);
  const cases = [], js = [];
  for (const c of contexts) { const r = verifyCreditPackageV3(p, c); cases.push(oracleCase(p, c, r)); js.push(summary(r)); }
  for (const path of picked) { const q = reseal(path), r = verifyCreditPackageV3(q, base); cases.push(oracleCase(q, base, r)); js.push(summary(r)); }
  const o = runOracle(cases);
  if (!o.available) {
    if (process.env.NFTM_REQUIRE_ORACLE === '1') assert.fail('python3 is required: ' + o.error);
    t.skip('python3 not available: ' + o.error);
    return;
  }
  const {canonical} = await import('../../tools/credit-verifier/verify-credit-package.mjs');
  const differ = o.results.map((py, i) => canonical(py) === canonical(js[i]) ? null : {i, js: js[i], py}).filter(Boolean);
  assert.deepEqual(differ, []);
  // What the Python checker finds on its own, with every given version 2 status set to PASS.
  const blind = runOracle(cases.map(c => ({...c, given: {stopped: c.given.stopped, ...Object.fromEntries(GIVEN.map(n => [n, 'PASS']))}})));
  const fails = x => Object.values(x.dimensions).includes('FAIL');
  const jsFail = js.slice(contexts.length).filter(fails).length, alone = blind.results.slice(contexts.length).filter((x, i) => fails(js[contexts.length + i]) && fails(x)).length;
  assert.ok(blind.results.slice(contexts.length).every((x, i) => !fails(x) || fails(js[contexts.length + i])), 'the Python checker alone never fails what JavaScript passes');
  t.diagnostic(cases.length + ' cases (' + contexts.length + ' contexts, ' + picked.length + ' of ' + all.length + ' value changes): 0 disagreements; on its own the Python checker fails '
    + alone + ' of the ' + jsFail + ' changes JavaScript fails');
});

test('command line: exit codes, files, the originals folder, and a copy outside the repository', async () => {
  const w = await v3World();
  const cid = w.tradedForest(), p = w.pkg(cid), ctx = w.context(cid);
  const dir = mkdtempSync(join(tmpdir(), 'nftm-v3-'));
  try {
    const put = (name, v) => { const f = join(dir, name); writeFileSync(f, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v)); return f; };
    const pkgFile = put('package.json', p), trust = put('trust.json', ctx.trust), bundle = put('bundle.json', ctx.bundle), reg = put('registry.json', ctx.registryStatement);
    const stmt = put('statement.txt', ctx.verificationStatement);
    mkdirSync(join(dir, 'originals'));
    for (const d of Object.values(ctx.originals)) writeFileSync(join(dir, 'originals', d.evidence_id + '.json'), JSON.stringify(d));
    const full = ['--trust', trust, '--trust-bundle', bundle, '--registry-statement', reg, '--originals', join(dir, 'originals'), '--originals-channel', 'REGISTRANT_DIRECT',
      '--verification-statement', stmt, '--statement-channel', 'VERIFIER_DIRECT', '--now', String(ctx.nowMs)];
    const run = (args, script = VERIFIER) => spawnSync(process.execPath, [script, ...args], {encoding: 'utf8'});
    let x = run([pkgFile, ...full, '--out', join(dir, 'report.json'), '--require-eligible']);
    assert.equal(x.status, 0, x.stderr);
    assert.equal(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).market_eligibility.status, 'PASS');
    x = run([pkgFile, '--trusted-keys', put('keys.json', {[w.packageKeyId]: publicKeyOf(w.packageKey)}), '--now', String(ctx.nowMs)]);
    assert.equal(x.status, 0, 'UNKNOWN dimensions do not fail the command');
    assert.equal(JSON.parse(x.stdout).market_eligibility.status, 'UNKNOWN');
    x = run([pkgFile, '--trusted-keys', join(dir, 'keys.json'), '--now', String(ctx.nowMs), '--require-eligible']);
    assert.equal(x.status, 1);
    x = run([pkgFile, ...full, '--verification-statement', put('other.txt', 'other')]);
    assert.equal(x.status, 1, 'a FAIL dimension exits 1');
    assert.equal(run([pkgFile]).status, 2);
    assert.equal(run([join(dir, 'missing.json'), '--trust', trust]).status, 2);
    assert.equal(run([pkgFile, '--trust', trust, '--now', 'yesterday']).status, 2);
    // The two verifier folders copied outside the repository still run, and import built-in modules and each other only.
    const copy = join(dir, 'copy');
    cpSync(fileURLToPath(new URL('../../tools/credit-verifier/', import.meta.url)), join(copy, 'credit-verifier'), {recursive: true});
    cpSync(fileURLToPath(new URL('../../tools/trust-verifier/', import.meta.url)), join(copy, 'trust-verifier'), {recursive: true});
    x = run([pkgFile, ...full, '--require-eligible'], join(copy, 'credit-verifier', 'verify-credit-package-v3.mjs'));
    assert.equal(x.status, 0, x.stderr);
    for (const f of ['credit-verifier/verify-credit-package-v3.mjs', 'trust-verifier/verify-trust.mjs']) {
      const imports = [...readFileSync(join(copy, f), 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]);
      assert.ok(imports.every(i => i.startsWith('node:') || i.startsWith('./') || i.startsWith('../trust-verifier/')), f + ': ' + imports);
    }
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
