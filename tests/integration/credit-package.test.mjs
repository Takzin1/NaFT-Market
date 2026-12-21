// Buyer verification v2: the signed credit verification package and the offline verifier (tools/credit-verifier).
// Normal, tampered, missing and old-version packages; a signer that alters content and re-signs; pins from a separate
// channel; an independent Python recomputation; the command line; and the verifier's independence from the market code.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, copyFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {generateKeyPairSync} from 'node:crypto';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMockCreditRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {assembleCreditPackage, signCreditPackage, keyIdOf, publicKeyOf, CREDIT_PACKAGE_SECTIONS} from '../../packages/buyer-verification/credit-package.mjs';
import {verifyCreditPackage, evaluatePack, SECTIONS, PIN_KEYS} from '../../tools/credit-verifier/verify-credit-package.mjs';
import {A, T0, fixtures, REASON} from '../helpers.mjs';
import {startApp} from '../http-helpers.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const VERIFIER = fileURLToPath(new URL('../../tools/credit-verifier/verify-credit-package.mjs', import.meta.url));
const ORACLE = fileURLToPath(new URL('../oracle/quantification_oracle.py', import.meta.url));
const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY', ASSET = 'AST-000004';
const codeOf = fn => { try { fn(); } catch (e) { return e.code; } return null; };
const signer = generateKeyPairSync('ed25519').privateKey, stranger = generateKeyPairSync('ed25519').privateKey;
const TRUSTED = {[keyIdOf(publicKeyOf(signer))]: publicKeyOf(signer)};

async function world({seedTag = 'pkg'} = {}) {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal: new MemoryJournal(), clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: seedTag + '-test-' + String(++n).padStart(6, '0')});
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const submit = id => { const a = ACTIVITIES.find(x => x.activity_id === id);
    return ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}, documents: DOCS.filter(d => d.activity_id === id)}).subject; };
  const party = (cid, transition, evidence, actor = A.seller) => ex(actor, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition, ...(evidence ? {evidence} : {})});
  const staff = (cid, transition, evidence, reason = REASON) => ex(A.risk, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition, reason, ...(evidence ? {evidence} : {})});
  const toVerified = (cid, reason) => { party(cid, 'QUANTIFY'); party(cid, 'REQUEST_VERIFICATION');
    return staff(cid, 'VERIFY', {statement_sha256: 'c'.repeat(64), attested_result_hash: market.s.credits.get(cid).quantification.result_hash}, reason); };
  const issue = (cid, quantity) => { party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: quantity}); relay.step();
    return ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(clock.now)}).reconciliation; };
  const pkg = (cid, actor = A.risk, key = signer) => signCreditPackage(market.creditVerificationPackage(cid, actor), {privateKey: key, signedAtMs: clock.now});
  return {market, clock, ex, submit, party, staff, toVerified, issue, pkg};
}

const verify = (p, pins) => verifyCreditPackage(p, {trustedKeys: TRUSTED, pins});
const check = (report, name) => report.checks.find(c => c.check === name) || null;
const statusOf = (report, name) => (check(report, name) || {}).status || null;
const failing = report => report.checks.filter(c => c.status === 'FAIL').map(c => c.check);
// Packages travel as JSON: copies go through JSON so that no two sections share an object.
const json = x => JSON.parse(JSON.stringify(x));
const tamper = (p, fn) => { const c = json(p); fn(c); return c; };
// A signer that holds the trusted key alters a section and re-signs: the manifest and signature then check, so only
// the content checks can catch the change.
function reseal(p, fn, key = signer) {
  const sections = json(p.sections);
  fn(sections);
  const m = p.manifest;
  return signCreditPackage(assembleCreditPackage(sections, {creditId: m.credit_id, createdAtMs: Date.parse(m.created_at), asOfJournalSeq: m.as_of_journal_seq}), {privateKey: key, signedAtMs: T0});
}
// Seeded generator (linear congruential) for the property runs.
const random = seed => { let s = seed >>> 0; return () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296; };
function leaves(value, path = [], out = []) {
  if (value === null || typeof value !== 'object') { out.push(path); return out; }
  for (const k of Array.isArray(value) ? value.keys() : Object.keys(value)) leaves(value[k], path.concat([k]), out);
  return out;
}
function mutateAt(root, path) {
  const parent = path.slice(0, -1).reduce((o, k) => o[k], root), k = path.at(-1), v = parent[k];
  if (typeof v === 'string') parent[k] = /[0-9a-f]$/.test(v) ? v.slice(0, -1) + (v.at(-1) === '0' ? '1' : '0') : v + 'x';
  else if (typeof v === 'number') parent[k] = v + 1;
  else if (typeof v === 'boolean') parent[k] = !v;
  else parent[k] = 'x';
}

