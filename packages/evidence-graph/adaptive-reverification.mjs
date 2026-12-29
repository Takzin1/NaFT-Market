/**
 * Re-verification methods compared in PROJECT VERITAS Gate E (docs/veritas/BENCHMARK_REPORT.md).
 *
 * An item is one activity record with its quantification result and the integrity of its evidence. After
 * a batch of changes every method gives one decision per item that changed:
 *   HOLD       the status, quantity, range or evidence integrity changed: a person reviews the item;
 *   FOLLOW_UP  only the result hash changed (provenance): the verification needs a new attestation;
 *   (none)     nothing the item depends on changed.
 * These are the market's rules (packages/risk-engine/risk.mjs: SEMANTIC_CHANGE stops, PROVENANCE_ONLY
 * follows up). A decision is a review signal; nothing here edits a verification, a credit or a trade, and no
 * estimate becomes a market quantity.
 *
 *   A  FullRecompute       recomputes every item after every batch and compares; the oracle of the benchmark
 *   B  StaticDependency    recomputes the items that read a changed input (reverse index) and holds all of
 *                          them, as a system that knows the dependencies but not whether a value changed
 *   C  SemanticDag         the node-level differential of the evidence DAG (carbon-dag.mjs), with early cutoff
 *   D  AdaptiveReverifier  inside the static scope, recomputes only items whose input key changed; when its
 *                          cost model says a full pass is cheaper (the key work of a scope close to every
 *                          item costs more than it saves), recomputes every item without keys instead
 *
 * A and C are separate implementations of the same rules (activity level and node level); the benchmark and
 * the tests compare their decisions on every batch. Pure: no I/O and no clock (the benchmark calibrates D's
 * cost model and passes it in).
 */
import {hashObject} from '../shared/canonical.mjs';
import {fail} from '../shared/errors.mjs';
import {checkActivity, quantify} from '../quantification-engine/quantify.mjs';
import {buildCarbonDag} from './carbon-dag.mjs';

export const DECISIONS = Object.freeze(['HOLD', 'FOLLOW_UP']);
export const METHODS = Object.freeze({A: 'FULL_RECOMPUTE', B: 'STATIC_DEPENDENCY', C: 'SEMANTIC_DAG', D: 'ADAPTIVE'});
/** Research defaults; the benchmark replaces them with values it measures. */
export const DEFAULT_COST_MODEL = Object.freeze({overhead_ms: 0, key_ms: 0.01, recompute_ms: 0.1, full_item_ms: 0.1});
/** The DAG takes at most this many changes in one apply(); larger batches are split between items. */
export const DAG_MAX_CHANGES = 100000;
export const BOUNDARY = 'Review signals over synthetic records. A HOLD asks a person to review the item; nothing here edits a verification, a credit or a trade.';

const mkey = m => m.methodology_id + '@' + m.methodology_version;
const add = (map, k, v) => { let s = map.get(k); if (!s) map.set(k, s = new Set()); s.add(v); };

