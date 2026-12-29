// Buyer decision support (PROJECT VERITAS, Gate F). Turns a Buyer Verification v3 report into the material a person
// needs: what each of the seven dimensions found, what material is still missing, which questions a person has to
// answer, and which actions are open to that person. It never decides. The decision field stays empty: purchase,
// legal eligibility and certification are decided by a person, and no single PASS decides market eligibility.
import {createHash} from 'node:crypto';
import {canonical} from '../shared/canonical.mjs';
import {DIMENSIONS} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';

export const DECISION_SUPPORT_SCHEMA = 'nftm-buyer-decision-support/1';
export const SCENARIO_SET_SCHEMA = 'nftm-buyer-decision-scenarios/1';
export const BOUNDARY = 'Research decision support on synthetic data. It lists findings, missing material, questions and the actions open to a person; '
  + 'it does not decide a purchase, legal eligibility or certification, and it names no recommended action. A market record or a token is not a legal '
  + 'right or a registry holding. Times are claimed by the signer: no trusted external timestamp was checked.';

/** Material the buyer can still obtain, by the code that shows it is missing. Each names where it comes from. */
const MATERIAL = [
  [c => c === 'REGISTRY_STATEMENT_NOT_SUPPLIED', 'REGISTRY_STATEMENT', 'REGISTRY'],
  [c => c.startsWith('STATEMENT_NOT_INDEPENDENT:'), 'REGISTRY_STATEMENT_FROM_AN_INDEPENDENT_CHANNEL', 'REGISTRY'],
  [c => c === 'STATEMENT_OLDER_THAN_POLICY', 'NEWER_REGISTRY_STATEMENT', 'REGISTRY'],
  [c => c === 'VERIFICATION_STATEMENT_NOT_SUPPLIED', 'VERIFICATION_STATEMENT', 'VERIFIER'],
  [c => ['EVIDENCE_INCLUDED_COPIES_ONLY', 'EVIDENCE_PARTIAL', 'EVIDENCE_ORIGINALS_MATCH_SAME_CHANNEL'].includes(c), 'ORIGINAL_DOCUMENTS', 'REGISTRANT'],
  [c => ['NO_TRUST_PATH', 'CERTIFICATE_NOT_ACCEPTED'].includes(c) || c.startsWith('KEY_CHANNEL_NOT_INDEPENDENT:'), 'INDEPENDENT_TRUST_ANCHOR', 'OPERATOR_OUT_OF_BAND'],
  [c => ['NO_KEY_HISTORY', 'KEY_NOT_IN_HISTORY'].includes(c), 'KEY_HISTORY', 'MARKET_TRUST_BUNDLE'],
  [c => c === 'PACKAGE_OLDER_THAN_POLICY', 'NEWER_PACKAGE', 'MARKET'],
];

/** Questions a person has to answer, by code. A code without an entry still produces a question about its dimension. */
export const QUESTIONS = Object.freeze({
  'STATE:DISPUTED': 'DISPUTE_OPEN',
  'STATE:RETIRED': 'RECORD_RETIRED',
  'STATE:INVALIDATED': 'RECORD_INVALIDATED',
  'NOT_LISTED:ISSUED': 'RECORD_NOT_LISTED',
  VERIFIED_RESULT_IS_NOT_CURRENT: 'REVERIFICATION_PENDING',
  NEWER_METHODOLOGY_VERSION_KNOWN: 'METHODOLOGY_VERSION',
  REGISTRY_QUANTITY_DIFFERS: 'REGISTRY_QUANTITY',
  REGISTRY_HOLDER_DIFFERS: 'REGISTRY_HOLDER',
  REGISTRY_SHOWS_RETIRED: 'REGISTRY_RETIRED',
  SUSPECTED_DOUBLE_TRANSFER: 'DOUBLE_TRANSFER',
  SUSPECTED_DOUBLE_ISSUANCE: 'DOUBLE_ISSUANCE',
  SUSPECTED_DOUBLE_COUNTING: 'DOUBLE_COUNTING',
  KEY_REVOKED: 'KEY_REVOKED',
  SIGNED_AFTER_KEY_RETIRED: 'KEY_RETIRED',
  SIGNED_WITH_RETIRED_KEY_ON_CLAIMED_TIME: 'KEY_RETIRED_CLAIMED_TIME',
  DECLARED_ABOVE_RESEARCH_ESTIMATE: 'DECLARED_ABOVE_ESTIMATE',
  ORIGINAL_DIFFERS: 'ORIGINAL_DIFFERS',
  VERIFICATION_STATEMENT_DIFFERS: 'STATEMENT_DIFFERS',
});

/**
 * Actions a person may take. The list says which are open, never which to take. PROCEED_TO_BUYER_APPROVAL hands the case
 * to the buyer's own approval process; it is open only when market eligibility is PASS and nothing goes to review.
 */
export const ACTIONS = Object.freeze(['PROCEED_TO_BUYER_APPROVAL', 'REQUEST_MISSING_MATERIAL', 'ASK_THE_REGISTRY', 'ASK_THE_SELLER_OR_MARKET', 'WAIT_FOR_REVERIFICATION',
  'RECORD_NOT_PURCHASABLE', 'RECORD_DECLINE']);

const sha = v => createHash('sha256').update(canonical(v)).digest('hex');
const unique = list => [...new Set(list)];

