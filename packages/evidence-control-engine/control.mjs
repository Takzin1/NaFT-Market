/**
 * Evidence-aware control engine (P83-D) — pure decision function for node-level change events.
 *
 * Split with the risk engine (packages/risk-engine/risk.mjs):
 *   - risk engine: claim-level events (method C, P81/P82), sequence bookkeeping, HMAC signatures;
 *   - this engine: node-level events (`naft-node-delta-event/1`, method D) -> per-asset decision
 *     STOP / FOLLOW_UP / CONTINUE with reasons, dependency paths and resume conditions.
 * Neither engine changes state. MarketService applies a STOP through the one existing path
 * (suspendAsset: cancel orders, hold settlements, freeze distributions and payouts), so there is
 * no second control path. FOLLOW_UP never suspends: it opens a provenance follow-up request that
 * closes when a verified successor package is linked.
 *
 * Fail-safe rules (an incomplete or unexpected input never narrows a stop):
 *   - sequence gap, incomplete analysis, unknown engine version   -> every asset of the source STOP
 *   - claim not covered by the analysis, base package mismatch    -> that asset STOP
 *   - unknown classification, status change on a provenance row,
 *     a provenance row on a claim whose evaluation needed a human -> that asset STOP
 */
import {validate} from '../shared/schema.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {fail} from '../shared/errors.mjs';
import {SIGNATURE_FIELD_SCHEMA} from '../evidence-gateway/signed-transport.mjs';

export const NODE_DELTA_SCHEMA_ID = 'naft-node-delta-event/1';
export const CONTROL_POLICY = Object.freeze({
  version: 'nftm-evidence-control-1',
  accepted_engines: Object.freeze(['naft-ei-engine-1']),
  auto_statuses: Object.freeze(['AUTO_REEVALUATED']),           // a provenance-only row may continue only from an automatic evaluation
  provenance_only: 'FOLLOW_UP_WITHOUT_SUSPENSION',
  global_halt: 'NEVER_FOR_BOUNDED_SOURCE'                       // scope is always bounded by the event source
});
export const NODE_DELTA_TYPES = Object.freeze(['EVIDENCE_REVOKED', 'EVIDENCE_UPDATED', 'METHODOLOGY_CHANGED', 'PARAMETER_CHANGED', 'FIELD_IDENTITY_CHANGED', 'ACTIVITY_CHANGED']);
const hex = {type: 'string', pattern: '^[0-9a-f]{64}$'};
const nodeId = {type: 'string', maxLength: 200};
export const NODE_DELTA_EVENT_SCHEMA = {type: 'object', required: ['schema', 'event_id', 'source', 'sequence', 'type', 'reason', 'change', 'analysis'], properties: {
  schema: {type: 'string', enum: [NODE_DELTA_SCHEMA_ID]},
  event_id: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{3,120}$'},
  source: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,80}$'},
  sequence: {type: 'integer', minimum: 1, maximum: 1e12},
  type: {type: 'string', enum: NODE_DELTA_TYPES},
  reason: {type: 'string', minLength: 1, maxLength: 300},
  occurred_at: {type: 'string', maxLength: 40},
  change: {type: 'object', additionalProperties: true},
  evidence_signature: SIGNATURE_FIELD_SCHEMA,
  analysis: {type: 'object', required: ['method', 'engine_version', 'source_commit', 'complete', 'covered_claim_ids', 'claims'], properties: {
    method: {type: 'string', enum: ['eiApplyChange']}, engine_version: {type: 'string', maxLength: 60}, source_commit: {type: 'string', pattern: '^[0-9a-f]{40}$'},
    change_hashes: {type: 'array', maxItems: 100, items: hex}, complete: {type: 'boolean'}, untouched_policy: {type: 'string', maxLength: 80}, semantics: {type: 'string', maxLength: 120},
    covered_claim_ids: {type: 'array', maxItems: 20000, items: {type: 'string', maxLength: 120}},
    base_packages: {type: 'array', maxItems: 20000, items: {type: 'array', minItems: 2, maxItems: 2, items: {type: 'string', maxLength: 120}}},
    counts: {type: 'object', additionalProperties: true},
    claims: {type: 'array', maxItems: 20000, items: {type: 'object', required: ['claim_id', 'classification'], properties: {
      claim_id: {type: 'string', maxLength: 120}, classification: {type: 'string', maxLength: 40},
      previous_package_hash: {type: 'string', nullable: true, pattern: '^[0-9a-f]{64}$'}, successor_package_hash: {type: 'string', nullable: true, pattern: '^[0-9a-f]{64}$'},
      status_before: {type: 'string', nullable: true, maxLength: 40}, status_after: {type: 'string', nullable: true, maxLength: 40}, human_decisions_stale: {type: 'boolean'},
      changed_leaves: {type: 'array', maxItems: 500, items: nodeId}, removed_nodes: {type: 'array', maxItems: 500, items: nodeId}, added_nodes: {type: 'array', maxItems: 500, items: nodeId},
      cutoff_nodes: {type: 'integer', minimum: 0}, recomputed_nodes: {type: 'integer', minimum: 0},
      paths: {type: 'array', maxItems: 20, items: {type: 'array', maxItems: 40, items: nodeId}}
    }}}
  }}
}};