/** Records, evidence documents and, optionally, the reverse indexes, kept the way the DAG keeps them. */
export class ItemStore {
  constructor(program, {index = true} = {}) {
    this.registry = program.registry;
    this.indexed = index;
    this.records = new Map();
    this.docs = new Map();
    this.byEvidence = new Map();
    this.byMethodology = new Map();
    for (const d of program.evidence) this.docs.set(d.evidence_id, {doc: d, sha256: hashObject(d), revoked: false});
    for (const id of program.revoked || []) this.docs.set(id, {...this.docs.get(id), revoked: true});
    for (const a of program.activities) { this.records.set(a.activity_id, a); if (index) this.link(a.activity_id, null, a); }
  }
  link(aid, prev, next) {
    if (prev) {
      for (const e of prev.evidence) this.byEvidence.get(e.evidence_id)?.delete(aid);
      this.byMethodology.get(mkey(prev.methodology))?.delete(aid);
    }
    for (const e of next.evidence) add(this.byEvidence, e.evidence_id, aid);
    add(this.byMethodology, mkey(next.methodology), aid);
  }
  setRecord(aid, rec) { const prev = this.records.get(aid); checkActivity(rec); this.records.set(aid, rec); if (this.indexed) this.link(aid, prev, rec); }
  /** Applies the changes (the DAG's four kinds, with its rules) and returns the items that read a changed input. */
  apply(changes) {
    if (!Array.isArray(changes) || !changes.length) fail('REVERIFY_CHANGES_INVALID', 400);
    const scope = new Set(), touched = [];
    for (const ch of changes) {
      if (ch?.kind === 'EVIDENCE_UPDATE') {
        if (!ch.document || ch.document.evidence_id !== ch.evidence_id) fail('REVERIFY_EVIDENCE_UPDATE_INVALID', 400);
        this.docs.set(ch.evidence_id, {doc: ch.document, sha256: hashObject(ch.document), revoked: false});
        touched.push(ch.evidence_id);
      } else if (ch?.kind === 'EVIDENCE_REVOKE') {
        const prev = this.docs.get(ch.evidence_id);
        if (!prev || prev.revoked) fail('REVERIFY_EVIDENCE_REVOKE_INVALID:' + ch.evidence_id, 409);
        this.docs.set(ch.evidence_id, {...prev, revoked: true});
        touched.push(ch.evidence_id);
      } else if (ch?.kind === 'ACTIVITY_UPDATE') {
        this.setRecord(ch.activity.activity_id, ch.activity);
        scope.add(ch.activity.activity_id);
      } else if (ch?.kind === 'METHODOLOGY_MIGRATION') {
        const {from, to} = ch, supplements = ch.supplements || {};
        if (!from || !to || !this.registry.get(to.methodology_id, to.methodology_version) || from.methodology_id !== to.methodology_id) fail('REVERIFY_MIGRATION_INVALID', 400);
        const ids = this.indexed ? [...(this.byMethodology.get(mkey(from)) || [])] : [...this.records.values()].filter(r => mkey(r.methodology) === mkey(from)).map(r => r.activity_id);
        const known = new Set(ids);
        for (const aid of Object.keys(supplements)) if (!known.has(aid)) fail('REVERIFY_MIGRATION_SUPPLEMENT_UNKNOWN:' + aid, 400);
        for (const aid of ids.sort()) {
          const rec = this.records.get(aid);
          this.setRecord(aid, {...rec, methodology: {methodology_id: to.methodology_id, methodology_version: to.methodology_version}, inputs: {...rec.inputs, ...(supplements[aid] || {})}});
          scope.add(aid);
        }
      } else fail('REVERIFY_CHANGE_KIND_UNKNOWN', 400);
    }
    if (this.indexed) for (const eid of touched) for (const aid of this.byEvidence.get(eid) || []) scope.add(aid);
    return scope;
  }
  /** The item as the DAG computes it: quantify() over the evidence that is present, and the integrity check. */
  state(aid) { return itemState(this.registry, this.records.get(aid), this.docs); }
}

/** Activity-level computation of one item; equals the DAG's res: and int: nodes (checked by the tests). */
export function itemState(registry, rec, docs) {
  const evidence = [];
  let intact = true;
  for (const e of rec.evidence) {
    const d = docs.get(e.evidence_id);
    if (!d || d.revoked) { intact = false; continue; }
    evidence.push({evidence_id: e.evidence_id, type: d.doc.type, sha256: d.sha256});
    if (d.sha256 !== e.sha256 || d.doc.type !== e.type) intact = false;
  }
  const r = quantify(registry, rec.methodology, {activity_id: rec.activity_id, methodology: rec.methodology, inputs: rec.inputs, monitoring: rec.monitoring, evidence});
  return {status: r.status, quantity: r.quantity ? r.quantity.exact : null, range: r.range ? JSON.stringify(r.range) : null, result_hash: r.result_hash, integrity: intact ? 'INTACT' : 'MISMATCH'};
}
/** The market's rule for one item: HOLD, FOLLOW_UP or null. */
export function classify(before, after) {
  if (!before || before.status !== after.status || before.quantity !== after.quantity || before.range !== after.range || before.integrity !== after.integrity) return 'HOLD';
  return before.result_hash !== after.result_hash ? 'FOLLOW_UP' : null;
}