/** Forest credit: issued at 60 (below the research estimate), reconciled, listed on AST-000004 and 5 units traded. */
async function tradedForest() {
  const w = await world();
  const cid = w.submit('ACT-FOREST-F1');
  w.toVerified(cid);
  assert.equal(w.issue(cid, '60').matched, 1);
  assert.equal(w.party(cid, 'LIST', {asset_id: ASSET}).state, 'LISTED');
  w.ex(A.buyer, 'PLACE_ORDER', {asset_id: ASSET, side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '5'});
  assert.equal([...w.market.s.trades.values()].filter(t => t.asset_id === ASSET).length, 1);
  return {...w, cid};
}

test('a reconciled, listed and traded credit passes every check; the buyer of the units may verify, an unrelated tenant may not', async () => {
  const w = await tradedForest();
  const p = w.pkg(w.cid, A.buyer);
  assert.deepEqual(p.manifest.sections.map(s => s.name), [...CREDIT_PACKAGE_SECTIONS]);
  assert.deepEqual([...SECTIONS], [...CREDIT_PACKAGE_SECTIONS]);
  const r = verify(p);
  assert.equal(r.verdict, 'PASS', JSON.stringify(r.checks.filter(c => c.status !== 'PASS')));
  assert.deepEqual(r.checks.filter(c => c.status !== 'PASS').map(c => c.check + ':' + c.status), ['PINNED_VALUES:SKIPPED']);
  assert.equal(check(r, 'RECOMPUTATION').detail.quantity, '111.375');
  assert.equal(check(r, 'REGISTRY').detail.issued_quantity, '60');
  assert.ok(check(r, 'LINEAGE_VALUES').detail.recomputed_nodes >= 10);
  assert.equal(check(r, 'CREDIT_STATE').detail.legal_rights_basis, 'NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS');
  assert.match(r.boundary, /does not show that any observation is true/);
  // Trades: quantity and price, the caller's own flag; no counterparty is named.
  assert.deepEqual(p.sections.trades.items.map(t => [t.quantity, t.price, t.currency, t.own]), [['5', '11.4', 'SIM-USDC', true]]);
  const text = JSON.stringify(p.sections.trades);
  for (const forbidden of ['buyer_tenant', 'seller_tenant', 'T-FOOD', 'u-buyer-food']) assert.ok(!text.includes(forbidden), forbidden);
  // Documents were refused personal-data and coordinate keys on submission; none appear in the package.
  const docs = JSON.stringify(p.sections.evidence.documents);
  for (const key of ['"lat', '"lon', '"coordinates', '"address', '"email', '"phone']) assert.ok(!docs.includes(key), key);
  assert.ok(p.sections.evidence.documents.every(d => d.synthetic === true));
  // Another tenant that neither holds the record nor traded the asset gets nothing.
  assert.equal(codeOf(() => w.market.creditVerificationPackage(w.cid, A.buyer2)), 'CREDIT_NOT_FOUND');
  assert.equal(codeOf(() => w.market.creditVerificationPackage(w.cid, null)), 'CREDIT_NOT_FOUND');
  // Making a package changes nothing in the market.
  const before = w.market.journal.count;
  w.pkg(w.cid, A.admin);
  assert.equal(w.market.journal.count, before);
});

