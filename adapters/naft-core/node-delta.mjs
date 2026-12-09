/**
 * Offline adapter for `naft-node-delta-bundle/1` (P83-B), written by
 * scripts/research/naft-node-delta-export.mjs against a pinned NaFT Core commit.
 * Reads the bundle shape only. Envelopes are verified by the Evidence Gateway against pins;
 * node-level events are validated again by the control engine when they are ingested.
 */
import {ensure} from '../../packages/shared/errors.mjs';
import {hashObject, assertJsonSafe} from '../../packages/shared/canonical.mjs';

export const NODE_DELTA_BUNDLE_SCHEMA = 'naft-node-delta-bundle/1';

export function readNodeDeltaBundle(bundle) {
  ensure(bundle && typeof bundle === 'object' && bundle.schema === NODE_DELTA_BUNDLE_SCHEMA, 'UNKNOWN_BUNDLE_SCHEMA', 400);
  assertJsonSafe(bundle);
  ensure(bundle.source_repository === 'Takzin1/NaFT' && /^[0-9a-f]{40}$/.test(bundle.source_commit || ''), 'BUNDLE_SOURCE', 400);
  ensure(bundle.source_tree_dirty === false, 'BUNDLE_FROM_DIRTY_SOURCE_TREE', 400);
  ensure(bundle.boundary && bundle.boundary.formal_certification === false && bundle.boundary.certified_result === null && bundle.boundary.credits_issued === 0, 'BUNDLE_BOUNDARY', 400);
  ensure(Array.isArray(bundle.packages) && Array.isArray(bundle.scenarios), 'BUNDLE_SHAPE', 400);
  for (const s of bundle.scenarios) ensure(s && typeof s.scenario_id === 'string' && s.event && s.event.schema === 'naft-node-delta-event/1' && Array.isArray(s.successors), 'BUNDLE_SCENARIO_SHAPE', 400);
  return {source_repository: bundle.source_repository, source_commit: bundle.source_commit, bundle_sha256: hashObject(bundle), packages: bundle.packages, scenarios: bundle.scenarios,
    successors: bundle.scenarios.flatMap(s => s.successors), ground_truth_definition: bundle.ground_truth_definition};
}
/** One scenario's event with the relay's delivery sequence (the bundle order is not a delivery order). */
export function toNodeDeltaEvent(scenario, {sequence, occurred_at}) {
  ensure(Number.isSafeInteger(sequence) && sequence >= 1, 'RELAY_SEQUENCE_REQUIRED', 400);
  return Object.assign(structuredClone(scenario.event), {sequence}, occurred_at === undefined ? {} : {occurred_at});
}
