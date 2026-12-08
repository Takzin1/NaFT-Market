/**
 * Evidence-aware market risk engine.
 *
 * Turns dMRV change events into targeted market actions. Scope comes from the dependency
 * information NaFT published (per-Claim impact classification, package provenance graphs)
 * mapped through the Evidence Gateway to assets. When scope cannot be determined, or the
 * event stream has a gap, every asset that depends on that source is suspended (fail safe).
 */
import {fail} from '../shared/errors.mjs';
import {hmacHex, safeEqualHex, canonical} from '../shared/canonical.mjs';
import {validate} from '../shared/schema.mjs';

export const EVENT_TYPES = Object.freeze(['METHODOLOGY_CHANGED', 'EVIDENCE_UPDATED', 'EVIDENCE_REVOKED', 'FIELD_IDENTITY_CHANGED', 'ACTIVITY_CHANGED', 'PARAMETER_CHANGED',
  'HUMAN_ATTESTATION_STALE', 'PACKAGE_SUPERSEDED', 'REGISTRY_STATUS_CHANGED', 'OWNERSHIP_VERIFICATION_EXPIRED']);
export const CLASSIFICATIONS = Object.freeze(['SEMANTIC_CHANGE', 'PROVENANCE_ONLY', 'UNAFFECTED', 'NO_OP']);
/** Only a provenance-only change may resume without a human, and only after a verified successor is linked. */
const AUTO_RESUMABLE = new Set(['METHODOLOGY_CHANGED', 'PACKAGE_SUPERSEDED', 'EVIDENCE_UPDATED', 'FIELD_IDENTITY_CHANGED', 'ACTIVITY_CHANGED', 'PARAMETER_CHANGED']);
const ASSET_SCOPED = new Set(['REGISTRY_STATUS_CHANGED', 'OWNERSHIP_VERIFICATION_EXPIRED']);
export const EVENT_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

const hex = {type: 'string', pattern: '^[0-9a-f]{64}$'};
export const EVENT_SCHEMA = {type: 'object', required: ['event_id', 'source', 'sequence', 'type', 'reason', 'subject'], properties: {
  event_id: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{3,120}$'},
  source: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,80}$'},
  sequence: {type: 'integer', minimum: 1, maximum: 1e12},
  type: {type: 'string', enum: EVENT_TYPES},
  reason: {type: 'string', minLength: 1, maxLength: 300},
  occurred_at: {type: 'string', maxLength: 40},
  subject: {type: 'object', properties: {
    claim_ids: {type: 'array', maxItems: 20000, items: {type: 'string', maxLength: 120}},
    package_hashes: {type: 'array', maxItems: 20000, items: hex},
    evidence_ids: {type: 'array', maxItems: 1000, items: {type: 'string', maxLength: 160}},
    methodology_key: {type: 'string', maxLength: 130},
    asset_ids: {type: 'array', maxItems: 20000, items: {type: 'string', pattern: '^AST-[0-9]{6,}$'}},
    registry_serials: {type: 'array', maxItems: 20000, items: {type: 'string', pattern: '^SYN-[A-Z0-9-]{1,70}$'}},
    new_registry_status: {type: 'string', enum: ['MOCK_ISSUED', 'MOCK_CANCELLED']}
  }},
  analysis: {type: 'object', properties: {
    method: {type: 'string', maxLength: 60}, source_commit: {type: 'string', maxLength: 40}, bundle_sequence: {type: 'integer', minimum: 1, maximum: 1e12},
    claims: {type: 'array', maxItems: 20000, items: {type: 'object', required: ['claim_id', 'classification'], properties: {
      claim_id: {type: 'string', maxLength: 120}, classification: {type: 'string', enum: CLASSIFICATIONS},
      previous_package_hash: {type: 'string', nullable: true, pattern: '^[0-9a-f]{64}$'}, successor_package_hash: {type: 'string', nullable: true, pattern: '^[0-9a-f]{64}$'},
      status_after: {type: 'string', nullable: true, maxLength: 40}, target_methodology_key: {type: 'string', nullable: true, maxLength: 130}
    }}}
  }}
}};

export function signEvent(secret, timestampMs, body) { return hmacHex(secret, timestampMs + '.' + canonical(body)); }
export function verifyEventSignature(secret, {timestamp_ms, signature, body}, nowMs) {
  if (!secret || typeof secret !== 'string' || secret.length < 32) fail('INTERNAL_EVENT_SECRET_NOT_CONFIGURED', 503);
  if (!Number.isSafeInteger(timestamp_ms) || Math.abs(nowMs - timestamp_ms) > EVENT_SIGNATURE_WINDOW_MS) fail('EVENT_TIMESTAMP_OUTSIDE_WINDOW', 401);
  if (!safeEqualHex(signature, signEvent(secret, timestamp_ms, body))) fail('EVENT_SIGNATURE_INVALID', 401);
}
export function validateEventBody(body) { validate(EVENT_SCHEMA, body, 'event'); return body; }