test('a package altered after signing fails: content, manifest, signature, key and signature block', async () => {
  const w = await tradedForest();
  const p = w.pkg(w.cid);
  const doc = tamper(p, c => { c.sections.evidence.documents[0].content = {...c.sections.evidence.documents[0].content, tampered: '1'}; });
  let r = verify(doc);
  assert.equal(r.verdict, 'FAIL');
  assert.deepEqual(check(r, 'MANIFEST').detail.hash_differs, ['evidence']);
  assert.ok(check(r, 'EVIDENCE_DOCUMENTS').detail.some(x => x.startsWith('DOCUMENT_HASH_DIFFERS:')));
  // Fixing the manifest hash breaks the signature over the manifest.
  const fixed = tamper(doc, c => { const e = c.manifest.sections.find(s => s.name === 'evidence'); e.sha256 = e.sha256.replace(/.$/, x => x === '0' ? '1' : '0'); });
  r = verify(fixed);
  assert.equal(check(r, 'SIGNATURE').detail, 'SIGNED_HEADER_DOES_NOT_MATCH_MANIFEST');
  r = verify(tamper(p, c => { c.signature.signature = Buffer.from('x'.repeat(64)).toString('base64url'); }));
  assert.deepEqual(failing(r), ['SIGNATURE']);
  assert.equal(check(r, 'SIGNATURE').detail, 'SIGNATURE_INVALID');
  // Signed by a key the verifier does not trust, or with the package's own key swapped in: refused.
  r = verify(w.pkg(w.cid, A.risk, stranger));
  assert.deepEqual(failing(r), ['SIGNATURE']);
  assert.equal(check(r, 'SIGNATURE').detail, 'KEY_NOT_IN_TRUSTED_LIST');
  r = verify(tamper(p, c => { c.signature.public_key = publicKeyOf(stranger); }));
  assert.equal(statusOf(r, 'SIGNATURE'), 'PASS', 'the key inside the package is not used: the trusted list is');
  r = verify(tamper(p, c => { delete c.signature; }));
  assert.deepEqual(failing(r), ['SIGNATURE']);
  r = verifyCreditPackage(p, {trustedKeys: {}});
  assert.deepEqual(failing(r), ['SIGNATURE']);
});

test('a signer that alters content and re-signs is caught by the content checks', async () => {
  const w = await tradedForest();
  const p = w.pkg(w.cid);
  const cases = [
    ['document content', s => { s.evidence.documents.find(d => d.type !== 'baseline_record').content.note_x = '1'; }, ['EVIDENCE_DOCUMENTS', 'LINEAGE_VALUES']],
    ['leaf replaced to hide a new document', s => { const d = s.evidence.documents[0]; d.content = {...d.content, extra: '1'}; s.evidence.leaves[0].sha256 = 'f'.repeat(64); }, ['EVIDENCE_DOCUMENTS', 'EVIDENCE_ROOT', 'EVIDENCE_PROOFS']],
    ['declared input', s => { const k = Object.keys(s.activity.inputs).find(x => /^[0-9]/.test(s.activity.inputs[x])); s.activity.inputs[k] = '999'; }, ['RESULT_HASH']],
    ['methodology parameter', s => { const k = Object.keys(s.methodology.pack.parameters)[0]; s.methodology.pack.parameters[k].value = '9'; s.methodology.pack_hash = '0'.repeat(64); }, ['METHODOLOGY_PACK']],
    ['quantity', s => { s.quantification.result.quantity.value = '999.000'; }, ['RECOMPUTATION', 'RESULT_HASH']],
    ['history entry reason', s => { s.history.entries[1].reason = 'Rewritten.'; }, ['HISTORY_CHAIN']],
    ['history entry removed', s => { s.history.entries.splice(1, 1); }, ['HISTORY_CHAIN']],
    ['state not from history', s => { s.credit.state = 'RETIRED'; }, ['HISTORY_CHAIN']],
    ['lineage value', s => { s.lineage.nodes.find(n => n.id.startsWith('calc:')).value_hash = 'calc|r1'; }, ['LINEAGE_VALUES']],
    ['lineage edge type', s => { s.lineage.edges[0].type = 'owns'; }, ['LINEAGE_STRUCTURE']],
    ['trades above the registry quantity', s => { s.trades.items[0].quantity = '61'; }, ['TRADES']],
    ['uncertainty treatment', s => { s.uncertainty.treatment = 'MIDPOINT'; }, ['UNCERTAINTY']],
    ['open disputing finding hidden as resolved, then shown', s => { s.reconciliation.findings.push({finding_id: 'CRF-X', code: 'REGISTRY_MISMATCH', status: 'OPEN', disputing: true}); }, ['RECONCILIATION']],
  ];
  for (const [name, fn, expected] of cases) {
    const r = verify(reseal(p, fn));
    assert.equal(statusOf(r, 'SIGNATURE'), 'PASS', name);
    assert.equal(statusOf(r, 'MANIFEST'), 'PASS', name);
    assert.equal(r.verdict, 'FAIL', name);
    for (const c of expected) assert.ok(failing(r).includes(c), name + ': ' + c + ' in ' + failing(r).join(','));
  }
});