class ActivityMethod {
  constructor(program, index) {
    this.store = new ItemStore(program, {index});
    this.results = new Map();
    for (const aid of this.store.records.keys()) this.results.set(aid, this.store.state(aid));
  }
  get size() { return this.results.size; }
  resultHash(aid) { return this.results.get(aid)?.result_hash ?? null; }
  integrity(aid) { return this.results.get(aid)?.integrity ?? null; }
  recompute(aid, decisions) {
    const s = this.store.state(aid), c = classify(this.results.get(aid), s);
    this.results.set(aid, s);
    if (c) decisions.set(aid, c);
  }
}

/** A: every item after every batch. */
export class FullRecompute extends ActivityMethod {
  constructor(program) { super(program, false); this.method = METHODS.A; }
  process(changes) {
    this.store.apply(changes);
    const decisions = new Map();
    for (const aid of this.store.records.keys()) this.recompute(aid, decisions);
    return {decisions, targets: {items_checked: this.size, items_recomputed: this.size}};
  }
}

/** B: the items that read a changed input are recomputed and all held. */
export class StaticDependency extends ActivityMethod {
  constructor(program) { super(program, true); this.method = METHODS.B; }
  process(changes) {
    const scope = this.store.apply(changes), decisions = new Map();
    for (const aid of scope) { this.results.set(aid, this.store.state(aid)); decisions.set(aid, 'HOLD'); }
    return {decisions, targets: {items_checked: scope.size, items_recomputed: scope.size}};
  }
}

/** C: the evidence DAG. Batches above DAG_MAX_CHANGES are split between items, so each item is decided against its state before the batch. */
export class SemanticDag {
  constructor(program, {maxChanges = DAG_MAX_CHANGES} = {}) { this.dag = buildCarbonDag(program); this.method = METHODS.C; this.maxChanges = Math.min(maxChanges, DAG_MAX_CHANGES); }
  get size() { return this.dag.records.size; }
  resultHash(aid) { return this.dag.result(aid)?.result_hash ?? null; }
  integrity(aid) { return this.dag.value('int:' + aid)?.status ?? null; }
  itemOf(ch) {
    if (ch.kind === 'ACTIVITY_UPDATE') return ch.activity.activity_id;
    if (ch.kind === 'EVIDENCE_UPDATE') return ch.document.activity_id ?? ch.evidence_id;
    if (ch.kind === 'EVIDENCE_REVOKE') return this.dag.docs.get(ch.evidence_id)?.doc.activity_id ?? ch.evidence_id;
    return null;
  }
  /**
   * Splits a large batch so that all changes of one item stay in one part (in their order). Splitting is
   * refused when an item's decision could depend on another part: a migration in the batch, or evidence that
   * more than one item declares.
   */
  chunks(changes) {
    if (changes.length <= this.maxChanges) return [changes];
    const groups = new Map();
    for (const ch of changes) {
      const item = this.itemOf(ch);
      if (item === null) fail('REVERIFY_MIGRATION_IN_SPLIT_BATCH', 400);
      if (ch.kind !== 'ACTIVITY_UPDATE' && (this.dag.byEvidence.get(ch.evidence_id)?.size || 0) > 1) fail('REVERIFY_SHARED_EVIDENCE_IN_SPLIT_BATCH:' + ch.evidence_id, 400);
      let g = groups.get(item);
      if (!g) groups.set(item, g = []);
      g.push(ch);
    }
    const out = [];
    let cur = [];
    for (const g of groups.values()) {
      if (g.length > this.maxChanges) fail('REVERIFY_ITEM_CHANGES_ABOVE_DAG_LIMIT', 400);
      if (cur.length + g.length > this.maxChanges) { out.push(cur); cur = []; }
      cur.push(...g);
    }
    if (cur.length) out.push(cur);
    return out;
  }
  process(changes) {
    const decisions = new Map(), targets = {items_checked: 0, items_recomputed: 0, nodes_checked: 0, nodes_recomputed: 0, chunks: 0};
    for (const part of this.chunks(changes)) {
      const rep = this.dag.apply(part);
      targets.chunks++;
      targets.items_checked += rep.activities;
      targets.nodes_checked += rep.checked;
      targets.nodes_recomputed += rep.recomputed;
      for (const r of rep.results) {
        if (r.change !== 'UNCHANGED') targets.items_recomputed++;
        if (r.change === 'SEMANTIC') decisions.set(r.activity_id, 'HOLD');
        else if (r.change === 'PROVENANCE') decisions.set(r.activity_id, 'FOLLOW_UP');
      }
      for (const i of rep.integrity) decisions.set(i.activity_id, 'HOLD');
    }
    return {decisions, targets};
  }
}

