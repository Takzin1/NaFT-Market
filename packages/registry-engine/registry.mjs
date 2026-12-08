/**
 * Environmental asset registry (synthetic sandbox).
 *
 * Validates a registration request against the domain model, the evidence gateway and the
 * synthetic registry adapter. The quantity is declared by the registrant and is NEVER
 * derived from a research estimate. One evidence Claim can back at most one active asset
 * (double-counting guard), and one synthetic serial exists at most once.
 */
import {fail, ensure} from '../shared/errors.mjs';
import {parseScaled} from '../shared/money.mjs';
import {isId} from '../shared/ids.mjs';
import {CATEGORIES, UNITS, MARKET_REPRESENTATION} from '../market-domain/asset-model.mjs';
import {S} from '../shared/schema.mjs';

export const REGISTER_ASSET_SCHEMA = {
  type: 'object',
  required: ['category', 'title', 'quantity', 'quantity_decimals', 'unit', 'country', 'region', 'vintage', 'project_id', 'registry_serial', 'evidence', 'divisible'],
  properties: {
    category: {type: 'string', enum: Object.keys(CATEGORIES)},
    title: S.text(120),
    quantity: S.decimal(3),
    quantity_decimals: {type: 'integer', minimum: 0, maximum: 3},
    unit: {type: 'string', enum: Object.keys(UNITS)},
    country: {type: 'string', pattern: '^[A-Z]{2}$'},
    region: S.text(80),
    vintage: {type: 'integer', minimum: 2000, maximum: 2100},
    project_id: {type: 'string', pattern: '^PRJ-[A-Z0-9-]{1,40}$'},
    registry_serial: {type: 'string', pattern: '^SYN-[A-Z0-9-]{1,70}$'},
    divisible: {type: 'boolean', description: 'Partial fills allowed only when true. Serial lots must be false.'},
    reference_price_jpy: {type: 'string', pattern: '^[1-9][0-9]{0,11}$', description: 'Optional REFERENCE_USER_ASSUMPTION per whole unit; not a market price'},
    evidence: {type: 'object', required: ['kind', 'package_hash', 'research_claim_id'], properties: {
      kind: {type: 'string', enum: ['NAFT_COMPILER_PACKAGE', 'NAFT_BLUECARBON_RECEIPT']},
      package_hash: S.hex64,
      research_claim_id: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'}
    }}
  }
};

/** Pure validation and construction. `ctx` supplies lookups owned by other components. */
export function buildAsset(input, ctx) {
  const {assetId, ownerTenant, nowMs, evidence, existingSerials, activeClaimKeys, rightsTtlMs, fieldRef} = ctx;
  ensure(evidence, 'EVIDENCE_PACKAGE_NOT_IMPORTED', 409);
  ensure(evidence.kind === input.evidence.kind, 'EVIDENCE_KIND_MISMATCH', 409);
  ensure(evidence.imported_by === ownerTenant, 'EVIDENCE_PACKAGE_NOT_OWNED', 403);
  ensure(evidence.status === 'CURRENT', 'EVIDENCE_PACKAGE_NOT_CURRENT', 409);
  ensure(evidence.claim_ids.includes(input.evidence.research_claim_id), 'RESEARCH_CLAIM_NOT_IN_PACKAGE', 409);
  if (existingSerials.has(input.registry_serial)) fail('DUPLICATE_REGISTRY_SERIAL', 409);
  const claimKey = evidence.lineage_root + '|' + input.evidence.research_claim_id;
  if (activeClaimKeys.has(claimKey)) fail('DOUBLE_COUNTING_BLOCKED', 409);
  const quantity = parseScaled(input.quantity, input.quantity_decimals, 'INVALID_QUANTITY');
  ensure(quantity > 0n, 'INVALID_QUANTITY', 400);
  ensure(isId('asset_id', assetId), 'INTERNAL_ASSET_ID', 500);
  return {
    asset_id: assetId, market_representation: MARKET_REPRESENTATION, synthetic: true,
    title: input.title, category: input.category, unit: input.unit,
    quantity_total: quantity.toString(), quantity_decimals: input.quantity_decimals, divisible: input.divisible,
    country: input.country, region: input.region, vintage: input.vintage,
    methodology_key: evidence.methodology_key,
    project_id: input.project_id, permanent_field_ref: fieldRef || null,
    registry: {registry_id: 'NFTM-SYNTHETIC-REGISTRY', registry_serial: input.registry_serial},
    evidence: {kind: input.evidence.kind, package_hash: input.evidence.package_hash, research_claim_id: input.evidence.research_claim_id, lineage_root: evidence.lineage_root},
    evidence_history: [{package_hash: input.evidence.package_hash, linked_at_ms: nowMs, reason: 'REGISTRATION'}],
    claim_key: claimKey,
    // Independent axes
    research_estimate: {status: 'NOT_COPIED', note: 'Research estimates stay in NaFT and never set market quantity'},
    certification_status: 'NOT_CERTIFIED',
    registry_issuance_status: 'MOCK_ISSUED',
    legal_rights_status: 'MOCK_RIGHTS_CONFIRMED', rights_confirmed_at_ms: nowMs, rights_expires_at_ms: nowMs + rightsTtlMs,
    retirement_status: 'ACTIVE', retired_quantity: '0',
    market_status: 'LISTABLE', suspension: null,
    double_counting_risk: 'LOW_SYNTHETIC_UNIQUE',
    risk_flags: [],
    reference_price: input.reference_price_jpy ? {currency: 'JPY', value: input.reference_price_jpy, kind: 'REFERENCE_USER_ASSUMPTION'} : null,
    owner_tenant: ownerTenant, registered_at_ms: nowMs, last_reverified_at_ms: nowMs
  };
}