test('property: any one changed value fails the package; re-signed changes to checked content also fail', async t => {
  const w = await tradedForest();
  const p = w.pkg(w.cid);
  const seeds = Number(process.env.NFTM_FUZZ_SEEDS || 4), perSeed = Number(process.env.NFTM_FUZZ_STEPS || 60);
  const all = leaves(p.sections).filter(path => !(path[0] === 'uncertainty' && p.sections.uncertainty === null));
  // Content the verifier recomputes or chains: a re-signed change here must still fail.
  const checked = all.filter(([s, a, , c]) => s === 'evidence' && ['documents', 'leaves', 'proofs'].includes(a) || s === 'activity' || s === 'history' && a === 'entries'
    || s === 'quantification' && a === 'result' || s === 'methodology' && a === 'pack' || s === 'lineage' && a === 'nodes' && c === 'value_hash' || s === 'uncertainty');
  let unsigned = 0, resigned = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const rnd = random(seed);
    for (let i = 0; i < perSeed; i++) {
      const path = all[Math.floor(rnd() * all.length)];
      const r1 = verify(tamper(p, c => mutateAt(c.sections, path)));
      assert.equal(r1.verdict, 'FAIL', 'unsigned change at ' + path.join('.'));
      assert.equal(statusOf(r1, 'MANIFEST'), 'FAIL', path.join('.'));
      unsigned++;
      const cpath = checked[Math.floor(rnd() * checked.length)];
      // A lineage value hash of a node the verifier cannot recompute is structure only: skip those.
      if (cpath[1] === 'nodes') { const node = p.sections.lineage.nodes[cpath[2]]; if (!/^(ev|mth|res|par|in|calc|cond|mon):/.test(node.id)) continue; }
      const r2 = verify(reseal(p, s => mutateAt(s, cpath)));
      assert.equal(r2.verdict, 'FAIL', 're-signed change at ' + cpath.join('.') + ' -> ' + JSON.stringify(r2.checks.filter(c => c.status !== 'PASS').map(c => c.check)));
      resigned++;
    }
  }
  t.diagnostic(seeds + ' seeds: ' + unsigned + ' unsigned and ' + resigned + ' re-signed changes, all FAIL; ' + all.length + ' values, ' + checked.length + ' in checked content');
});

// Values a signer that holds the trusted key can change and re-sign without any check failing: nothing else in the
// package records them, so they are the signer's statement only (docs/BUYER_VERIFICATION_V2.md lists them). The test
// changes every value of a traded forest package once; a change outside this list must fail, and every listed path must
// still be one the checks cannot see (so that the list does not grow or go stale unnoticed).
const SIGNER_STATEMENT_ONLY = Object.freeze([
  'credit.revision', 'credit.boundary', 'methodology.known_versions.[].supersedes', 'evidence.versions.[].versions.[].at',
  'lineage.schema', 'lineage.note', 'lineage.nodes.[].key', 'lineage.nodes.[].value_hash', 'lineage.edges.[].slot',
  'reconciliation.runs.[].source', 'reconciliation.runs.[].statement_hash', 'reconciliation.runs.[].as_of', 'reconciliation.runs.[].run_at', 'reconciliation.runs.[].matched',
  'trades.quantity_decimals', 'trades.items.[].trade_id', 'trades.items.[].quantity', 'trades.items.[].price', 'trades.items.[].currency', 'trades.items.[].executed_at', 'trades.items.[].own']);