/** Sequence bookkeeping for one source. Returns the classification of this delivery. */
export function sequenceDecision(sourceState, sequence) {
  const s = sourceState || {next_expected: 1, received: [], gap_open: false};
  // Everything below next_expected has been processed; a repeat of any of them is a replay.
  if (sequence < s.next_expected || s.received.includes(sequence)) return {kind: 'REPLAYED_SEQUENCE'};
  const received = s.received.concat([sequence]).sort((a, b) => a - b);
  let next = s.next_expected;
  while (received.includes(next)) next++;
  const missing = [];
  const max = received[received.length - 1];
  for (let i = next; i < max; i++) if (!received.includes(i)) missing.push(i);
  return {kind: sequence > s.next_expected ? 'AHEAD_GAP' : s.gap_open ? 'LATE_FILL' : 'IN_ORDER',
    next_state: {next_expected: next, received: received.filter(x => x >= next), gap_open: missing.length > 0, missing}};
}

/**
 * Resolve the assets an event affects. `lookups` gives read-only views of the gateway and
 * the registry; nothing is mutated here.
 */
export function resolveImpact(body, lookups) {
  const out = new Map(), packagesToMark = [], notes = [];
  const add = (asset, entry) => {
    const prev = out.get(asset.asset_id);
    // Strongest classification wins: SEMANTIC > PROVENANCE_ONLY.
    if (!prev || (prev.classification === 'PROVENANCE_ONLY' && entry.classification === 'SEMANTIC_CHANGE')) out.set(asset.asset_id, entry);
  };
  const subject = body.subject || {}, analysis = body.analysis && Array.isArray(body.analysis.claims) ? body.analysis.claims : null;
  const auto = AUTO_RESUMABLE.has(body.type);
  const entryFor = (classification, extra = {}) => Object.assign({classification, requires_human: classification === 'SEMANTIC_CHANGE' || !auto, successor_package_hash: null, target_methodology_key: null}, extra);
  let resolvedSomething = false;

  if (analysis) {
    for (const row of analysis) {
      if (row.classification === 'UNAFFECTED' || row.classification === 'NO_OP') continue;
      const assets = lookups.assetsByClaim(row.claim_id, row.previous_package_hash || null);
      if (!assets.length) { notes.push('NO_MARKET_ASSET_FOR_CLAIM:' + row.claim_id); resolvedSomething = true; continue; }
      resolvedSomething = true;
      for (const a of assets) add(a, entryFor(row.classification, {successor_package_hash: row.successor_package_hash || null, target_methodology_key: row.target_methodology_key || null, status_after: row.status_after || null}));
      if (row.previous_package_hash) packagesToMark.push({package_hash: row.previous_package_hash, status: body.type === 'EVIDENCE_REVOKED' ? 'REVOKED' : 'STALE'});
    }
  } else {
    for (const claim of subject.claim_ids || []) {
      const assets = lookups.assetsByClaim(claim, null);
      resolvedSomething = true;
      for (const a of assets) add(a, entryFor('SEMANTIC_CHANGE'));
    }
  }
  for (const hash of subject.package_hashes || []) {
    resolvedSomething = true;
    for (const a of lookups.assetsByPackage(hash)) add(a, entryFor(body.type === 'PACKAGE_SUPERSEDED' && !analysis ? 'PROVENANCE_ONLY' : 'SEMANTIC_CHANGE'));
    packagesToMark.push({package_hash: hash, status: body.type === 'EVIDENCE_REVOKED' ? 'REVOKED' : 'STALE'});
  }
  if ((subject.evidence_ids || []).length && !analysis) {
    // Use each package's own published provenance graph; an unreadable graph is unknown scope.
    for (const record of lookups.currentPackages()) {
      for (const id of subject.evidence_ids) {
        const reach = lookups.graphReaches(record, 'evidence:' + id);
        if (reach === null) {                                       // no published graph: dependency unknown, so include it
          resolvedSomething = true; notes.push('NO_GRAPH_CONSERVATIVE:' + record.package_hash.slice(0, 12));
          for (const a of lookups.assetsByPackage(record.package_hash)) add(a, entryFor('SEMANTIC_CHANGE'));
          continue;
        }
        if (reach) { resolvedSomething = true; for (const a of lookups.assetsByPackage(record.package_hash)) add(a, entryFor('SEMANTIC_CHANGE')); packagesToMark.push({package_hash: record.package_hash, status: body.type === 'EVIDENCE_REVOKED' ? 'REVOKED' : 'STALE'}); }
      }
    }
    if (!resolvedSomething) notes.push('EVIDENCE_IDS_NOT_FOUND_IN_ANY_PACKAGE');
    resolvedSomething = true;
  }
  if (subject.methodology_key && !analysis) {
    resolvedSomething = true;
    for (const record of lookups.currentPackages()) if (record.methodology_key === subject.methodology_key) for (const a of lookups.assetsByPackage(record.package_hash)) add(a, entryFor('SEMANTIC_CHANGE'));
  }
  for (const id of subject.asset_ids || []) { const a = lookups.asset(id); if (a) { resolvedSomething = true; add(a, entryFor('SEMANTIC_CHANGE')); } }
  for (const serial of subject.registry_serials || []) { const a = lookups.assetBySerial(serial); if (a) { resolvedSomething = true; add(a, entryFor('SEMANTIC_CHANGE')); } }

  const unknownScope = !resolvedSomething || (ASSET_SCOPED.has(body.type) && !(subject.asset_ids || []).length && !(subject.registry_serials || []).length);
  return {affected: [...out].map(([asset_id, e]) => Object.assign({asset_id}, e)).sort((a, b) => a.asset_id < b.asset_id ? -1 : 1), packages_to_mark: packagesToMark, unknown_scope: unknownScope, notes};
}