export function validateNodeDeltaEvent(body) {
  validate(NODE_DELTA_EVENT_SCHEMA, body, 'event');
  const seen = new Set();
  for (const r of body.analysis.claims) { if (seen.has(r.claim_id)) fail('NODE_DELTA_DUPLICATE_CLAIM_ROW', 400); seen.add(r.claim_id); }
  return body;
}

/**
 * Decide per asset. `lookups.sourceAssets()` returns every active asset whose evidence comes from
 * the event source: [{asset_id, claim_id, package_hash, lineage: [hash, ...predecessors]}].
 */
export function decideNodeDelta(body, {sequenceKind, lookups, policy = CONTROL_POLICY}) {
  const a = body.analysis, rows = new Map(a.claims.map(r => [r.claim_id, r])), covered = new Set(a.covered_claim_ids);
  const base = new Map((a.base_packages || []).map(([c, h]) => [c, h]));
  let safeMode = null;
  if (sequenceKind === 'AHEAD_GAP') safeMode = 'EVENT_SEQUENCE_GAP';
  else if (a.complete !== true) safeMode = 'INCOMPLETE_ANALYSIS';
  else if (!policy.accepted_engines.includes(a.engine_version)) safeMode = 'UNKNOWN_ANALYSIS_ENGINE';
  const assets = [], notes = [], claimsWithAsset = new Set();
  for (const asset of lookups.sourceAssets().slice().sort((x, y) => x.asset_id < y.asset_id ? -1 : 1)) {
    claimsWithAsset.add(asset.claim_id);
    const row = rows.get(asset.claim_id), d = {asset_id: asset.asset_id, claim_id: asset.claim_id, package_hash: asset.package_hash, decision: 'CONTINUE', reasons: [], classification: row ? row.classification : 'UNTOUCHED',
      requires_human: false, successor_package_hash: row ? row.successor_package_hash || null : null, naft_paths: row ? row.paths || [] : [], changed_leaves: row ? (row.changed_leaves || []).concat(row.removed_nodes || []) : []};
    const stop = reason => { d.decision = 'STOP'; d.requires_human = true; d.reasons.push(reason); };
    if (safeMode) stop(safeMode);
    else if (!covered.has(asset.claim_id)) stop('CLAIM_NOT_COVERED_BY_ANALYSIS');
    else if (base.has(asset.claim_id) && base.get(asset.claim_id) !== asset.package_hash) stop('ANALYSIS_BASE_PACKAGE_MISMATCH');
    else if (row && row.previous_package_hash && row.previous_package_hash !== asset.package_hash) stop('ANALYSIS_BASE_PACKAGE_MISMATCH');
    else if (!row) d.reasons.push('NOT_REACHABLE_FROM_CHANGED_NODES');
    else if (row.classification === 'NO_OP') d.reasons.push('NO_OP');
    else if (row.classification === 'SEMANTIC_CHANGE') stop(body.type === 'EVIDENCE_REVOKED' ? 'EVIDENCE_REVOKED' : 'SEMANTIC_CHANGE');
    else if (row.classification === 'PROVENANCE_ONLY') {
      if (row.status_before !== row.status_after) stop('STATUS_CHANGED_ON_PROVENANCE_ROW');
      else if (!policy.auto_statuses.includes(row.status_before)) stop('HUMAN_DECISION_BINDING_STALE');
      else { d.decision = 'FOLLOW_UP'; d.reasons.push('PROVENANCE_ONLY'); }
    } else stop('UNKNOWN_CLASSIFICATION:' + String(row.classification).slice(0, 40));
    d.resume_conditions = d.decision === 'STOP'
      ? [...(d.successor_package_hash || ['SEMANTIC_CHANGE', 'EVIDENCE_REVOKED'].some(r => d.reasons.includes(r)) && !safeMode ? ['SUCCESSOR_PACKAGE_LINKABLE'] : []), ...(safeMode === 'EVENT_SEQUENCE_GAP' ? ['SOURCE_SEQUENCE_CONTIGUOUS'] : []), 'ASSET_EVIDENCE_ELIGIBLE', 'HUMAN_DECISION_RECORDED', 'DECISION_EPOCH_CURRENT']
      : d.decision === 'FOLLOW_UP' ? ['SUCCESSOR_PACKAGE_LINKABLE'] : [];
    assets.push(d);
  }
  for (const r of a.claims) if (r.classification !== 'NO_OP' && !claimsWithAsset.has(r.claim_id)) notes.push('NO_MARKET_ASSET_FOR_CLAIM:' + r.claim_id);
  const count = k => assets.filter(x => x.decision === k).length;
  const decision = {schema: 'nftm-control-decision/1', method: 'NODE_LEVEL_D', policy_version: policy.version, event_id: body.event_id, event_type: body.type, source: body.source,
    info_versions: {event_schema: body.schema, analysis_method: a.method, engine_version: a.engine_version, naft_source_commit: a.source_commit, change_hashes: a.change_hashes || []},
    change: body.change, safe_mode: safeMode, global_halt: false, global_halt_policy: policy.global_halt,
    totals: {source_assets: assets.length, stop: count('STOP'), follow_up: count('FOLLOW_UP'), continue: count('CONTINUE'), claim_rows: a.claims.length},
    assets, notes};
  return Object.assign(decision, {decision_hash: hashObject(decision)});
}