test('coverage: every value of a package is changed once and re-signed; only the listed signer statements pass', async t => {
  const w = await tradedForest();
  const p = json(w.pkg(w.cid));
  const all = leaves(p.sections), passed = new Map();
  for (const path of all) {
    const r = verify(reseal(p, s => mutateAt(s, path)));
    if (r.verdict !== 'FAIL') { const k = path.map(x => typeof x === 'number' ? '[]' : x).join('.'); passed.set(k, (passed.get(k) || 0) + 1); }
  }
  const outside = [...passed.keys()].filter(k => !SIGNER_STATEMENT_ONLY.includes(k));
  assert.deepEqual(outside, [], 'changes that passed outside the list');
  assert.deepEqual(SIGNER_STATEMENT_ONLY.filter(k => !passed.has(k)), [], 'listed paths now caught: shorten the list and the document');
  // Of the lineage value hashes, only nodes the verifier cannot recompute pass (gate, verification, credit, activity, trade).
  const structural = p.sections.lineage.nodes.filter(n => !/^(ev|mth|res|par|in|calc|cond|mon):/.test(n.id)).length;
  assert.equal(passed.get('lineage.nodes.[].value_hash'), structural);
  const undetected = [...passed.values()].reduce((a, b) => a + b, 0);
  t.diagnostic(all.length + ' values; ' + (all.length - undetected) + ' changes fail after re-signing, ' + undetected + ' pass (signer statement only, ' + SIGNER_STATEMENT_ONLY.length + ' paths)');
});

test('missing parts fail: a section, a document, a proof, a section that is not an object, a field a check reads', async () => {
  const w = await tradedForest();
  const p = w.pkg(w.cid);
  let r = verify(tamper(p, c => { delete c.sections.lineage; }));
  assert.equal(r.verdict, 'FAIL');
  assert.deepEqual(check(r, 'MANIFEST').detail.missing, ['lineage']);
  assert.equal(check(r, 'RECOMPUTATION'), null, 'content checks stop when a section is missing');
  r = verify(tamper(p, c => { c.sections.extra = {}; }));
  assert.deepEqual(check(r, 'MANIFEST').detail.unexpected, ['extra']);
  r = verify(reseal(p, s => { s.evidence.documents.pop(); }));
  assert.ok(check(r, 'EVIDENCE_DOCUMENTS').detail.includes('DOCUMENT_COUNT_DIFFERS'));
  r = verify(reseal(p, s => { s.evidence.proofs = []; }));
  assert.equal(statusOf(r, 'EVIDENCE_PROOFS'), 'FAIL');
  r = verify(reseal(p, s => { s.history = null; }));
  assert.deepEqual(check(r, 'SECTION_STRUCTURE').detail, {code: 'SECTION_NOT_AN_OBJECT', sections: ['history']});
  r = verify(reseal(p, s => { delete s.activity.monitoring; }));
  assert.equal(r.verdict, 'FAIL');
  assert.equal(check(r, 'SECTION_STRUCTURE').detail.code, 'SECTION_MALFORMED');
  r = verify(reseal(p, s => { s.history.entries = []; }));
  assert.equal(statusOf(r, 'HISTORY_CHAIN'), 'FAIL');
  for (const bad of [null, 'text', [], {}]) assert.equal(verify(bad).verdict, 'FAIL');
});

