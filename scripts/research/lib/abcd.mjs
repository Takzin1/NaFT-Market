/**
 * A–D comparison helpers (P84). Research tooling only; nothing here is used by the market at run time.
 *
 *   A  Global Halt           every asset stops at once; a human re-checks everything
 *   B  Full Re-validation    every asset stops, all Claims are recompiled, then exact release
 *   C  Claim-level (P81/P82) NaFT `analyzeImpact`; a potentially affected Claim stops
 *   D  Node-level (P83)      NaFT `eiApplyChange` rows -> the market control engine (`decideNodeDelta`)
 *
 * Decisions are STOP / FOLLOW_UP / CONTINUE per Claim. Metrics are computed against labels that come
 * from full recompilation (scripts/research/lib/naft-core.mjs `groundTruth`), never from D's graph.
 */
import {decideNodeDelta, CONTROL_POLICY} from '../../../packages/evidence-control-engine/control.mjs';
import {prng} from './naft-core.mjs';

export const SOURCE = 'naft-core:Takzin1/NaFT';
const GLOBAL_TYPES = new Set(['methodology', 'parameter']);
const CODE = {STOP: 'S', FOLLOW_UP: 'F', CONTINUE: 'C'}, LABEL_CODE = {NONE: 'N', PROVENANCE: 'P', SEMANTIC: 'S', UNKNOWN: 'U'};

/** Index for the scoped claim-level call: which Claims a per-claim change can touch. */
export function claimIndex(claims) {
  const byActivity = new Map(), byField = new Map();
  for (const c of claims) {
    byActivity.set(c.activity.id, c);
    if (!byField.has(c.field.id)) byField.set(c.field.id, []);
    byField.get(c.field.id).push(c);
  }
  return {byActivity, byField};
}
function claimsFor(change, claims, index) {
  if (GLOBAL_TYPES.has(change.type)) return claims;
  if (change.type === 'field') return index.byField.get(change.field_id) || [];
  const c = index.byActivity.get(change.activity_id);
  return c ? [c] : [];
}
/**
 * Method C. `scoped: false` calls analyzeImpact over every Claim for every change, as the market
 * did in P81/P82. `scoped: true` passes only the Claims a per-claim change can touch (field and
 * activity ids are per Claim in the synthetic data; this is checked against the full call). The
 * scoped form is an optimisation granted to C so that C is not slowed down by its call pattern.
 * withdraw/add are not supported by analyzeImpact; they fall back to the named Claim (STOP).
 */
export function methodC(G, claims, changes, {scoped, index = null}) {
  const out = new Map();
  const mark = (id, v) => { const prev = out.get(id); if (!prev || (prev === 'POTENTIAL' && v === 'REVERIFY')) out.set(id, v); };
  let unsupported = 0;
  for (const ch of changes) {
    if (ch.type === 'evidence_withdraw' || ch.type === 'evidence_add') { unsupported++; mark(ch.activity_id, 'REVERIFY'); continue; }
    const subset = scoped ? claimsFor(ch, claims, index) : claims;
    if (!subset.length) continue;
    for (const row of G.analyzeImpact(subset, ch).claims) if (row.potentially_affected) mark(row.claim_id, row.requires_reverification ? 'REVERIFY' : 'POTENTIAL');
  }
  return {rows: out, unsupported};
}

// ------------------------------------------------------------------------------- decisions
export const decisionsA = ids => new Map(ids.map(id => [id, 'STOP']));
/** B after its window: exact by construction (it is the same recompilation as the ground truth). UNKNOWN stops. */
export const decisionsBFinal = labels => new Map(labels.map(l => [l.claim_id, l.label === 'SEMANTIC' || l.label === 'UNKNOWN' ? 'STOP' : l.label === 'PROVENANCE' ? 'FOLLOW_UP' : 'CONTINUE']));
export const decisionsC = (ids, rows) => new Map(ids.map(id => [id, rows.has(id) ? 'STOP' : 'CONTINUE']));
/** D as classified by NaFT (before the market's fail-safe policy). An unknown class stops. */
export const decisionsDEngine = (ids, rows) => new Map(ids.map(id => {
  const r = rows.get(id);
  return [id, !r || r.classification === 'NO_OP' ? 'CONTINUE' : r.classification === 'PROVENANCE_ONLY' ? 'FOLLOW_UP' : 'STOP'];
}));

