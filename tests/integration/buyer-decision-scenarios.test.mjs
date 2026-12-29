// PROJECT VERITAS Gate F: buyer decision support for eight synthetic scenarios. Each scenario is built through
// MarketService.execute in a market of its own; the buyer verifies the signed package with Buyer Verification v3. The
// tests check what each scenario must show, that nothing decides for a person, that the output is the same on every
// run and equal to the committed report, and that the Python checker agrees with v3 on every scenario package.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildScenarios, SCENARIOS} from '../../packages/buyer-decision/scenarios.mjs';
import {decisionSupport, ACTIONS, QUESTIONS} from '../../packages/buyer-decision/decision-support.mjs';
import {renderMarkdown} from '../../packages/buyer-decision/render-markdown.mjs';
import {BUYER_DECISION_JA} from '../../apps/market-web/messages-ja.js';
import {DIMENSIONS} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';
import {canonical} from '../../tools/credit-verifier/verify-credit-package.mjs';
import {oracleCase, summary, runOracle} from '../buyer-v3-oracle-bridge.mjs';

const REPORT_DIR = new URL('../../reports/buyer-decision/', import.meta.url);
let built = null;
const captured = [];
const scenarios = async () => (built ??= await buildScenarios({onItem: c => captured.push(c)}));
const find = (set, id) => set.scenarios.find(s => s.scenario_id === id);
const dims = i => Object.fromEntries(DIMENSIONS.map(d => [d, i.dimensions[d].status]));
const ALL_PASS = Object.fromEntries(DIMENSIONS.map(d => [d, 'PASS']));
const by = (s, label) => s.items.find(i => i.label === label);