test('old versions: a version 1 package is refused; a newer methodology version is a warning; strict mode fails it', async () => {
  const w = await world();
  const p = (() => { const cid = w.submit('ACT-RICE-A1'); w.toVerified(cid); return w.pkg(cid); })();
  for (const schema of ['nftm-credit-verification-package/1', 'nftm-settlement-evidence-bundle/1', undefined]) {
    const r = verify(tamper(p, c => { if (schema) c.schema = schema; else delete c.schema; }));
    assert.equal(r.verdict, 'FAIL');
    assert.deepEqual(r.checks.map(c => c.check), ['PACKAGE_SCHEMA']);
    assert.equal(r.checks[0].detail.code, 'UNSUPPORTED_PACKAGE_VERSION');
  }
  // Rice v1 was quantified; the registry knows v2, which supersedes it. The package is checked against v1.
  const r = verify(p);
  assert.equal(r.verdict, 'PASS_WITH_WARNINGS');
  assert.deepEqual(check(r, 'METHODOLOGY_VERSION').detail.newer, ['2']);
  assert.equal(statusOf(r, 'RECOMPUTATION'), 'PASS');
  assert.equal(statusOf(r, 'REGISTRY'), 'WARN');
  assert.equal(statusOf(r, 'RECONCILIATION'), 'SKIPPED');
});

test('record problems fail the package: evidence changed after verification, an open registry mismatch', async () => {
  const w = await tradedForest();
  const doc = DOCS.filter(d => d.activity_id === 'ACT-FOREST-F1')[0];
  w.ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: w.cid, document: {...doc, content: {...doc.content, revised: '1'}}, reason: REASON});
  assert.equal(w.market.s.credits.get(w.cid).state, 'DISPUTED');
  let r = verify(w.pkg(w.cid));
  assert.equal(r.verdict, 'FAIL');
  assert.equal(check(r, 'ATTESTATION').detail.code, 'VERIFIED_RESULT_IS_NOT_CURRENT');
  assert.equal(statusOf(r, 'CREDIT_STATE'), 'FAIL');
  // The package itself is intact: the recomputation of the current documents matches the current result.
  for (const c of ['MANIFEST', 'SIGNATURE', 'EVIDENCE_ROOT', 'RECOMPUTATION', 'RESULT_HASH', 'HISTORY_CHAIN', 'LINEAGE_VALUES']) assert.equal(statusOf(r, c), 'PASS', c);
  // A registry event that matches no request: a disputing finding stays open.
  const w2 = await tradedForest();
  w2.ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body: {event_id: 'MCR-EVT-FOREIGN-1', registry_id: MOCK, type: 'TRANSFER_CONFIRMED', request_id: 'CRR-000009', credit_id: w2.cid,
    registry_reference: 'MCR-REF-CRR-000001', to_tenant: 'T-TRADE', mock: true}});
  r = verify(w2.pkg(w2.cid));
  assert.equal(r.verdict, 'FAIL');
  assert.ok(['RECONCILIATION', 'CREDIT_STATE'].every(c => failing(r).includes(c)), failing(r).join(','));
});

test('pins from a separate channel: values seen earlier still match after the history grows; a re-made history does not', async () => {
  const w = await world();
  const cid = w.submit('ACT-FOREST-F1');
  w.toVerified(cid);
  const early = w.pkg(cid);
  const pins = {evidence_root: early.sections.evidence.evidence_root, result_hash: early.sections.quantification.result.result_hash,
    pack_hash: early.sections.methodology.pack_hash, history_entry: early.sections.history.head};
  assert.deepEqual(Object.keys(pins).sort(), [...PIN_KEYS].sort());
  w.issue(cid, '60');
  const later = w.pkg(cid);
  assert.ok(later.sections.history.entries.length > early.sections.history.entries.length);
  let r = verify(later, pins);
  assert.equal(statusOf(r, 'PINNED_VALUES'), 'PASS');
  assert.equal(r.verdict, 'PASS');
  // The same activity and documents in another market where the verification was recorded differently, signed with the
  // same trusted key: every internal check passes, the pinned history entry is not in its chain.
  const other = await world({seedTag: 'other'});
  const cid2 = other.submit('ACT-FOREST-F1');
  other.toVerified(cid2, 'A different synthetic decision text for the second market.');
  other.issue(cid2, '60');
  r = verify(other.pkg(cid2), pins);
  assert.deepEqual(failing(r), ['PINNED_VALUES']);
  assert.deepEqual(check(r, 'PINNED_VALUES').detail.differ, ['history_entry']);
  r = verify(later, {...pins, result_hash: 'a'.repeat(64), colour: 'x'});
  assert.deepEqual(check(r, 'PINNED_VALUES').detail.differ, ['result_hash', 'UNKNOWN_PIN:colour']);
});

