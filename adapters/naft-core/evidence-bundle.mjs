/**
 * Offline adapter for `naft-market-evidence-bundle/1`, written by NaFT Core's
 * scripts/export-market-evidence.mjs. Reads the bundle shape only; verification of every
 * envelope is done by the Evidence Gateway against independently pinned hashes.
 */
import {fail, ensure} from '../../packages/shared/errors.mjs';
import {hashObject, HEX64, assertJsonSafe} from '../../packages/shared/canonical.mjs';

export const BUNDLE_SCHEMA = 'naft-market-evidence-bundle/1';
export const PINS_SCHEMA = 'nftm-trusted-evidence-pins/1';

export function readBundle(bundle) {
  ensure(bundle && typeof bundle === 'object' && bundle.schema === BUNDLE_SCHEMA, 'UNKNOWN_BUNDLE_SCHEMA', 400);
  assertJsonSafe(bundle);
  ensure(bundle.source_repository === 'Takzin1/NaFT' && /^[0-9a-f]{40}$/.test(bundle.source_commit || ''), 'BUNDLE_SOURCE', 400);
  ensure(bundle.source_tree_dirty === false, 'BUNDLE_FROM_DIRTY_SOURCE_TREE', 400);
  ensure(bundle.boundary && bundle.boundary.formal_certification === false && bundle.boundary.certified_result === null && bundle.boundary.credits_issued === 0, 'BUNDLE_BOUNDARY', 400);
  ensure(Array.isArray(bundle.packages) && Array.isArray(bundle.successors) && Array.isArray(bundle.impact_events), 'BUNDLE_SHAPE', 400);
  return {source_repository: bundle.source_repository, source_commit: bundle.source_commit, bundle_sha256: hashObject(bundle),
    packages: bundle.packages, successors: bundle.successors, impact_events: bundle.impact_events};
}
/** Pins file → pin list. The reviewer, not the importer, decides whether these values are trusted. */
export function readPinsFile(pins) {
  ensure(pins && pins.schema === PINS_SCHEMA && pins.source_repository === 'Takzin1/NaFT' && /^[0-9a-f]{40}$/.test(pins.source_commit || ''), 'INVALID_PINS_FILE', 400);
  ensure(Array.isArray(pins.packages) && pins.packages.length <= 20000, 'INVALID_PINS_FILE', 400);
  return pins.packages.map(p => {
    if (!HEX64.test(p.package_hash || '')) fail('INVALID_PINS_FILE', 400);
    return {kind: 'NAFT_COMPILER_PACKAGE', package_hash: p.package_hash, claim_id: p.claim_id, methodology_key: p.methodology_key, source_repository: pins.source_repository, source_commit: pins.source_commit};
  });
}
/**
 * Converts one exported impact event into the market's internal event body. `sequence` is
 * the delivery sequence assigned by the relay that publishes into the market; the order
 * inside the NaFT bundle is kept as `analysis.bundle_sequence`.
 */
export function toImpactEvent(event, {source_commit, sequence}) {
  ensure(event && typeof event.event_id === 'string' && Number.isSafeInteger(event.sequence) && Array.isArray(event.claims), 'INVALID_BUNDLE_EVENT', 400);
  ensure(Number.isSafeInteger(sequence) && sequence >= 1, 'RELAY_SEQUENCE_REQUIRED', 400);
  return {
    event_id: 'naft:' + source_commit.slice(0, 12) + ':' + event.event_id, source: 'naft-core:Takzin1/NaFT', sequence, type: event.type,
    reason: 'NaFT ' + event.analysis + ' on ' + (event.change && event.change.type),
    subject: {claim_ids: event.claims.map(c => c.claim_id), evidence_ids: event.claims.flatMap(c => c.revoked_evidence_ids || []),
      methodology_key: event.change && event.change.old_key ? event.change.old_key : undefined},
    analysis: {method: event.analysis, source_commit, bundle_sequence: event.sequence, claims: event.claims.map(c => ({claim_id: c.claim_id, classification: c.classification, previous_package_hash: c.previous_package_hash,
      successor_package_hash: c.successor_package_hash || null, status_after: c.status_after || null, target_methodology_key: event.change && event.change.new_key ? event.change.new_key : null}))}
  };
}