/**
 * The node-level event the relay would deliver for these D rows (same shape as
 * scripts/research/naft-node-delta-export.mjs, without paths). More than 100 changes exceed the
 * event schema's change_hashes limit; a relay splits such a batch into several events, whose STOP
 * union equals the merged decision here because a STOP in any event suspends the asset.
 */
export function nodeDeltaEvent({commit, eventId, sequence, changes, d, claims, basePackages}) {
  const type = {methodology: 'METHODOLOGY_CHANGED', parameter: 'PARAMETER_CHANGED', field: 'FIELD_IDENTITY_CHANGED', activity: 'ACTIVITY_CHANGED', evidence: 'EVIDENCE_UPDATED', evidence_add: 'EVIDENCE_UPDATED', evidence_withdraw: 'EVIDENCE_REVOKED'};
  const types = [...new Set(changes.map(c => type[c.type]))];
  const rows = [...d.rows.values()].sort((a, b) => a.claim_id < b.claim_id ? -1 : 1).map(r => ({claim_id: r.claim_id, classification: r.classification,
    previous_package_hash: basePackages.get(r.claim_id) || null, successor_package_hash: null, status_before: r.status_before || null, status_after: r.status_after || null,
    human_decisions_stale: r.classification !== 'NO_OP', changed_leaves: (r.changed_leaves || []).slice(0, 500), removed_nodes: (r.removed_nodes || []).slice(0, 500), added_nodes: (r.added_nodes || []).slice(0, 500),
    cutoff_nodes: (r.cutoff_nodes || []).length, recomputed_nodes: (r.recomputed_nodes || []).length}));
  const hashes = d.deltas.map(x => x.change_hash);
  return {schema: 'naft-node-delta-event/1', event_id: eventId, source: SOURCE, sequence,
    type: types.length === 1 ? types[0] : changes.some(c => c.type === 'evidence_withdraw') ? 'EVIDENCE_REVOKED' : 'EVIDENCE_UPDATED',
    reason: 'P84 experiment batch of ' + changes.length + ' change(s)', change: {type: 'batch', count: changes.length},
    analysis: {method: 'eiApplyChange', engine_version: 'naft-ei-engine-1', source_commit: commit, change_hashes: hashes.slice(0, 100), complete: true,
      covered_claim_ids: claims.map(c => c.activity.id).sort(), base_packages: [...basePackages].sort((p, q) => p[0] < q[0] ? -1 : 1), untouched_policy: 'NOT_REACHABLE_FROM_CHANGED_LEAVES', claims: rows},
    split_required: hashes.length > 100};
}
/** D through the market control engine (fail-safe escalations included); market universe only. */
export function decisionsDPolicy(event, assets) {
  const decision = decideNodeDelta(event, {sequenceKind: 'IN_ORDER', lookups: {sourceAssets: () => assets}, policy: CONTROL_POLICY});
  const reasons = {};
  for (const a of decision.assets) for (const r of a.reasons) reasons[r] = (reasons[r] || 0) + 1;
  return {decisions: new Map(decision.assets.map(a => [a.claim_id, a.decision])), reasons, global_halt: decision.global_halt, decision_hash: decision.decision_hash};
}

// ------------------------------------------------------------------------------- metrics
const r6 = x => x === null ? null : Math.round(x * 1e6) / 1e6;
/**
 * Confusion against a label key ('label' or 'strict'). "Stop needed" = SEMANTIC. "Impact" = any
 * package change (PROVENANCE or SEMANTIC). UNKNOWN is counted separately and excluded from the
 * four cells; a safe method stops it.
 */