test('oracle: the Python implementation recomputes the packaged methodology on the packaged inputs to the same quantity', async t => {
  if (spawnSync('python3', ['--version']).status !== 0) { if (process.env.NFTM_REQUIRE_ORACLE === '1') assert.fail('python3 is required'); t.skip('python3 not available'); return; }
  const w = await world();
  const packages = ['ACT-RICE-A1', 'ACT-RICE-A2', 'ACT-BIOCHAR-B1', 'ACT-SOIL-S1', 'ACT-FOREST-F1', 'ACT-RENEW-R1'].map(id => { const cid = w.submit(id); w.toVerified(cid); return w.pkg(cid); });
  const cases = packages.map(p => ({ref: p.sections.activity.methodology, activity: {...p.sections.activity, evidence: p.sections.evidence.leaves}}));
  const out = spawnSync('python3', ['-I', '-B', ORACLE], {input: JSON.stringify({packs: packages.map(p => p.sections.methodology.pack), cases})});
  assert.equal(out.status, 0, String(out.stderr));
  const oracle = JSON.parse(String(out.stdout));
  packages.forEach((p, i) => {
    const result = p.sections.quantification.result, independent = evaluatePack(p.sections.methodology.pack, p.sections.activity, p.sections.evidence.leaves);
    assert.equal(oracle[i].status, 'COMPUTED', cases[i].activity.activity_id);
    assert.equal(oracle[i].quantity, result.quantity.value);
    assert.equal(oracle[i].quantity_exact, result.quantity.exact);
    assert.equal(independent.quantity.value, result.quantity.value);
    for (const k of Object.keys(oracle[i].components)) assert.equal(result.components[k].exact, oracle[i].components[k], k);
    assert.notEqual(verify(p).verdict, 'FAIL');
  });
});

test('command line: exit 0 for PASS and warnings, 1 for FAIL or warnings with --strict, 2 for usage errors; --out writes the report', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-credit-verifier-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const w = await tradedForest();
  const good = w.pkg(w.cid);
  const rice = (() => { const cid = w.submit('ACT-RICE-A1'); w.toVerified(cid); return w.pkg(cid); })();
  const file = (name, value) => { const f = join(dir, name); writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value)); return f; };
  const keys = file('keys.json', TRUSTED), pass = file('pass.json', good), warn = file('warn.json', rice);
  const bad = file('bad.json', tamper(good, c => { c.sections.trades.items[0].quantity = '61'; }));
  const run = (...args) => spawnSync(process.execPath, [VERIFIER, ...args], {encoding: 'utf8'});
  let o = run(pass, '--trusted-keys', keys, '--out', join(dir, 'report.json'));
  assert.equal(o.status, 0, o.stderr);
  assert.equal(JSON.parse(o.stdout).verdict, 'PASS');
  assert.equal(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).verdict, 'PASS');
  assert.equal(run(warn, '--trusted-keys', keys).status, 0);
  assert.equal(run(warn, '--trusted-keys', keys, '--strict').status, 1);
  o = run(bad, '--trusted-keys', keys);
  assert.equal(o.status, 1);
  assert.equal(JSON.parse(o.stdout).verdict, 'FAIL');
  const pins = file('pins.json', {result_hash: good.sections.quantification.result.result_hash});
  assert.equal(run(pass, '--trusted-keys', keys, '--pins', pins).status, 0);
  assert.equal(run(pass, '--trusted-keys', keys, '--pins', file('pins-wrong.json', {result_hash: 'a'.repeat(64)})).status, 1);
  for (const args of [[], [pass], [pass, '--trusted-keys'], [pass, '--trusted-keys', keys, '--colour'], [pass, pass, '--trusted-keys', keys],
    [join(dir, 'missing.json'), '--trusted-keys', keys], [file('broken.json', '{'), '--trusted-keys', keys], [pass, '--trusted-keys', file('list.json', [])],
    [pass, '--trusted-keys', keys, '--pins', file('pins-unknown.json', {colour: 'x'})]]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(' ') + ': ' + r.stderr);
    assert.match(r.stderr, /usage:/);
  }
});