test('each scenario shows its cause: dimensions, eligibility and what the market answered', async () => {
  const set = await scenarios();
  assert.deepEqual(set.scenarios.map(s => s.scenario_id), SCENARIOS.map(s => s.scenario_id));
  assert.equal(set.scenario_count, 8);
  assert.deepEqual([set.data_origin, set.real_market_validation, set.jurisdiction, set.policy_status], ['synthetic', false, 'synthetic', 'experimental']);
  // S1: everything gathered outside the market API passes; the same package without that material is unknown, not failed.
  let s = find(set, 'S1_NORMAL');
  assert.deepEqual(dims(by(s, 'LISTED_FOREST_CREDIT')), ALL_PASS);
  assert.equal(by(s, 'LISTED_FOREST_CREDIT').market_eligibility.status, 'PASS');
  const bare = by(s, 'SAME_PACKAGE_BEFORE_THE_BUYER_GATHERED_MATERIAL');
  assert.deepEqual(dims(bare), {...ALL_PASS, provenance: 'UNKNOWN', attestation: 'UNKNOWN', registry: 'UNKNOWN'});
  assert.equal(bare.market_eligibility.status, 'UNKNOWN');
  assert.deepEqual(bare.missing_material.map(m => [m.material, m.from]), [['ORIGINAL_DOCUMENTS', 'REGISTRANT'], ['VERIFICATION_STATEMENT', 'VERIFIER'], ['REGISTRY_STATEMENT', 'REGISTRY']]);
  assert.ok(bare.actions_open_to_a_person.includes('REQUEST_MISSING_MATERIAL'));
  // S2: only the corrected credit and its asset are held; the other credit and asset trade on.
  s = find(set, 'S2_PARTIAL_HOLD_AFTER_EVIDENCE_CORRECTION');
  const [kept, held] = [by(s, 'UNAFFECTED_FOREST_CREDIT'), by(s, 'CORRECTED_RENEWABLE_CREDIT')];
  assert.deepEqual([kept.market.state, kept.market.asset_market_status, kept.market_eligibility.status], ['LISTED', 'LISTABLE', 'PASS']);
  assert.deepEqual([held.market.state, held.market.asset_market_status, held.market.dispute_code], ['DISPUTED', 'SUSPENDED', 'EVIDENCE_CHANGED_AFTER_VERIFICATION']);
  assert.deepEqual(held.dimensions.attestation, {status: 'FAIL', codes: ['VERIFIED_RESULT_IS_NOT_CURRENT']});
  assert.deepEqual(held.dimensions.rights, {status: 'FAIL', codes: ['STATE:DISPUTED']});
  assert.equal(held.dimensions.integrity.status, 'PASS', 'the corrected document is the one the package signs over');
  // Two credits of one registry are not serials issued twice (Gate F fix of the market's claim-ledger input).
  for (const i of [kept, held]) assert.deepEqual(i.claim_checks.map(c => [c.check, c.status]), [['DOUBLE_ISSUANCE', 'PASS'], ['DOUBLE_COUNTING', 'PASS'], ['DOUBLE_TRANSFER', 'PASS']], i.label);
  // S3: a newer methodology version makes the package stale, not failed.
  s = find(set, 'S3_METHODOLOGY_REVISION');
  assert.deepEqual(dims(s.items[0]), {...ALL_PASS, freshness: 'STALE'});
  assert.deepEqual(s.items[0].dimensions.freshness.codes, ['NEWER_METHODOLOGY_VERSION_KNOWN']);
  assert.deepEqual([s.items[0].market_eligibility.status, s.items[0].market.state], ['STALE', 'ISSUED']);
  assert.deepEqual(s.items[0].human_review_reasons, ['freshness:STALE'], 'no review flag: the declared quantity is at or below the research estimate');
  // S4: the registry changed on its side; the reconciliation found it and the record is held.
  s = find(set, 'S4_REGISTRY_MISMATCH');
  assert.ok(s.items[0].dimensions.registry.codes.includes('REGISTRY_QUANTITY_DIFFERS'));
  assert.deepEqual([s.items[0].market.state, s.items[0].market.dispute_code, s.items[0].market.open_findings], ['DISPUTED', 'REGISTRY_MISMATCH', ['QUANTITY_MISMATCH']]);
  // S5: the suspected double transfer is a rights code; the market's own claim check sees no double transfer in its records.
  s = find(set, 'S5_SUSPECTED_DOUBLE_TRANSFER');
  assert.deepEqual(s.items[0].dimensions.rights, {status: 'FAIL', codes: ['STATE:DISPUTED', 'SUSPECTED_DOUBLE_TRANSFER']});
  assert.ok(s.items[0].dimensions.registry.codes.includes('REGISTRY_HOLDER_DIFFERS'));
  assert.deepEqual(s.items[0].claim_checks.find(c => c.check === 'DOUBLE_TRANSFER'), {check: 'DOUBLE_TRANSFER', status: 'PASS', findings: 0, scope: 'MARKET_RECORDS_ONLY'});
  assert.ok(s.items[0].questions_for_a_person.some(q => q.question === 'DOUBLE_TRANSFER'));
  // S6: revocation is final for packages signed before it; a new certified key gives a package that passes.
  s = find(set, 'S6_KEY_REVOCATION');
  assert.deepEqual(by(s, 'PACKAGE_SIGNED_BEFORE_REVOCATION').dimensions.provenance, {status: 'FAIL', codes: ['KEY_REVOKED']});
  assert.deepEqual(dims(by(s, 'PACKAGE_SIGNED_WITH_NEW_KEY')), ALL_PASS);
  assert.equal(by(s, 'PACKAGE_SIGNED_BEFORE_REVOCATION').credit_id, by(s, 'PACKAGE_SIGNED_WITH_NEW_KEY').credit_id);
  // S7: the market refuses the approval proposed on an older revision; the record stays held.
  s = find(set, 'S7_STALE_APPROVAL_RESUME');
  assert.deepEqual(s.timeline.map(t => [t.step, t.outcome]), [['CORRECT_EVIDENCE_AFTER_VERIFICATION', 'APPLIED'], ['REFRESH_VERIFICATION', 'APPLIED'], ['PROPOSE_RESTORE', 'APPLIED'],
    ['CORRECT_EVIDENCE_AGAIN', 'APPLIED'], ['APPROVE_RESTORE', 'REFUSED']]);
  assert.equal(s.timeline.at(-1).code, 'CREDIT_APPROVAL_STALE');
  assert.deepEqual([s.items[0].market.state, s.items[0].market_eligibility.status], ['DISPUTED', 'FAIL']);
  // S8: a retired record cannot be listed again and is never purchasable.
  s = find(set, 'S8_RETIRED_RELISTING');
  assert.deepEqual(s.timeline.at(-1), {step: 'LIST_AFTER_RETIREMENT', outcome: 'REFUSED', code: 'CREDIT_TRANSITION_NOT_ALLOWED_FROM:RETIRED'});
  assert.deepEqual([s.items[0].market_eligibility.status, s.items[0].market_eligibility.never_purchasable], ['FAIL', true]);
  assert.deepEqual(s.items[0].actions_open_to_a_person, ['RECORD_NOT_PURCHASABLE', 'RECORD_DECLINE']);
});