export function confusion(decisions, labels, {key = 'label', universe = null} = {}) {
  const m = {n: 0, stops: 0, follow_ups: 0, continues: 0, tp: 0, fp: 0, fn: 0, tn: 0, impact: 0, impact_covered: 0, unrelated: 0, unrelated_continued: 0, unknown: 0, unknown_stopped: 0};
  for (const l of labels) {
    if (universe && !universe.has(l.claim_id)) continue;
    const d = decisions.get(l.claim_id) || 'CONTINUE', lab = l[key];
    m.n++; if (d === 'STOP') m.stops++; else if (d === 'FOLLOW_UP') m.follow_ups++; else m.continues++;
    if (lab === 'UNKNOWN') { m.unknown++; if (d === 'STOP') m.unknown_stopped++; continue; }
    const need = lab === 'SEMANTIC', stop = d === 'STOP';
    if (need && stop) m.tp++; else if (need) m.fn++; else if (stop) m.fp++; else m.tn++;
    if (lab !== 'NONE') { m.impact++; if (d !== 'CONTINUE') m.impact_covered++; } else { m.unrelated++; if (d === 'CONTINUE') m.unrelated_continued++; }
  }
  return Object.assign(m, {precision: r6(m.tp + m.fp ? m.tp / (m.tp + m.fp) : null), recall: r6(m.tp + m.fn ? m.tp / (m.tp + m.fn) : null),
    over_stop_rate: r6(m.fp + m.tn ? m.fp / (m.fp + m.tn) : null), miss_rate: r6(m.tp + m.fn ? m.fn / (m.tp + m.fn) : null),
    impact_missed: m.impact - m.impact_covered, unrelated_continuation_rate: r6(m.unrelated ? m.unrelated_continued / m.unrelated : null)});
}
/** One character per Claim (sorted by id) so that an independent oracle can recount every metric. */
export const encodeDecisions = (ids, decisions) => ids.map(id => CODE[decisions.get(id) || 'CONTINUE']).join('');
export const encodeLabels = (labels, key) => labels.map(l => LABEL_CODE[l[key]]).join('');

/** Synthetic listed notional per asset, in yen (integer). Not market data. */
export function assetNotionals(ids, seed = 84) {
  const rnd = prng(seed);
  return new Map(ids.map(id => { const qty = 10 + Math.floor(rnd() * 51), price = 1000 + 100 * Math.floor(rnd() * 21); return [id, {quantity: qty, price_jpy: price, notional_jpy: BigInt(qty * price)}]; }));
}
export function frozenNotional(decisions, notionals) {
  let sum = 0n; for (const [id, d] of decisions) if (d === 'STOP' && notionals.has(id)) sum += notionals.get(id).notional_jpy;
  return sum.toString();
}

export function stats(samples) {
  if (!samples.length) return null;
  const s = samples.slice().sort((a, b) => a - b), q = p => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return {n: s.length, min_ms: r6(s[0]), p50_ms: r6(q(0.5)), p95_ms: r6(q(0.95)), p99_ms: r6(q(0.99)), max_ms: r6(s[s.length - 1]), mean_ms: r6(s.reduce((a, b) => a + b, 0) / s.length),
    note: s.length < 20 ? 'fewer than 20 samples: p95/p99 are close to the maximum and are not tail estimates' : undefined};
}
export function timeIt(fn, repeat) {
  const samples = []; let value;
  for (let i = 0; i < repeat; i++) { const t = process.hrtime.bigint(); value = fn(); samples.push(Number(process.hrtime.bigint() - t) / 1e6); }
  return {value, samples, median_ms: r6(samples.slice().sort((a, b) => a - b)[Math.floor((samples.length - 1) / 2)])};
}