/** D: key check inside the static scope, or a full pass when the cost model predicts it is cheaper. */
export class AdaptiveReverifier extends ActivityMethod {
  constructor(program, {costModel = DEFAULT_COST_MODEL} = {}) {
    super(program, true);
    this.method = METHODS.D;
    this.cost = {...DEFAULT_COST_MODEL, ...costModel};
    this.recordHash = new WeakMap();
    this.keys = new Map();
    for (const aid of this.store.records.keys()) this.keys.set(aid, this.keyOf(aid));
  }
  /** Everything an item's state reads: its record, the presence, revocation and bytes of its evidence, and the methodology pack. */
  keyOf(aid) {
    const rec = this.store.records.get(aid);
    let h = this.recordHash.get(rec);
    if (!h) this.recordHash.set(rec, h = hashObject(rec));
    let ev = '';
    for (const e of rec.evidence) { const d = this.store.docs.get(e.evidence_id); ev += (!d ? 'A' : d.revoked ? 'R' + d.sha256 : 'P' + d.sha256) + ','; }
    const entry = this.store.registry.get(rec.methodology.methodology_id, rec.methodology.methodology_version);
    return h + '|' + ev + '|' + (entry ? entry.pack_hash : 'none');
  }
  /** The path the cost model picks for a scope of k items out of n. */
  choose(k, n = this.size) {
    const scoped = this.cost.overhead_ms + k * (this.cost.key_ms + this.cost.recompute_ms), full = n * this.cost.full_item_ms;
    return {path: scoped <= full ? 'SCOPED' : 'FULL', estimate_scoped_ms: Number(scoped.toFixed(3)), estimate_full_ms: Number(full.toFixed(3))};
  }
  process(changes, {force} = {}) {
    const scope = this.store.apply(changes), decisions = new Map(), choice = this.choose(scope.size);
    const path = force || choice.path;
    let recomputed = 0;
    if (path === 'SCOPED') {
      for (const aid of scope) {
        const k = this.keyOf(aid);
        if (k === this.keys.get(aid)) continue;
        this.keys.set(aid, k);
        this.recompute(aid, decisions);
        recomputed++;
      }
      return {decisions, targets: {items_checked: scope.size, items_recomputed: recomputed}, path, choice};
    }
    // The full pass skips the key work: only items in the scope can have a new key, so their keys are dropped
    // and the next scoped batch that reaches them recomputes them. Every other key stays valid.
    for (const aid of scope) this.keys.delete(aid);
    for (const aid of this.store.records.keys()) this.recompute(aid, decisions);
    return {decisions, targets: {items_checked: this.size, items_recomputed: this.size}, path, choice};
  }
}

/** Decisions of a method against the oracle's: holds it adds, holds it misses, follow-ups that differ. */
export function compareDecisions(oracle, other) {
  let falseHolds = 0, misses = 0, followUpDiffer = 0;
  for (const [aid, d] of other) {
    if (d === 'HOLD' && oracle.get(aid) !== 'HOLD') falseHolds++;
    if (d === 'FOLLOW_UP' && oracle.get(aid) !== 'FOLLOW_UP') followUpDiffer++;
  }
  for (const [aid, d] of oracle) {
    if (d === 'HOLD' && other.get(aid) !== 'HOLD') misses++;
    if (d === 'FOLLOW_UP' && other.get(aid) !== 'FOLLOW_UP' && other.get(aid) !== 'HOLD') followUpDiffer++;
  }
  return {false_holds: falseHolds, misses, follow_up_differ: followUpDiffer};
}
/** Items whose result hash or integrity differs between two methods (state check after a batch). */
export function stateDiffers(a, b, ids) {
  let n = 0;
  for (const aid of ids) if (a.resultHash(aid) !== b.resultHash(aid) || a.integrity(aid) !== b.integrity(aid)) n++;
  return n;
}