test('nothing decides for a person: no decision, no single PASS, a question for every dimension that did not pass', async () => {
  const set = await scenarios();
  for (const s of set.scenarios) for (const i of s.items) {
    const where = s.scenario_id + '/' + i.label;
    assert.deepEqual([i.decision.status, i.decision.final_decision, i.decision.decided_by, i.decision.made_by_tool], ['UNDECIDED', null, null, false], where);
    assert.equal(i.legal_rights.status, 'NOT_ESTABLISHED', where);
    assert.deepEqual([i.time.status, i.time.external_timestamp], ['UNVERIFIED', 'NONE'], where);
    assert.ok(i.actions_open_to_a_person.every(a => ACTIONS.includes(a)) && i.actions_open_to_a_person.includes('RECORD_DECLINE'), where);
    // Eligibility PASS needs all seven dimensions; the hand-over to the buyer's approval is open only then.
    assert.equal(i.market_eligibility.status === 'PASS', i.pass.length === 7 && i.market.state === 'LISTED', where);
    assert.equal(i.actions_open_to_a_person.includes('PROCEED_TO_BUYER_APPROVAL'), i.market_eligibility.status === 'PASS' && !i.human_review_required, where);
    for (const d of i.not_pass) assert.ok(i.questions_for_a_person.some(q => q.dimension === d), where + ': no question for ' + d);
    if (i.market_eligibility.never_purchasable) assert.ok(!i.actions_open_to_a_person.includes('PROCEED_TO_BUYER_APPROVAL') && i.actions_open_to_a_person.includes('RECORD_NOT_PURCHASABLE'), where);
  }
  // Six of the seven dimensions passing is still not eligible (S3), and one passing dimension never is.
  const s3 = find(set, 'S3_METHODOLOGY_REVISION').items[0];
  assert.equal(s3.pass.length, 6);
  assert.notEqual(s3.market_eligibility.status, 'PASS');
  // The question table is read as own keys only: a code named like an Object property is not a question.
  const r = structuredClone(captured[0].report);
  r.dimensions.rights = {status: 'FAIL', codes: ['toString', '__proto__']};
  const d = decisionSupport(r);
  assert.deepEqual(d.questions_for_a_person.filter(q => q.dimension === 'rights').map(q => q.question), ['DIMENSION_NOT_PASS']);
  assert.ok(!Object.hasOwn(QUESTIONS, 'toString'));
});

test('reproducible: two builds are equal and equal to the committed JSON and Japanese report', async () => {
  const a = await scenarios(), b = await buildScenarios();
  assert.deepEqual(b, a);
  assert.equal(readFileSync(new URL('buyer-decision-scenarios.json', REPORT_DIR), 'utf8'), JSON.stringify(a, null, 2) + '\n');
  const md = renderMarkdown(a, BUYER_DECISION_JA);
  assert.equal(readFileSync(new URL('buyer-decision-scenarios.ja.md', REPORT_DIR), 'utf8'), md);
  // Every scenario, label, step, question, material and action that appears has a Japanese label.
  const M = BUYER_DECISION_JA, missing = [];
  const need = (map, k, kind) => { if (!Object.hasOwn(map, k)) missing.push(kind + ':' + k); };
  for (const s of a.scenarios) {
    need(M.scenario, s.scenario_id, 'scenario'); need(M.scenarioNote, s.scenario_id, 'note');
    for (const t of s.timeline) { need(M.step, t.step, 'step'); if (t.code) need(M.code, t.code, 'code'); }
    for (const i of s.items) {
      need(M.label, i.label, 'label');
      for (const q of i.questions_for_a_person) need(M.question, q.question, 'question');
      for (const m of i.missing_material) { need(M.material, m.material, 'material'); need(M.from, m.from, 'from'); }
      for (const x of i.actions_open_to_a_person) need(M.action, x, 'action');
      for (const dname of DIMENSIONS) for (const c of i.dimensions[dname].codes) need(M.code, c, 'code');
    }
  }
  assert.deepEqual(missing, []);
  for (const x of ACTIONS) assert.ok(Object.hasOwn(M.action, x), x);
  for (const q of new Set(Object.values(QUESTIONS).concat(['MATERIAL_MISSING', 'DIMENSION_NOT_PASS']))) assert.ok(Object.hasOwn(M.question, q), q);
  // No key material, personal data or real-market claims in what is written out.
  const text = JSON.stringify(a) + md;
  for (const bad of [/PRIVATE KEY/, /"(d|private_key|seed)"\s*:/, /BEGIN [A-Z ]*KEY/]) assert.doesNotMatch(text, bad);
});

test('the Python checker agrees with v3 on every scenario package', async t => {
  await scenarios();
  assert.equal(captured.length, 11);
  const cases = captured.map(c => oracleCase(c.pkg, c.ctx, c.report));
  const out = runOracle(cases);
  if (!out.available) {
    if (process.env.NFTM_REQUIRE_ORACLE === '1') assert.fail('python3 oracle unavailable: ' + out.error);
    t.skip('python3 not available');
    return;
  }
  const differ = captured.map((c, k) => ({label: c.label, js: summary(c.report), py: out.results[k]})).filter(x => canonical(x.js) !== canonical(x.py));
  assert.deepEqual(differ, []);
});
