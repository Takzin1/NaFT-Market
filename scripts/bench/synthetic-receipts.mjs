/**
 * Hand-generated synthetic receipts in the published `naft-edition-bridge-receipt/1`
 * schema, for benchmarks only (same status as examples/naft-bridge-receipt.synthetic.json:
 * schema-compatible fixtures, not NaFT output and not scientific data).
 */
import {hashObject, sha256Hex} from '../../packages/shared/canonical.mjs';

export function syntheticReceipts(totalClaims, perReceipt = 500) {
  const out = [];
  for (let start = 0, r = 0; start < totalClaims; start += perReceipt, r++) {
    const count = Math.min(perReceipt, totalClaims - start), claims = [];
    for (let i = 0; i < count; i++) {
      const id = 'BENCH-R' + r + '-C' + (start + i);
      claims.push({claim_id: id, habitat: 'seagrass', fingerprint: sha256Hex('fp:' + id), readiness: 'RESEARCH_ESTIMATE', research_estimate_tco2e: 1, evidence_ids: ['EV-' + id], observation_rows: 0});
    }
    const body = {schema: 'naft-edition-bridge-receipt/1', edition: 'BLUE_CARBON', source_repository: 'Takzin1/NaFT_BlueCarbon_MRV_Edition', source_schema: '0.3.0',
      source_package_hash: sha256Hex('bench-package-' + r), project_id: 'SYNTHETIC-BENCH-' + r, methodology: {id: 'NAFT-RESEARCH', version: '0.1.0', status: 'RESEARCH_REFERENCE_ONLY'},
      claim_count: count, claims, total_research_estimate_tco2e: count, replay: {source_fingerprints: 'MATCH', research_arithmetic: 'MATCH', monitoring_arithmetic: 'MATCH', package_hash: 'MATCH'},
      scientific_validation: false, evidence_origin_verified: false, formal_certification: false, certified_tco2e: null, issued_credits: null, web3_anchor_status: 'NOT_SUBMITTED',
      warning: 'SYNTHETIC BENCHMARK FIXTURE ONLY. Not emitted by NaFT Core and not scientific verification.'};
    out.push(Object.assign({}, body, {receipt_hash: hashObject(body)}));
  }
  return out;
}