/** The decision support for one package. report: a v3 report. assurance: the market's assurance view of the record (optional). */
export function decisionSupport(report, {label = null, assurance = null, market = null} = {}) {
  const dims = Object.fromEntries(DIMENSIONS.map(d => [d, {status: report.dimensions[d].status, codes: report.dimensions[d].codes}]));
  const allCodes = unique(DIMENSIONS.flatMap(d => report.dimensions[d].codes).concat(report.market_eligibility.blocking.filter(b => b.startsWith('NOT_LISTED:'))).concat(report.human_review_reasons));
  const missing = [];
  for (const code of allCodes) for (const [match, material, source] of MATERIAL) if (match(code) && !missing.some(m => m.material === material)) missing.push({material, from: source, shown_by: code});
  // A question for each code that has one; a code that shows missing material asks for it; any other dimension that did
  // not pass still gets one question, so nothing that did not pass goes without a question.
  const questionOf = c => typeof c === 'string' && Object.hasOwn(QUESTIONS, c) ? QUESTIONS[c] : missing.some(m => m.shown_by === c) ? 'MATERIAL_MISSING' : null;
  const questions = [];
  for (const d of DIMENSIONS) {
    const x = report.dimensions[d];
    if (x.status === 'PASS') continue;
    const asked = x.codes.filter(questionOf);
    if (asked.length) for (const c of asked) questions.push({question: questionOf(c), dimension: d, status: x.status, code: c});
    else questions.push({question: 'DIMENSION_NOT_PASS', dimension: d, status: x.status, code: x.codes[0] ?? null});
  }
  for (const r of report.human_review_reasons) if (questionOf(r) && !questions.some(q => q.code === r)) questions.push({question: questionOf(r), dimension: null, status: 'REVIEW', code: r});
  const e = report.market_eligibility, notListed = e.blocking.find(b => b.startsWith('NOT_LISTED:'));
  if (notListed && questionOf(notListed)) questions.push({question: questionOf(notListed), dimension: null, status: e.status, code: notListed});

  const status = s => DIMENSIONS.filter(d => dims[d].status === s);
  const open = new Set(['RECORD_DECLINE']);
  if (e.never_purchasable) open.add('RECORD_NOT_PURCHASABLE');
  else {
    if (e.status === 'PASS' && !report.human_review_required) open.add('PROCEED_TO_BUYER_APPROVAL');
    if (missing.length) open.add('REQUEST_MISSING_MATERIAL');
    if (dims.registry.status !== 'PASS' && dims.registry.status !== 'NOT_APPLICABLE') open.add('ASK_THE_REGISTRY');
    if (['rights', 'attestation', 'provenance', 'integrity', 'reproducibility'].some(d => dims[d].status === 'FAIL')) open.add('ASK_THE_SELLER_OR_MARKET');
    if (['attestation', 'freshness'].some(d => dims[d].status === 'STALE' || dims[d].codes.includes('VERIFIED_RESULT_IS_NOT_CURRENT'))) open.add('WAIT_FOR_REVERIFICATION');
  }
  const pv = report.dimensions.provenance.detail || {}, reg = report.added_checks.find(c => c.check === 'REGISTRY_STATEMENT');
  return {
    schema: DECISION_SUPPORT_SCHEMA, label, credit_id: report.credit_id, package_id: report.package_id, report_sha256: sha(report),
    dimensions: dims, pass: status('PASS'), not_pass: DIMENSIONS.filter(d => dims[d].status !== 'PASS'),
    market_eligibility: {status: e.status, never_purchasable: e.never_purchasable, blocking: e.blocking,
      rule: 'PASS only when all seven dimensions pass and the record is listed; RETIRED or INVALIDATED is never purchasable. One PASS decides nothing.'},
    human_review_required: report.human_review_required, human_review_reasons: report.human_review_reasons,
    signals: {trust_path: pv.trust_path ?? null, key_status: pv.key_status?.code ?? null, evidence_content: pv.evidence_content?.status ?? null,
      registry_statement: reg ? {status: reg.status, problems: reg.detail.problems, channel: reg.detail.channel} : null},
    market: market ?? null,
    claim_checks: assurance ? assurance.claim_checks.map(c => ({check: c.check, status: c.status, findings: c.findings.length, scope: 'MARKET_RECORDS_ONLY'})) : null,
    missing_material: missing, questions_for_a_person: questions,
    actions_open_to_a_person: ACTIONS.filter(a => open.has(a)),
    decision: {status: 'UNDECIDED', final_decision: null, decided_by: null, made_by_tool: false, who_decides: 'A_PERSON_ON_THE_BUYER_SIDE',
      note: 'This record lists material for a decision. A person decides; the tool records no choice and ranks no action.'},
    legal_rights: report.legal_rights, time: report.time,
  };
}

/** The whole scenario set as one object, with the boundary and the labels that keep synthetic results apart. */
export function scenarioSet(scenarios) {
  return {schema: SCENARIO_SET_SCHEMA, data_origin: 'synthetic', real_market_validation: false, jurisdiction: 'synthetic', policy_status: 'experimental',
    time_basis: 'SIMULATED_CLOCK', verifier: 'nftm-credit-verifier/3', boundary: BOUNDARY, scenario_count: scenarios.length, scenarios};
}
