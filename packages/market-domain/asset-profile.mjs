/**
 * Asset profile (Carbon Exchange, Phase II): the attributes an environmental asset must show, each
 * labelled with WHERE the value comes from. Pure function of a stored asset and read-only context.
 *
 * Sources are kept apart on purpose:
 *   SYNTHETIC_REGISTRY_MOCK  values that a real deployment must take from the official registry.
 *                            In this sandbox they come from the synthetic registry adapter and are
 *                            never authoritative.
 *   NAFT_INTERNAL_RESEARCH   NaFT evidence and evaluation. A PASS here is a research result, never a
 *                            credit certification, and it never sets a quantity.
 *   MARKET_INTERNAL          this market's own records (sandbox ledger, trading controls). A trading
 *                            hold is an internal risk measure, not a cancellation of rights.
 *   REGISTRANT_DECLARED      declared by the seller at registration and not checked against a registry.
 */

export const PROFILE_SOURCES = Object.freeze({
  SYNTHETIC_REGISTRY_MOCK: 'Synthetic registry adapter. A real deployment must read this from the official registry; here it is not authoritative.',
  NAFT_INTERNAL_RESEARCH: 'NaFT evidence and research evaluation. Not a credit certification.',
  MARKET_INTERNAL: 'This sandbox market. Internal records and risk controls; not a registry record.',
  REGISTRANT_DECLARED: 'Declared by the registrant; not verified against a registry.'
});

/** Split "methodology_id@version" without guessing when the key does not have that shape. */
export function splitMethodologyKey(key) {
  if (typeof key !== 'string') return {methodology_id: null, methodology_version: null};
  const i = key.lastIndexOf('@');
  return i > 0 ? {methodology_id: key.slice(0, i), methodology_version: key.slice(i + 1)} : {methodology_id: key, methodology_version: 'UNKNOWN'};
}

/**
 * Re-verification status of one asset from its open requests and market status.
 * DELISTED > SUSPENDED_PENDING_REVIEW > FOLLOW_UP_OPEN (trading continues) > NONE.
 */
export function reverificationStatus(asset, openRequests) {
  if (asset.market_status === 'DELISTED') return 'DELISTED';
  const suspending = openRequests.filter(r => !r.follow_up);
  if (asset.market_status === 'SUSPENDED' || suspending.length) return 'SUSPENDED_PENDING_REVIEW';
  if (openRequests.length) return 'FOLLOW_UP_OPEN';
  return 'NONE';
}

/**
 * @param asset    stored asset record
 * @param ctx      {tradability: {tradable, reasons}, evidence: {status, eligible, evaluation_status, lineage_root} | null,
 *                  openRequests: [{request_id, follow_up}], epochs: {eligibility, provenance},
 *                  ownership: {units_outside_registrant, settled_trades},
 *                  quantityText: {total, retired}}
 */
export function assetProfile(asset, ctx) {
  const {methodology_id, methodology_version} = splitMethodologyKey(asset.methodology_key);
  const ev = ctx.evidence;
  const internal = !ev ? 'EVIDENCE_PACKAGE_MISSING' : ev.status !== 'CURRENT' ? 'EVIDENCE_' + ev.status : ev.eligible ? 'RESEARCH_PASS_NOT_CERTIFICATION' : 'RESEARCH_NOT_ELIGIBLE';
  const ownership = asset.retirement_status === 'RETIRED' ? 'FULLY_RETIRED'
    : ctx.ownership.units_outside_registrant ? 'TRANSFERRED_IN_SANDBOX_LEDGER' : 'HELD_BY_REGISTRANT';
  const row = (key, value, source, extra) => Object.assign({key, value, source}, extra || {});
  const attributes = [
    row('asset_id', asset.asset_id, 'MARKET_INTERNAL'),
    row('registry_id', asset.registry.registry_id, 'SYNTHETIC_REGISTRY_MOCK'),
    row('credit_serial_number', asset.registry.registry_serial, 'SYNTHETIC_REGISTRY_MOCK'),
    row('project_id', asset.project_id, 'SYNTHETIC_REGISTRY_MOCK'),
    row('field_id', asset.permanent_field_ref, 'NAFT_INTERNAL_RESEARCH', {note: 'Keyed pseudonymous reference; the raw field ID and geometry are not stored.'}),
    row('methodology_id', methodology_id, 'NAFT_INTERNAL_RESEARCH'),
    row('methodology_version', methodology_version, 'NAFT_INTERNAL_RESEARCH'),
    row('vintage', asset.vintage, 'REGISTRANT_DECLARED'),
    row('credit_quantity', ctx.quantityText.total, 'REGISTRANT_DECLARED', {note: 'Declared quantity; research estimates never set it.'}),
    row('unit', asset.unit, 'REGISTRANT_DECLARED'),
    row('evidence_package_hash', asset.evidence.package_hash, 'NAFT_INTERNAL_RESEARCH', {note: 'A matching hash shows byte equality only.'}),
    row('verification_status', asset.certification_status, 'SYNTHETIC_REGISTRY_MOCK', {note: 'Official verification or certification. Always NOT_CERTIFIED in this sandbox.'}),
    row('internal_evaluation', internal, 'NAFT_INTERNAL_RESEARCH', {note: 'NaFT research evaluation; never treated as certification.'}),
    row('registry_status', asset.registry_issuance_status, 'SYNTHETIC_REGISTRY_MOCK'),
    row('rights_status', asset.legal_rights_status, 'SYNTHETIC_REGISTRY_MOCK', {expires_at: new Date(asset.rights_expires_at_ms).toISOString()}),
    row('ownership_status', ownership, 'MARKET_INTERNAL', {note: 'Sandbox ledger only; not a legal title record.', settled_trades: ctx.ownership.settled_trades}),
    row('reverification_status', reverificationStatus(asset, ctx.openRequests), 'MARKET_INTERNAL', {open_requests: ctx.openRequests.map(r => r.request_id)}),
    row('trading_eligibility', ctx.tradability.tradable ? 'ELIGIBLE' : 'NOT_ELIGIBLE', 'MARKET_INTERNAL', {reasons: ctx.tradability.reasons.slice()}),
    row('retirement_status', asset.retirement_status, 'MARKET_INTERNAL', {retired_quantity: ctx.quantityText.retired}),
    row('provenance', {lineage_root: ev ? ev.lineage_root || null : null, linked_packages: asset.evidence_history.length,
      eligibility_epoch: ctx.epochs.eligibility, provenance_epoch: ctx.epochs.provenance}, 'NAFT_INTERNAL_RESEARCH')
  ];
  return {asset_id: asset.asset_id, schema: 'nftm-asset-profile/1', attributes, sources: PROFILE_SOURCES,
    boundaries: ['An internal PASS is not a credit certification.', 'A trading hold is an internal risk measure; it does not cancel or change registry rights.',
      'A methodology change alone never marks rights as lost.', 'All registry values in this sandbox are synthetic.']};
}
