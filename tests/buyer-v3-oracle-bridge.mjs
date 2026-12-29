// Runs the independent Python checker (tests/oracle/buyer_v3_oracle.py) on cases verified by the v3 verifier and returns
// both results side by side. The Python side takes the version 2 statuses listed in GIVEN; it derives everything else.
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DIMENSIONS} from '../tools/credit-verifier/verify-credit-package-v3.mjs';

export const ORACLE = fileURLToPath(new URL('./oracle/buyer_v3_oracle.py', import.meta.url));
export const GIVEN = Object.freeze(['SECTION_STRUCTURE', 'EVIDENCE_DOCUMENTS', 'EVIDENCE_PROOFS', 'METHODOLOGY_PACK', 'RESULT_HASH', 'UNCERTAINTY',
  'LINEAGE_STRUCTURE', 'LINEAGE_VALUES', 'RECORD_CONSISTENCY', 'RECOMPUTATION']);

export function oracleCase(pkg, ctx, report) {
  const statusOf = name => report.v2.checks.find(c => c.check === name)?.status ?? null;
  const {verificationStatement, ...rest} = ctx;
  return {package: pkg, context: {...rest, ...(verificationStatement ? {verificationStatementHex: Buffer.from(verificationStatement).toString('hex')} : {})},
    given: {stopped: !report.v2.checks.some(c => c.check === 'RECOMPUTATION'), ...Object.fromEntries(GIVEN.map(n => [n, statusOf(n)]))}};
}

/** The JavaScript summary in the shape the Python checker returns. */
export function summary(report) {
  return {dimensions: Object.fromEntries(DIMENSIONS.map(d => [d, report.dimensions[d].status])), eligibility: report.market_eligibility.status,
    never_purchasable: report.market_eligibility.never_purchasable, human_review_required: report.human_review_required,
    added: Object.fromEntries(report.added_checks.map(c => [c.check, c.status]))};
}

export function runOracle(cases) {
  const r = spawnSync('python3', ['-B', ORACLE], {input: JSON.stringify({cases}), encoding: 'utf8', maxBuffer: 1 << 28});
  if (r.error || r.status !== 0) return {available: false, error: r.error ? r.error.message : r.stderr};
  return {available: true, results: JSON.parse(r.stdout)};
}
