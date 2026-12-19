/**
 * Identifier families. Each identifier answers a different question and they are never
 * interchangeable: a research claim is not an asset, a registry serial is not a listing,
 * an evidence package hash is not a registry ID.
 */
import {fail} from './errors.mjs';

export const ID_KINDS = Object.freeze({
  research_claim_id: {pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/, issued_by: 'NaFT Core research run (external)', meaning: 'A research Claim evaluated by dMRV; never a tradable unit'},
  evidence_package_hash: {pattern: /^[0-9a-f]{64}$/, issued_by: 'NaFT Core (SHA-256 of canonical package document)', meaning: 'Content hash of one evidence package version'},
  methodology_key: {pattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, issued_by: 'Methodology registry', meaning: 'Exact methodology_id@version'},
  project_id: {pattern: /^PRJ-[A-Z0-9-]{1,40}$/, issued_by: 'NFTM synthetic registry', meaning: 'Synthetic project grouping'},
  permanent_field_ref: {pattern: /^FLDREF-[0-9a-f]{16}$/, issued_by: 'NFTM (keyed digest of a permanent field ID)', meaning: 'Opaque reference; the raw field ID and geometry are never stored'},
  registry_id: {pattern: /^NFTM-SYNTHETIC-REGISTRY$/, issued_by: 'NFTM', meaning: 'Only the synthetic registry is accepted'},
  registry_serial: {pattern: /^SYN-[A-Z0-9-]{1,70}$/, issued_by: 'NFTM synthetic registry', meaning: 'Synthetic serial; not a real registry serial'},
  asset_id: {pattern: /^AST-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'Market representation of one synthetic lot'},
  listing_id: {pattern: /^LST-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'A seller offer backed by one sell order'},
  order_id: {pattern: /^ORD-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'One limit order'},
  trade_id: {pattern: /^TRD-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'One fill between two orders'},
  settlement_id: {pattern: /^STL-[0-9]{6,}$/, issued_by: 'NFTM settlement engine', meaning: 'Simulated settlement of one trade'},
  retirement_id: {pattern: /^RET-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'Simulated retirement; not a registry retirement'},
  quote_id: {pattern: /^QTE-[0-9]{6,}$/, issued_by: 'NFTM pricing engine', meaning: 'Expiring estimate, not an offer'},
  reverification_id: {pattern: /^RVR-[0-9]{6,}$/, issued_by: 'NFTM risk engine', meaning: 'Re-verification request for one asset'},
  alert_id: {pattern: /^ALR-[0-9]{6,}$/, issued_by: 'NFTM risk engine', meaning: 'Risk alert or notice'},
  // P82 producer distribution. A producer_ref is a pseudonymous reference: no real name, account or field coordinates.
  producer_ref: {pattern: /^PRD-[0-9]{6,}$/, issued_by: 'NFTM distribution engine', meaning: 'Synthetic producer (pseudonymous reference)'},
  policy_id: {pattern: /^DPL-[0-9]{6,}$/, issued_by: 'NFTM distribution engine', meaning: 'One version of a seller-declared distribution policy'},
  run_id: {pattern: /^DRN-[0-9]{6,}$/, issued_by: 'NFTM distribution engine', meaning: 'Distribution of one settled trade'},
  allocation_id: {pattern: /^ALC-[0-9]{6,}$/, issued_by: 'NFTM distribution engine', meaning: 'Amount allocated to one producer'},
  adjustment_id: {pattern: /^ADJ-[0-9]{6,}$/, issued_by: 'NFTM distribution engine', meaning: 'Correction entry that references original allocations'},
  payout_id: {pattern: /^PAY-[0-9]{6,}$/, issued_by: 'NFTM distribution engine', meaning: 'Simulated payout instruction (no real payment)'},
  clawback_id: {pattern: /^CLB-[0-9]{6,}$/, issued_by: 'NFTM distribution engine', meaning: 'Simulated recovery claim record (never collected)'},
  // P83 evidence-aware control.
  control_decision_id: {pattern: /^CDR-[0-9]{6,}$/, issued_by: 'NFTM evidence control engine', meaning: 'Record of one node-level control decision (reasons, paths, effects, hash)'},
  // Carbon Exchange (Phase II): request-for-quote trading and registry-confirmed retirement.
  rfq_id: {pattern: /^RFQ-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'A buyer request for quotes on one asset (bilateral when one seller is invited)'},
  rfq_response_id: {pattern: /^RFR-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'A firm seller quote answering one RFQ, backed by reserved units'},
  retirement_request_id: {pattern: /^RRQ-[0-9]{6,}$/, issued_by: 'NFTM market', meaning: 'A retirement request waiting for (mock) registry confirmation'},
  // Phase IV programmable settlement.
  dvp_id: {pattern: /^DVP-[0-9]{6,}$/, issued_by: 'NFTM settlement engine', meaning: 'One bilateral delivery-versus-payment settlement (the agreed trade and its settlement)'},
  dvp_instruction_id: {pattern: /^DVI-[0-9]{6,}$/, issued_by: 'NFTM settlement engine', meaning: 'The single execution instruction of one DvP settlement; never re-sent'},
  reconciliation_run_id: {pattern: /^RCN-[0-9]{6,}$/, issued_by: 'NFTM reconciliation engine', meaning: 'One three-layer reconciliation run'},
  reconciliation_exception_id: {pattern: /^RCX-[0-9]{6,}$/, issued_by: 'NFTM reconciliation engine', meaning: 'A difference that needs a two-person human decision'},
  // Phase IV environmental value: rights state of synthetic credits.
  credit_id: {pattern: /^CRL-[0-9]{6,}$/, issued_by: 'NFTM rights engine', meaning: 'Internal rights record of one synthetic credit; not a registry serial, not a market asset'},
  credit_registry_request_id: {pattern: /^CRR-[0-9]{6,}$/, issued_by: 'NFTM rights engine', meaning: 'One issuance, transfer or retirement request to a synthetic credit registry'},
  credit_reconciliation_id: {pattern: /^CRC-[0-9]{6,}$/, issued_by: 'NFTM rights engine', meaning: 'One comparison of a registry statement with the internal credit records'},
  credit_finding_id: {pattern: /^CRF-[0-9]{6,}$/, issued_by: 'NFTM rights engine', meaning: 'A difference between a registry and the internal credit records'}
});
const PREFIX = {asset_id: 'AST', listing_id: 'LST', order_id: 'ORD', trade_id: 'TRD', settlement_id: 'STL', retirement_id: 'RET', quote_id: 'QTE', reverification_id: 'RVR', alert_id: 'ALR',
  producer_ref: 'PRD', policy_id: 'DPL', run_id: 'DRN', allocation_id: 'ALC', adjustment_id: 'ADJ', payout_id: 'PAY', clawback_id: 'CLB', control_decision_id: 'CDR',
  rfq_id: 'RFQ', rfq_response_id: 'RFR', retirement_request_id: 'RRQ', dvp_id: 'DVP', dvp_instruction_id: 'DVI', reconciliation_run_id: 'RCN', reconciliation_exception_id: 'RCX',
  credit_id: 'CRL', credit_registry_request_id: 'CRR', credit_reconciliation_id: 'CRC', credit_finding_id: 'CRF'};

export function makeId(kind, n) {
  if (!PREFIX[kind] || !Number.isSafeInteger(n) || n < 1) fail('INTERNAL_ID_KIND', 500);
  return PREFIX[kind] + '-' + String(n).padStart(6, '0');
}
export function isId(kind, value) { return typeof value === 'string' && !!ID_KINDS[kind] && ID_KINDS[kind].pattern.test(value); }
export function requireId(kind, value, status = 400) { if (!isId(kind, value)) fail('INVALID_' + kind.toUpperCase(), status); return value; }
