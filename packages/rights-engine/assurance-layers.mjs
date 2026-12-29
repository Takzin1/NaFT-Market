/**
 * Ten independent assurance layers of one synthetic credit (PROJECT VERITAS Gate B).
 *
 * Each layer has its own status, computed only from its own facts. No layer is derived from another: a
 * verification attestation is not a certification, a registry record is not a legal right, market units or a
 * sandbox token are not registry holdings, a matching hash is not a checked content. The service gathers the
 * facts (packages/market-core/rights-service.mjs `creditAssuranceFacts`); this module only reads them.
 *
 * LEGAL_RIGHTS_BASIS has one status in this market: NOT_ESTABLISHED. The market never establishes a legal
 * right; an external legal review would have to, and the market does not record one.
 */
export const ASSURANCE_SCHEMA = 'nftm-credit-assurance-layers/1';

export const LAYERS = Object.freeze({
  RESEARCH_CLAIM: {statuses: ['DECLARED'], established_by: 'REGISTRANT',
    is: 'The activity, methodology version and monitoring period the registrant declared.', is_not: 'Evidence, a result or a right.'},
  EVIDENCE_PACKAGE: {statuses: ['HASHES_MATCH', 'CHANGED_AFTER_VERIFICATION', 'HASH_MISMATCH'], established_by: 'REGISTRANT',
    is: 'The stored synthetic documents and the SHA-256 recorded when each was submitted.', is_not: 'A check of what the documents say: a matching hash proves byte equality only.'},
  QUANTIFICATION_RESULT: {statuses: ['NOT_QUANTIFIED', 'COMPUTED_CURRENT', 'RESULT_CHANGED', 'NOT_COMPUTABLE'], established_by: 'MARKET_QUANTIFY',
    is: 'The research estimate quantify() computes from the current documents and methodology pack.', is_not: 'A tradable quantity, a price or a payout.'},
  VERIFICATION_ATTESTATION: {statuses: ['NONE', 'ATTESTED_CURRENT', 'ATTESTATION_NOT_CURRENT'], established_by: 'SYNTHETIC_VERIFIER_ROLE',
    is: 'An internal attestation by a synthetic verifier role that names a result hash.', is_not: 'A certification by an accredited body.'},
  REGISTRY_RECORD: {statuses: ['NONE', 'REQUESTED', 'CONFIRMED_RECONCILED', 'CONFIRMED_NOT_RECONCILED', 'DIFFERENCE_OPEN', 'RETIRED'], established_by: 'SYNTHETIC_REGISTRY',
    is: 'What a configured synthetic registry confirmed, and whether the last reconciliation matched.', is_not: 'A real registry entry or a legal right.'},
  LEGAL_RIGHTS_BASIS: {statuses: ['NOT_ESTABLISHED'], established_by: 'NOT_THIS_MARKET',
    is: 'The legal basis of the right to the reduction.', is_not: 'Anything this market records or decides.'},
  MARKET_ASSET: {statuses: ['NOT_LINKED', 'LISTABLE', 'SUSPENDED', 'DELISTED', 'UNLINKED'], established_by: 'MARKET',
    is: 'Whether a synthetic market asset is linked and in which trading state.', is_not: 'Purchase eligibility: listable means no internal hold, not a recommendation.'},
  TOKEN_REPRESENTATION: {statuses: ['NONE', 'UNITS_WITH_REGISTRY_HOLDER', 'UNITS_OUTSIDE_REGISTRY_HOLDER'], established_by: 'MARKET_LEDGER',
    is: 'Sandbox market units of the linked asset and who holds them.', is_not: 'The registry holder: trading units never moves the credit.'},
  RETIREMENT_RECORD: {statuses: ['NOT_RETIRED', 'RETIREMENT_REQUESTED', 'RETIRED_IN_REGISTRY'], established_by: 'SYNTHETIC_REGISTRY',
    is: 'Whether the synthetic registry confirmed a retirement.', is_not: 'A claim by a beneficiary.'},
  DISPUTE_RECORD: {statuses: ['NONE', 'OPEN', 'RESOLVED', 'INVALIDATED'], established_by: 'MARKET_STAFF_OR_CHECK',
    is: 'An internal dispute opened by a person or a check, and how it ended.', is_not: 'A court decision or a cancellation of a right.'}
});
export const LAYER_IDS = Object.freeze(Object.keys(LAYERS));