test('the verifier is self-contained: Node built-ins only, and it runs from a copy outside the repository', async t => {
  const source = readFileSync(VERIFIER, 'utf8');
  const imports = [...source.matchAll(/^\s*import\s[^;]*?from\s+'([^']+)'/gm)].map(m => m[1]);
  assert.ok(imports.length >= 1);
  assert.deepEqual(imports.filter(x => !x.startsWith('node:')), []);
  assert.ok(!/\bimport\s*\(/.test(source), 'no dynamic imports');
  const dir = mkdtempSync(join(tmpdir(), 'nftm-verifier-copy-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const copy = join(dir, 'verify.mjs');
  copyFileSync(VERIFIER, copy);
  const w = await tradedForest();
  writeFileSync(join(dir, 'p.json'), JSON.stringify(w.pkg(w.cid)));
  writeFileSync(join(dir, 'k.json'), JSON.stringify(TRUSTED));
  const o = spawnSync(process.execPath, [copy, join(dir, 'p.json'), '--trusted-keys', join(dir, 'k.json')], {encoding: 'utf8', cwd: dir});
  assert.equal(o.status, 0, o.stderr);
  assert.equal(JSON.parse(o.stdout).verdict, 'PASS');
  assert.ok(existsSync(copy));
});

test('over HTTP: the package for parties and staff, 404 for others, the public key route, and the package verifies with that key', async t => {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const [seller, buyer, risk, auditor] = await Promise.all(['u-seller-farm', 'u-buyer-food', 'u-risk', 'u-auditor'].map(env.login));
  const post = (path, body, token) => env.req('POST', '/api/v1' + path, body, {token});
  const get = (path, token) => env.req('GET', '/api/v1' + path, undefined, {token});
  const ok = r => { assert.equal(r.status, 200, r.text); return r.json.result ?? r.json; };
  const a = ACTIVITIES.find(x => x.activity_id === 'ACT-SOIL-S1');
  const id = ok(await post('/credits', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}, documents: DOCS.filter(d => d.activity_id === a.activity_id)}, seller)).subject;
  const q = ok(await post('/credits/' + id + '/transitions', {transition: 'QUANTIFY'}, seller)).credit.quantification;
  ok(await post('/credits/' + id + '/transitions', {transition: 'REQUEST_VERIFICATION'}, seller));
  ok(await post('/credits/' + id + '/decisions', {transition: 'VERIFY', reason: REASON, evidence: {statement_sha256: 'c'.repeat(64), attested_result_hash: q.result_hash}}, risk));
  const keys = ok(await get('/credit-package-keys'));
  assert.equal(Object.keys(keys.keys).length, 1);
  assert.equal(keys.generated, 'IN_MEMORY_AT_START');
  for (const token of [seller, risk, auditor]) {
    const body = ok(await get('/credits/' + id + '/verification-package', token));
    assert.match(body.verify_with, /verify-credit-package\.mjs/);
    const r = verifyCreditPackage(body.package, {trustedKeys: keys.keys});
    assert.equal(r.verdict, 'PASS_WITH_WARNINGS', JSON.stringify(failing(r)));
    assert.deepEqual(r.checks.filter(c => c.status === 'WARN').map(c => c.check), ['REGISTRY', 'CREDIT_STATE']);
    // The key served by the route is not in a package's trusted list unless the buyer put it there.
    assert.deepEqual(failing(verifyCreditPackage(body.package, {trustedKeys: TRUSTED})), ['SIGNATURE']);
  }
  assert.equal((await get('/credits/' + id + '/verification-package', buyer)).status, 404);
  assert.equal((await get('/credits/' + id + '/verification-package')).status, 401);
  assert.equal((await get('/credits/CRL-999999/verification-package', risk)).status, 404);
});