/** Inferences the market never draws. Each pair: from a status of the first layer, nothing follows for the second. */
export const NO_INFERENCE = Object.freeze([
  ['TOKEN_REPRESENTATION', 'REGISTRY_RECORD'], ['REGISTRY_RECORD', 'LEGAL_RIGHTS_BASIS'], ['VERIFICATION_ATTESTATION', 'LEGAL_RIGHTS_BASIS'],
  ['EVIDENCE_PACKAGE', 'VERIFICATION_ATTESTATION'], ['MARKET_ASSET', 'LEGAL_RIGHTS_BASIS'], ['QUANTIFICATION_RESULT', 'MARKET_ASSET'],
  ['TOKEN_REPRESENTATION', 'LEGAL_RIGHTS_BASIS'], ['RETIREMENT_RECORD', 'TOKEN_REPRESENTATION']
]);

const RULES = {
  RESEARCH_CLAIM: f => ({status: 'DECLARED', activity_id: f.activity_id, methodology: f.methodology, monitoring: f.monitoring}),
  EVIDENCE_PACKAGE: f => ({status: !f.hashes_match ? 'HASH_MISMATCH' : f.changed_after_verification ? 'CHANGED_AFTER_VERIFICATION' : 'HASHES_MATCH',
    evidence_root: f.evidence_root, documents: f.documents, content_check: 'NOT_PERFORMED_BY_MARKET'}),
  QUANTIFICATION_RESULT: f => ({status: !f.recorded_hash ? (f.current_status === 'COMPUTED' ? 'NOT_QUANTIFIED' : 'NOT_COMPUTABLE')
    : f.current_status !== 'COMPUTED' ? 'NOT_COMPUTABLE' : f.recorded_hash === f.current_hash ? 'COMPUTED_CURRENT' : 'RESULT_CHANGED',
  recorded_hash: f.recorded_hash, current_hash: f.current_hash, research_estimate_only: true}),
  VERIFICATION_ATTESTATION: f => ({status: !f.attested_hash ? 'NONE' : f.attested_hash === f.current_hash ? 'ATTESTED_CURRENT' : 'ATTESTATION_NOT_CURRENT',
    attested_hash: f.attested_hash, verifier_role: f.attested_hash ? 'SYNTHETIC_VERIFIER' : null, certification: 'NOT_CERTIFIED'}),
  REGISTRY_RECORD: f => ({status: f.retired ? 'RETIRED' : f.open_findings > 0 ? 'DIFFERENCE_OPEN' : f.confirmed ? (f.reconciled ? 'CONFIRMED_RECONCILED' : 'CONFIRMED_NOT_RECONCILED') : f.requested ? 'REQUESTED' : 'NONE',
    registry_id: f.registry_id, registry_reference: f.registry_reference, registry_holder: f.registry_holder, open_findings: f.open_findings, synthetic_registry: true}),
  LEGAL_RIGHTS_BASIS: () => ({status: 'NOT_ESTABLISHED', reason: 'This market does not establish or record a legal right. An external legal review is outside the sandbox.'}),
  MARKET_ASSET: f => ({status: !f.asset_id ? 'NOT_LINKED' : !f.active ? 'UNLINKED' : f.market_status === 'LISTABLE' ? 'LISTABLE' : f.market_status === 'DELISTED' ? 'DELISTED' : 'SUSPENDED',
    asset_id: f.asset_id, purchase_eligibility: 'NOT_DECIDED_BY_THIS_LAYER'}),
  TOKEN_REPRESENTATION: f => ({status: !f.asset_active ? 'NONE' : f.accounts_outside_holder > 0 ? 'UNITS_OUTSIDE_REGISTRY_HOLDER' : 'UNITS_WITH_REGISTRY_HOLDER',
    accounts_outside_registry_holder: f.accounts_outside_holder ?? 0, sandbox_units: true, moves_registry_holder: false}),
  RETIREMENT_RECORD: f => ({status: f.retired ? 'RETIRED_IN_REGISTRY' : f.retirement_requested ? 'RETIREMENT_REQUESTED' : 'NOT_RETIRED', retired_at: f.retired_at ?? null}),
  DISPUTE_RECORD: f => ({status: f.invalidated ? 'INVALIDATED' : f.open ? 'OPEN' : f.resolved ? 'RESOLVED' : 'NONE', code: f.code ?? null, system: f.system ?? null})
};

/**
 * @param facts one object per layer id (only that layer's facts). A layer never reads another layer's facts.
 */
export function assuranceLayers(creditId, facts) {
  const layers = LAYER_IDS.map(id => {
    const out = RULES[id](facts[id] || {});
    if (!LAYERS[id].statuses.includes(out.status)) throw new Error('ASSURANCE_STATUS_UNKNOWN:' + id + ':' + out.status);
    return {layer: id, ...out, established_by: LAYERS[id].established_by};
  });
  return {schema: ASSURANCE_SCHEMA, credit_id: creditId, layers, no_inference: NO_INFERENCE,
    purchase_decision: 'NOT_MADE: no single layer, and no PASS of any check, decides purchase, legal eligibility or certification. A person decides.'};
}
