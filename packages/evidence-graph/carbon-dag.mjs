/**
 * Evidence dependency graph (DAG) for dMRV quantification, with differential re-verification.
 *
 * The graph holds one node per piece of evidence, activity record, methodology version, parameter,
 * quantification step, quantification result, verification, credit record and trade record. A node's
 * value is computed from the values of the nodes in its slots by the same step functions that
 * quantify() uses (packages/quantification-engine/quantify.mjs), so a result node equals quantify() of
 * the same activity, byte for byte.
 *
 * Each node keeps a key: SHA-256 over its id, the hash of its definition (the part of the methodology
 * pack it reads) and the value hashes of its slots. When evidence, an activity record or the methodology
 * version of some activities changes, apply() works in two levels:
 *   1. scope: the reverse indexes give the activities and nodes that can be affected; nothing else is read;
 *   2. cutoff: inside that scope a node is recomputed only when its key changed, and its dependents are
 *      visited only when its value hash changed.
 * The state after apply() is the state a full rebuild of the changed program gives (digest() is equal);
 * the tests check this on every change kind.
 *
 * Boundaries. Values are research estimates and internal check results. A STALE verification or a flagged
 * credit is a signal for a human reviewer: the graph never edits a verification, a credit's declared
 * quantity or a trade, and it never turns an estimate into a market quantity. A matching hash proves byte
 * equality with the pinned value only, not the authenticity of an observation.
 */
import crypto from 'node:crypto';
import {hashObject, HEX64} from '../shared/canonical.mjs';
import {fail} from '../shared/errors.mjs';
import {rat, cmp, parseRational, toFraction} from '../shared/rational.mjs';
import {checkActivity, composeResult, inputStep, monitoringStep, evidenceStep, gateStep, conditionStep, formulaEnv} from '../quantification-engine/quantify.mjs';
import {evaluateExpression, expressionHash} from '../quantification-engine/formula.mjs';

export const DAG_SCHEMA = 'nftm-carbon-dag/1';
export const REPORT_SCHEMA = 'nftm-reverification-report/1';
/** Node types. The first eight are the ones of the research plan; INPUT, CHECK, CONDITION and CALCULATION are the steps between them. */
export const NODE_TYPES = Object.freeze(['RAW_EVIDENCE', 'ACTIVITY_RECORD', 'EMISSION_FACTOR', 'METHODOLOGY', 'CALCULATION_RESULT', 'VERIFICATION_RESULT', 'CREDIT', 'TRADE_RECORD',
  'PARAMETER', 'INPUT', 'CHECK', 'CONDITION', 'CALCULATION']);
export const EDGE_TYPES = Object.freeze(['derived_from', 'depends_on', 'verified_by', 'supersedes', 'references']);
export const CHANGE_KINDS = Object.freeze(['EVIDENCE_UPDATE', 'EVIDENCE_REVOKE', 'ACTIVITY_UPDATE', 'METHODOLOGY_MIGRATION']);
/** How a re-verified result changed: not at all, only in its provenance (hashes, pack), or in status, quantity or range. */
export const RESULT_CHANGES = Object.freeze(['UNCHANGED', 'PROVENANCE', 'SEMANTIC']);
export const DAG_BOUNDARY = 'Internal re-verification state over synthetic records. A STALE verification or a flagged credit is a review signal; nothing here edits a verification, a credit or a trade, and no estimate becomes a market quantity.';

const VER_ID = /^VER-[A-Z0-9-]{1,60}$/, CRD_ID = /^CRD-[A-Z0-9-]{1,60}$/, TRD_ID = /^TRD-[A-Z0-9-]{1,60}$/, EVD_ID = /^EVD-[A-Z0-9-]{1,60}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/, NAME = /^[a-z][a-z0-9_]{0,63}$/;
const LEVEL = Object.freeze({act: 0, ev: 0, mth: 0, par: 1, in: 1, mon: 1, evt: 1, int: 1, early: 2, cond: 3, gate: 4, calc: 5, ver: 2000, crd: 2001, trd: 2002});
const MAX_FORMULAS = 1000;
const TYPE_OF = Object.freeze({act: 'ACTIVITY_RECORD', ev: 'RAW_EVIDENCE', mth: 'METHODOLOGY', in: 'INPUT', mon: 'CHECK', evt: 'CHECK', int: 'CHECK', early: 'CHECK', cond: 'CONDITION', gate: 'CHECK', calc: 'CALCULATION',
  res: 'CALCULATION_RESULT', ver: 'VERIFICATION_RESULT', crd: 'CREDIT', trd: 'TRADE_RECORD'});
/**
 * Edge type of a slot, read from the dependent to the dependency, except verified_by, which is read from
 * the result to its verification. supersedes (new methodology version to old) is informational: it is
 * not a slot, so a new version never re-verifies results that still use the old one.
 */
function edgeType(dependent, dependency) {
  if (dependent === 'ver') return 'verified_by';
  if (dependent === 'crd' || dependent === 'trd' || dependent === 'par' || dependency === 'mth') return 'references';
  if (dependency === 'act' || dependency === 'ev' || dependency === 'calc') return 'derived_from';
  return 'depends_on';
}

const mkey = (id, version) => id + '@' + version;
const sortStr = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function project(v) {
  if (v === null || typeof v !== 'object') return v;
  if (typeof v.n === 'bigint') return 'rat:' + toFraction(v);
  if (Array.isArray(v)) return v.map(project);
  const o = {};
  for (const k of Object.keys(v)) o[k] = project(v[k]);
  return o;
}
// One-shot SHA-256 (crypto.hash exists from Node 21.7; createHash otherwise).
const sha256 = typeof crypto.hash === 'function' ? s => crypto.hash('sha256', s) : s => crypto.createHash('sha256').update(s).digest('hex');
const rs = v => v === null ? '-' : typeof v === 'object' ? 'r' + toFraction(v) : typeof v + ':' + String(v);
/**
 * The value hash of a node. Small values are encoded directly (a prefix per kind keeps the encodings apart);
 * a result uses its result_hash; the other values are hashed as canonical JSON.
 */
function valueHash(kind, v, n, dag) {
  switch (kind) {
    case 'res': return v.result_hash;
    case 'act': return dag.recordHash.get(n.scope);
    case 'ev': return 'ev|' + v.state + '|' + v.type + '|' + v.sha256;
    case 'par': case 'calc': return kind + '|' + rs(v);
    case 'in': return 'in|' + v.state + '|' + rs(v.value);
    case 'mon': return 'mon|' + v.state + '|' + v.days;
    case 'evt': return 'evt|' + v.join(',');
    case 'cond': return 'cond|' + v;
    case 'early': case 'gate': return kind + '|' + v.status + '|' + v.reasons.join(',');
    default: return hashObject(project(v));
  }
}

/** Builds the graph of a program and evaluates every node (the full computation). */
export function buildCarbonDag(program) { return new CarbonDag(program); }

export class CarbonDag {
  constructor({registry, activities, evidence, revoked = [], verifications = [], credits = [], trades = []}) {
    if (!registry || typeof registry.get !== 'function') fail('DAG_REGISTRY_REQUIRED', 400);
    this.registry = registry;
    this.nodes = new Map();          // id -> node
    this.dependents = new Map();     // dependency id -> Set of dependent ids (the reverse index)
    this.records = new Map();        // activity id -> current activity record
    this.recordHash = new Map();     // activity id -> hash of the current record
    this.docs = new Map();           // evidence id -> {doc, sha256, revoked}
    this.byEvidence = new Map();     // evidence id -> Set of activity ids that declare it
    this.byMethodology = new Map();  // methodology key -> Set of activity ids
    this.activityNodes = new Map();  // activity id -> node ids of its activity-scoped nodes
    this.verifications = new Map(); this.credits = new Map(); this.trades = new Map();
    this.verByActivity = new Map(); this.crdByActivity = new Map(); this.trdByCredit = new Map();
    this.history = [];               // record versions replaced by apply(); never rewritten
    this.defCache = new Map();
    for (const d of evidence) this.putDoc(d, false);
    for (const id of revoked) { const d = this.docs.get(id); if (!d) fail('DAG_REVOKED_UNKNOWN:' + id, 400); this.docs.set(id, Object.freeze({...d, revoked: true})); }
    for (const a of activities) {
      checkActivity(a);
      if (this.records.has(a.activity_id)) fail('DAG_DUPLICATE_ACTIVITY:' + a.activity_id, 400);
      this.setRecord(a.activity_id, freezeRecord(a));
    }
    for (const v of verifications) this.addVerification(v);
    for (const c of credits) this.addCredit(c);
    for (const t of trades) this.addTrade(t);
    // Structure, then one evaluation pass in level order.
    const all = [];
    for (const e of this.registry.list()) for (const n of this.methodologyNodes(e.methodology_id, e.methodology_version)) all.push(this.insert(n));
    const evidenceIds = new Set(this.docs.keys());
    for (const a of this.records.values()) for (const e of a.evidence) evidenceIds.add(e.evidence_id);
    for (const id of [...evidenceIds].sort()) all.push(this.insert(this.evidenceNode(id)));
    for (const aid of [...this.records.keys()].sort()) { this.index(aid, null, this.records.get(aid)); for (const n of this.buildActivity(aid)) all.push(this.insert(n)); }
    for (const v of this.verifications.values()) all.push(this.insert(this.verificationNode(v)));
    for (const c of this.credits.values()) all.push(this.insert(this.creditNode(c)));
    for (const t of this.trades.values()) all.push(this.insert(this.tradeNode(t)));
    all.sort((x, y) => x.level - y.level);
    for (const n of all) this.compute(n);
    this.stats = {nodes: all.length, recomputed: all.length};
  }

  // ------------------------------------------------------------------ program records
  setRecord(aid, rec) { this.records.set(aid, rec); this.recordHash.set(aid, hashObject(rec)); }
  putDoc(d, replace) {
    if (!d || !EVD_ID.test(d.evidence_id || '') || !NAME.test(d.type || '')) fail('DAG_EVIDENCE_INVALID', 400);
    if (!replace && this.docs.has(d.evidence_id)) fail('DAG_DUPLICATE_EVIDENCE:' + d.evidence_id, 400);
    const doc = structuredClone(d);
    this.docs.set(d.evidence_id, Object.freeze({doc, sha256: hashObject(doc), revoked: false}));
  }
  addVerification(v) {
    if (!v || !VER_ID.test(v.verification_id || '') || !this.records.has(v.activity_id) || !HEX64.test(v.attested_result_hash || '') || typeof v.verifier !== 'string' || !DATE.test(v.attested_on || '')) fail('DAG_VERIFICATION_INVALID', 400);
    if (this.verifications.has(v.verification_id)) fail('DAG_DUPLICATE_VERIFICATION:' + v.verification_id, 400);
    this.verifications.set(v.verification_id, Object.freeze({...v}));
    addTo(this.verByActivity, v.activity_id, v.verification_id);
  }
  addCredit(c) {
    const v = c && this.verifications.get(c.verification_id);
    if (!c || !CRD_ID.test(c.credit_id || '') || !v || v.activity_id !== c.activity_id || !HEX64.test(c.issued_against_result_hash || '') || typeof c.unit !== 'string') fail('DAG_CREDIT_INVALID', 400);
    parseRational(c.declared_quantity, 'DAG_CREDIT_QUANTITY_INVALID');
    if (this.credits.has(c.credit_id)) fail('DAG_DUPLICATE_CREDIT:' + c.credit_id, 400);
    this.credits.set(c.credit_id, Object.freeze({...c}));
    addTo(this.crdByActivity, c.activity_id, c.credit_id);
  }
  addTrade(t) {
    if (!t || !TRD_ID.test(t.trade_id || '') || !this.credits.has(t.credit_id)) fail('DAG_TRADE_INVALID', 400);
    parseRational(t.quantity, 'DAG_TRADE_QUANTITY_INVALID');
    if (this.trades.has(t.trade_id)) fail('DAG_DUPLICATE_TRADE:' + t.trade_id, 400);
    this.trades.set(t.trade_id, Object.freeze({...t}));
    addTo(this.trdByCredit, t.credit_id, t.trade_id);
  }
  index(aid, before, after) {
    if (before) {
      this.byMethodology.get(mkey(before.methodology.methodology_id, before.methodology.methodology_version))?.delete(aid);
      for (const e of before.evidence) this.byEvidence.get(e.evidence_id)?.delete(aid);
    }
    if (after) {
      const k = mkey(after.methodology.methodology_id, after.methodology.methodology_version);
      if (!this.byMethodology.has(k)) this.byMethodology.set(k, new Set());
      this.byMethodology.get(k).add(aid);
      for (const e of after.evidence) addTo(this.byEvidence, e.evidence_id, aid);
    }
  }

  // ------------------------------------------------------------------ structure
  defHash(scope, part, def) {
    const k = scope + '|' + part;
    let h = this.defCache.get(k);
    if (h === undefined) { h = hashObject(def); this.defCache.set(k, h); }
    return h;
  }
  node(kind, id, scope, ref, defHash, slots, level, extra = {}) {
    return {id, kind, type: TYPE_OF[kind], scope, ref, defHash, slots, level: level ?? LEVEL[kind], key: null, value: undefined, vhash: null, ...extra};
  }
  methodologyNodes(id, version) {
    const entry = this.registry.get(id, version), {pack} = entry, k = mkey(id, version), out = [];
    const prev = pack.supersedes ? mkey(id, pack.supersedes.methodology_version) : null;
    out.push(this.node('mth', 'mth:' + k, null, k, entry.pack_hash, [], 0, {supersedes: prev && this.registry.get(id, pack.supersedes.methodology_version) ? 'mth:' + prev : null}));
    for (const name of Object.keys(pack.parameters).sort()) {
      const d = pack.parameters[name];
      out.push(Object.assign(this.node('par', 'par:' + k + ':' + name, null, name, this.defHash(entry.pack_hash, 'par:' + name, d), [['methodology', 'mth:' + k]]), {type: d.role === 'EMISSION_FACTOR' ? 'EMISSION_FACTOR' : 'PARAMETER', mkey: k}));
    }
    return out;
  }
  evidenceNode(eid) { return this.node('ev', 'ev:' + eid, null, eid, 'evidence', [], 0); }
  /** Activity-scoped nodes in level order. The structure depends on the record and its methodology pack. */
  buildActivity(aid) {
    const rec = this.records.get(aid), ref = rec.methodology, entry = this.registry.get(ref.methodology_id, ref.methodology_version);
    const A = 'act:' + aid, ev = rec.evidence.map(e => ['evidence:' + e.evidence_id, 'ev:' + e.evidence_id]);
    const out = [this.node('act', A, aid, null, 'record', [], 0)];
    out.push(this.node('int', 'int:' + aid, aid, null, 'integrity', [['record', A], ...ev]));
    if (!entry || entry.pack.status !== 'EXECUTABLE') {
      const slots = [['record', A], ...ev];
      if (entry) slots.push(['methodology', 'mth:' + mkey(ref.methodology_id, ref.methodology_version)]);
      out.push(this.node('res', 'res:' + aid, aid, null, entry ? entry.pack_hash : 'unknown:' + mkey(ref.methodology_id, ref.methodology_version), slots, 1));
      return out;
    }
    const {pack, analysis, pack_hash: ph} = entry, k = mkey(ref.methodology_id, ref.methodology_version), P = name => 'par:' + k + ':' + name;
    if (analysis.order.length > MAX_FORMULAS) fail('DAG_TOO_MANY_FORMULAS', 422);
    const names = Object.keys(pack.inputs).sort();
    const inId = n => n === 'monitoring_days' ? 'mon:' + aid : 'in:' + aid + ':' + n;
    for (const n of names) {
      const bound = rec.evidence.filter(e => pack.inputs[n].evidence.includes(e.type)).map(e => ['evidence:' + e.evidence_id, 'ev:' + e.evidence_id]);
      out.push(this.node('in', inId(n), aid, n, this.defHash(ph, 'in:' + n, {def: pack.inputs[n], used: analysis.used_inputs.includes(n)}), [['record', A], ...bound]));
    }
    out.push(this.node('mon', 'mon:' + aid, aid, null, this.defHash(ph, 'mon', pack.monitoring_period), [['record', A]]));
    out.push(this.node('evt', 'evt:' + aid, aid, null, this.defHash(ph, 'evt', pack.evidence_requirements), ev));
    out.push(this.node('early', 'early:' + aid, aid, null, this.defHash(ph, 'early', names), [['record', A], ...names.map(n => ['input:' + n, inId(n)]), ['monitoring', 'mon:' + aid], ['evidence_types', 'evt:' + aid]]));
    for (const c of pack.applicable_conditions) {
      const slots = [['early', 'early:' + aid], ['input:' + c.input, inId(c.input)]];
      if (c.param !== undefined) slots.push(['param:' + c.param, P(c.param)]);
      out.push(this.node('cond', 'cond:' + aid + ':' + c.id, aid, c.id, this.defHash(ph, 'cond:' + c.id, c), slots, undefined, {condition: c}));
    }
    out.push(this.node('gate', 'gate:' + aid, aid, null, this.defHash(ph, 'gate', pack.applicable_conditions.map(c => c.id)),
      [['early', 'early:' + aid], ...pack.applicable_conditions.map(c => ['condition:' + c.id, 'cond:' + aid + ':' + c.id])]));
    analysis.order.forEach((f, i) => {
      const d = analysis.deps[f], slots = [['gate', 'gate:' + aid]];
      for (const n of d.inputs) slots.push(['input:' + n, inId(n)]);
      for (const q of d.params) slots.push(['param:' + q, P(q)]);
      for (const r of d.refs) slots.push(['ref:' + r, 'calc:' + aid + ':' + r]);
      out.push(this.node('calc', 'calc:' + aid + ':' + f, aid, f, this.defHash(ph, 'calc:' + f, expressionHash(pack.formulas[f])), slots, LEVEL.calc + i));
    });
    const slots = [['record', A], ['methodology', 'mth:' + k], ...ev, ...names.map(n => ['input:' + n, inId(n)]), ['monitoring', 'mon:' + aid], ['early', 'early:' + aid],
      ...pack.applicable_conditions.map(c => ['condition:' + c.id, 'cond:' + aid + ':' + c.id]), ['gate', 'gate:' + aid],
      ...analysis.order.map(f => ['formula:' + f, 'calc:' + aid + ':' + f]), ['param:' + pack.uncertainty.relative_half_width_param, P(pack.uncertainty.relative_half_width_param)]];
    out.push(this.node('res', 'res:' + aid, aid, null, ph, slots, LEVEL.calc + analysis.order.length));
    return out;
  }
  verificationNode(v) { return this.node('ver', 'ver:' + v.verification_id, v.activity_id, v.verification_id, 'verification', [['result', 'res:' + v.activity_id]]); }
  creditNode(c) { return this.node('crd', 'crd:' + c.credit_id, c.activity_id, c.credit_id, 'credit', [['result', 'res:' + c.activity_id], ['verification', 'ver:' + c.verification_id]]); }
  tradeNode(t) { return this.node('trd', 'trd:' + t.trade_id, this.credits.get(t.credit_id).activity_id, t.trade_id, 'trade', [['credit', 'crd:' + t.credit_id]]); }
  insert(n) {
    this.nodes.set(n.id, n);
    for (const [, dep] of n.slots) { let s = this.dependents.get(dep); if (!s) this.dependents.set(dep, s = new Set()); s.add(n.id); }
    if (n.scope && n.kind !== 'ver' && n.kind !== 'crd' && n.kind !== 'trd') { let s = this.activityNodes.get(n.scope); if (!s) this.activityNodes.set(n.scope, s = new Set()); s.add(n.id); }
    return n;
  }
  remove(id) {
    const n = this.nodes.get(id);
    if (!n) return;
    for (const [, dep] of n.slots) this.dependents.get(dep)?.delete(id);
    this.nodes.delete(id);
    if (n.scope) this.activityNodes.get(n.scope)?.delete(id);
  }

  // ------------------------------------------------------------------ evaluation
  /** The key also covers the content of source nodes: the record of an activity, the stored state of a piece of evidence. */
  keyOf(n) {
    let s = n.id + '\0' + n.defHash;
    if (n.kind === 'act') s += '\0record=' + this.recordHash.get(n.scope);
    else if (n.kind === 'ev') { const d = this.docs.get(n.ref); s += '\0doc=' + (d ? d.sha256 + (d.revoked ? ':revoked' : '') : 'absent'); }
    for (const [slot, dep] of n.slots) { const d = this.nodes.get(dep); s += '\0' + slot + '=' + (d ? d.vhash : 'ABSENT'); }
    return sha256(s);
  }
  /** Recomputes a node; returns true when its value hash changed. */
  compute(n, key = this.keyOf(n)) {
    n.key = key;
    const value = this.evaluate(n), vh = valueHash(n.kind, value, n, this);
    n.value = value;
    if (vh === n.vhash) return false;
    n.vhash = vh;
    return true;
  }
  val(id) { return this.nodes.get(id).value; }
  effectiveActivity(aid) {
    const rec = this.records.get(aid), evidence = [];
    for (const e of rec.evidence) { const v = this.val('ev:' + e.evidence_id); if (v.state === 'PRESENT') evidence.push({evidence_id: v.evidence_id, type: v.type, sha256: v.sha256}); }
    return {activity_id: rec.activity_id, methodology: rec.methodology, inputs: rec.inputs, monitoring: rec.monitoring, evidence};
  }
  entry(aid) { const m = this.records.get(aid).methodology; return this.registry.get(m.methodology_id, m.methodology_version); }
  evaluate(n) {
    const aid = n.scope;
    switch (n.kind) {
      case 'act': return this.records.get(aid);
      case 'ev': {
        const d = this.docs.get(n.ref);
        if (!d) return {evidence_id: n.ref, state: 'ABSENT', type: null, sha256: null};
        return {evidence_id: n.ref, state: d.revoked ? 'REVOKED' : 'PRESENT', type: d.doc.type, sha256: d.sha256};
      }
      case 'mth': { const [id, version] = n.ref.split('@'), e = this.registry.get(id, version); return {methodology_id: id, methodology_version: version, pack_hash: e.pack_hash, status: e.pack.status, provenance: e.pack.provenance}; }
      case 'par': { const [id, version] = n.mkey.split('@'), d = this.registry.get(id, version).pack.parameters[n.ref]; return d.value === null ? null : parseRational(d.value); }
      case 'int': {
        const rec = this.records.get(aid), out = {hash_mismatch: [], type_mismatch: [], revoked: [], absent: []};
        for (const e of rec.evidence) {
          const v = this.val('ev:' + e.evidence_id);
          if (v.state === 'ABSENT') out.absent.push(e.evidence_id);
          else if (v.state === 'REVOKED') out.revoked.push(e.evidence_id);
          else { if (v.sha256 !== e.sha256) out.hash_mismatch.push(e.evidence_id); if (v.type !== e.type) out.type_mismatch.push(e.evidence_id); }
        }
        for (const k of Object.keys(out)) out[k].sort(sortStr);
        return {status: Object.values(out).some(x => x.length) ? 'MISMATCH' : 'INTACT', ...out};
      }
      case 'in': { const {pack, analysis} = this.entry(aid); return inputStep(pack, analysis, n.ref, this.records.get(aid).inputs[n.ref]); }
      case 'mon': return monitoringStep(this.entry(aid).pack, this.records.get(aid).monitoring);
      case 'evt': return evidenceStep(this.entry(aid).pack, this.effectiveActivity(aid).evidence);
      case 'early': {
        const {pack} = this.entry(aid), rec = this.records.get(aid), inputs = {};
        for (const name of Object.keys(pack.inputs).sort()) inputs[name] = this.val('in:' + aid + ':' + name);
        const undeclared = Object.keys(rec.inputs).filter(x => !Object.hasOwn(pack.inputs, x)).sort();
        return gateStep({inputs, undeclared, monitoring: this.val('mon:' + aid), missing_evidence: this.val('evt:' + aid), conditions: []});
      }
      case 'cond': {
        if (this.val('early:' + aid).status !== 'COMPUTED') return null;
        const c = n.condition;
        const v = c.input === 'monitoring_days' ? rat(BigInt(this.val('mon:' + aid).days)) : this.val('in:' + aid + ':' + c.input).value;
        return conditionStep(this.entry(aid).pack, c, v);
      }
      case 'gate': {
        const early = this.val('early:' + aid);
        if (early.status !== 'COMPUTED') return early;
        // The earlier groups passed, so the gate is decided by the conditions alone (gateStep keeps the order).
        return gateStep({inputs: {}, undeclared: [], monitoring: {state: 'OK'}, missing_evidence: [], conditions: this.conditions(aid)});
      }
      case 'calc': {
        if (this.val('gate:' + aid).status !== 'COMPUTED') return null;
        const {pack, analysis} = this.entry(aid), values = {}, computed = {};
        for (const x of analysis.deps[n.ref].inputs) values[x] = x === 'monitoring_days' ? rat(BigInt(this.val('mon:' + aid).days)) : this.val('in:' + aid + ':' + x).value;
        for (const r of analysis.deps[n.ref].refs) computed[r] = this.val('calc:' + aid + ':' + r);
        return evaluateExpression(pack.formulas[n.ref], formulaEnv(pack, values, computed));
      }
      case 'res': {
        const rec = this.records.get(aid), entry = this.entry(aid), activity = this.effectiveActivity(aid);
        if (!entry || entry.pack.status !== 'EXECUTABLE') return composeResult(rec.methodology, entry, activity, {});
        const {pack, analysis} = entry, inputs = {};
        for (const name of Object.keys(pack.inputs).sort()) inputs[name] = this.val('in:' + aid + ':' + name);
        return composeResult(rec.methodology, entry, activity, {inputs, monitoring: this.val('mon:' + aid), early: this.val('early:' + aid),
          conditions: () => this.conditions(aid), gate: () => this.val('gate:' + aid),
          computed: () => Object.fromEntries(analysis.order.map(f => [f, this.val('calc:' + aid + ':' + f)]))});
      }
      case 'ver': {
        const v = this.verifications.get(n.ref), r = this.val('res:' + v.activity_id);
        return {verification_id: v.verification_id, activity_id: v.activity_id, attested_result_hash: v.attested_result_hash, current_result_hash: r.result_hash, status: r.result_hash === v.attested_result_hash ? 'CURRENT' : 'STALE'};
      }
      case 'crd': {
        const c = this.credits.get(n.ref), r = this.val('res:' + c.activity_id), v = this.val('ver:' + c.verification_id), flags = [];
        if (v.status === 'STALE') flags.push('VERIFICATION_STALE');
        if (r.result_hash !== c.issued_against_result_hash) flags.push('RESULT_CHANGED_SINCE_ISSUANCE');
        if (r.status !== 'COMPUTED') flags.push('RESULT_NOT_COMPUTED');
        else if (cmp(parseRational(r.quantity.exact), parseRational(c.declared_quantity)) < 0) flags.push('ESTIMATE_BELOW_DECLARED');
        return {credit_id: c.credit_id, activity_id: c.activity_id, verification_id: c.verification_id, declared_quantity: c.declared_quantity, unit: c.unit, status: flags.length ? 'FLAGGED' : 'CONSISTENT', flags};
      }
      case 'trd': {
        const t = this.trades.get(n.ref), c = this.val('crd:' + t.credit_id);
        return {trade_id: t.trade_id, credit_id: t.credit_id, quantity: t.quantity, status: c.status === 'FLAGGED' ? 'FLAGGED' : 'CONSISTENT', credit_flags: c.flags};
      }
      default: fail('DAG_NODE_KIND_UNKNOWN:' + n.kind, 500);
    }
  }
  conditions(aid) {
    const {pack} = this.entry(aid);
    return pack.applicable_conditions.map(c => ({id: c.id, input: c.input, op: c.op, result: this.val('cond:' + aid + ':' + c.id)}));
  }

  // ------------------------------------------------------------------ differential re-verification
  /**
   * Applies a list of changes and re-verifies only what they can affect. Returns the report.
   * With {trace: true} the report also lists the ids of the recomputed nodes.
   */
  apply(changes, {trace = false} = {}) {
    if (!Array.isArray(changes) || !changes.length || changes.length > 100000) fail('DAG_CHANGES_INVALID', 400);
    const before = new Map(), rebuild = new Set(), seeds = new Set(), touchedEvidence = new Set();
    this.dropped = new Set();
    const snap = aid => { if (!before.has(aid)) before.set(aid, this.snapshot(aid)); };
    for (const ch of changes) {
      if (!ch || !CHANGE_KINDS.includes(ch.kind)) fail('DAG_CHANGE_KIND_UNKNOWN', 400);
      if (ch.kind === 'EVIDENCE_UPDATE') {
        if (!ch.document || ch.document.evidence_id !== ch.evidence_id) fail('DAG_EVIDENCE_UPDATE_INVALID', 400);
        const prev = this.docs.get(ch.evidence_id);
        this.putDoc(ch.document, true);
        this.history.push({kind: ch.kind, evidence_id: ch.evidence_id, previous_sha256: prev ? prev.sha256 : null, sha256: this.docs.get(ch.evidence_id).sha256});
        touchedEvidence.add(ch.evidence_id);
      } else if (ch.kind === 'EVIDENCE_REVOKE') {
        const prev = this.docs.get(ch.evidence_id);
        if (!prev || prev.revoked) fail('DAG_EVIDENCE_REVOKE_INVALID:' + ch.evidence_id, 409);
        this.docs.set(ch.evidence_id, Object.freeze({...prev, revoked: true}));
        this.history.push({kind: ch.kind, evidence_id: ch.evidence_id, sha256: prev.sha256, reason: String(ch.reason || 'unspecified').slice(0, 200)});
        touchedEvidence.add(ch.evidence_id);
      } else if (ch.kind === 'ACTIVITY_UPDATE') {
        checkActivity(ch.activity);
        this.replaceRecord(ch.activity.activity_id, ch.activity, ch.kind, snap, rebuild);
      } else {
        const {from, to} = ch, supplements = ch.supplements || {};
        if (!from || !to || !this.registry.get(to.methodology_id, to.methodology_version) || from.methodology_id !== to.methodology_id) fail('DAG_MIGRATION_INVALID', 400);
        const ids = [...(this.byMethodology.get(mkey(from.methodology_id, from.methodology_version)) || [])].sort();
        for (const aid of Object.keys(supplements)) if (!ids.includes(aid)) fail('DAG_MIGRATION_SUPPLEMENT_UNKNOWN:' + aid, 400);
        for (const aid of ids) {
          const rec = this.records.get(aid);
          const next = {...rec, methodology: {methodology_id: to.methodology_id, methodology_version: to.methodology_version}, inputs: {...rec.inputs, ...(supplements[aid] || {})}};
          checkActivity(next);
          this.replaceRecord(aid, next, ch.kind, snap, rebuild);
        }
      }
    }
    // Activities that declare touched evidence.
    for (const eid of touchedEvidence) {
      if (!this.nodes.has('ev:' + eid)) this.insert(this.evidenceNode(eid));
      seeds.add('ev:' + eid);
      for (const aid of this.byEvidence.get(eid) || []) snap(aid);
    }
    // Rebuild the structure of activities whose record changed; their nodes are all candidates.
    for (const aid of rebuild) {
      const old = new Map([...(this.activityNodes.get(aid) || [])].map(id => [id, this.nodes.get(id)]));
      const fresh = this.buildActivity(aid);
      for (const id of old.keys()) this.remove(id);
      for (const n of fresh) {
        const o = old.get(n.id);
        if (o) { n.key = o.key; n.value = o.value; n.vhash = o.vhash; }
        this.insert(n);
        seeds.add(n.id);
      }
      for (const e of this.records.get(aid).evidence) if (!this.nodes.has('ev:' + e.evidence_id)) { const en = this.insert(this.evidenceNode(e.evidence_id)); seeds.add(en.id); }
    }
    for (const eid of this.dropped) if (!this.byEvidence.get(eid)?.size) { this.byEvidence.delete(eid); if (!this.docs.has(eid)) this.remove('ev:' + eid); }
    const affected = this.impactSize([...seeds]);
    // Level-ordered worklist with early cutoff.
    const buckets = [];
    const mark = id => { const n = this.nodes.get(id); if (!n) return; (buckets[n.level] ||= new Set()).add(id); };
    for (const id of seeds) mark(id);
    let checked = 0, recomputed = 0, cutoff = 0;
    const ids = trace ? [] : null;
    for (let l = 0; l < buckets.length; l++) {
      if (!buckets[l]) continue;
      for (const id of buckets[l]) {
        const n = this.nodes.get(id);
        if (!n) continue;
        checked++;
        const key = this.keyOf(n);
        if (key === n.key) continue;
        recomputed++;
        if (ids) ids.push(id);
        if (this.compute(n, key)) for (const d of this.dependents.get(id) || []) mark(d);
        else cutoff++;
      }
    }
    const out = this.report(changes.length, seeds.size, affected, {checked, recomputed, reused: checked - recomputed, cutoff}, before);
    if (ids) out.recomputed_ids = ids.sort(sortStr);
    return out;
  }
  replaceRecord(aid, next, kind, snap, rebuild) {
    const prev = this.records.get(aid);
    snap(aid);
    const rec = freezeRecord(next);
    this.history.push({kind, activity_id: aid, previous_record_hash: prev ? hashObject(prev) : null, record_hash: hashObject(rec)});
    this.index(aid, prev, rec);
    if (prev) for (const e of prev.evidence) this.dropped.add(e.evidence_id);
    this.setRecord(aid, rec);
    rebuild.add(aid);
  }
  snapshot(aid) {
    const r = this.nodes.get('res:' + aid)?.value, i = this.nodes.get('int:' + aid)?.value;
    if (!r) return null;
    return {status: r.status, quantity: r.quantity ? r.quantity.exact : null, range: r.range, result_hash: r.result_hash, integrity: i ? i.status : null};
  }
  report(nChanges, nSeeds, affected, counts, before) {
    const results = [], verifications = [], credits = [], trades = [], integrity = [];
    const aids = [...before.keys()].sort();
    for (const aid of aids) {
      const b = before.get(aid), a = this.snapshot(aid);
      const change = !b || b.result_hash !== a.result_hash ? (!b || b.status !== a.status || b.quantity !== a.quantity || hashObject(b.range) !== hashObject(a.range) ? 'SEMANTIC' : 'PROVENANCE') : 'UNCHANGED';
      results.push({activity_id: aid, change, before: b && {status: b.status, quantity: b.quantity, result_hash: b.result_hash}, after: {status: a.status, quantity: a.quantity, result_hash: a.result_hash}});
      if (!b || b.integrity !== a.integrity) integrity.push({activity_id: aid, before: b ? b.integrity : null, after: a.integrity, detail: this.val('int:' + aid)});
    }
    for (const aid of aids) {
      for (const vid of [...(this.verByActivity.get(aid) || [])].sort()) { const x = this.val('ver:' + vid); verifications.push({verification_id: vid, activity_id: aid, status: x.status}); }
      for (const cid of [...(this.crdByActivity.get(aid) || [])].sort()) {
        const x = this.val('crd:' + cid);
        credits.push({credit_id: cid, activity_id: aid, status: x.status, flags: x.flags, declared_quantity: x.declared_quantity});
        for (const tid of [...(this.trdByCredit.get(cid) || [])].sort()) trades.push({trade_id: tid, credit_id: cid, status: this.val('trd:' + tid).status});
      }
    }
    const tally = () => Object.fromEntries(RESULT_CHANGES.map(c => [c, results.filter(r => r.change === c).length]));
    return {schema: REPORT_SCHEMA, boundary: DAG_BOUNDARY, changes: nChanges, seeds: nSeeds, affected_nodes: affected, nodes_total: this.nodes.size, ...counts,
      activities: aids.length, result_changes: tally(), results, verifications, credits, trades, integrity};
  }

  // ------------------------------------------------------------------ queries
  /** Forward closure: every node whose value can depend on one of `ids` (the ids included). */
  impact(ids) { return [...this.closure(ids)].sort(sortStr); }
  impactSize(ids) { return this.closure(ids).size; }
  closure(ids) {
    const seen = new Set(ids.filter(id => this.nodes.has(id))), stack = [...seen];
    while (stack.length) { const id = stack.pop(); for (const d of this.dependents.get(id) || []) if (!seen.has(d) && this.nodes.has(d)) { seen.add(d); stack.push(d); } }
    return seen;
  }
  /** Backward closure of one node: what it was derived from, down to evidence, records and parameters. */
  lineage(id) {
    if (!this.nodes.has(id)) fail('DAG_NODE_NOT_FOUND', 404);
    const seen = new Set([id]), stack = [id], edges = [];
    while (stack.length) {
      const n = this.nodes.get(stack.pop());
      for (const [slot, dep] of n.slots) {
        if (!this.nodes.has(dep)) continue;
        const kind = this.nodes.get(dep).kind;
        edges.push(n.kind === 'ver' ? {type: 'verified_by', from: dep, to: n.id, slot} : {type: edgeType(n.kind, kind), from: n.id, to: dep, slot});
        if (!seen.has(dep)) { seen.add(dep); stack.push(dep); }
      }
      if (n.supersedes && this.nodes.has(n.supersedes)) edges.push({type: 'supersedes', from: n.id, to: n.supersedes, slot: 'supersedes'});
    }
    const nodes = [...seen].sort(sortStr).map(x => { const n = this.nodes.get(x); return {id: n.id, type: n.type, key: n.key, value_hash: n.vhash}; });
    edges.sort((a, b) => sortStr(a.from + a.to + a.slot, b.from + b.to + b.slot));
    return {schema: DAG_SCHEMA, root: id, nodes, edges};
  }
  result(aid) { return this.nodes.get('res:' + aid)?.value ?? null; }
  value(id) { return this.nodes.get(id)?.value; }
  /** Digest of the whole state: structure, keys and value hashes, in id order. */
  digest() {
    const h = crypto.createHash('sha256');
    for (const id of [...this.nodes.keys()].sort(sortStr)) {
      const n = this.nodes.get(id);
      h.update(id + '\0' + n.type + '\0' + n.key + '\0' + n.vhash + '\0' + n.slots.map(s => s[0] + '>' + s[1]).join(',') + '\0' + (n.supersedes || '') + '\n');
    }
    return h.digest('hex');
  }
  /** The program as it now stands (current record versions), for a full rebuild. */
  program() {
    return {registry: this.registry, activities: [...this.records.values()], evidence: [...this.docs.values()].map(d => d.doc),
      revoked: [...this.docs.entries()].filter(([, d]) => d.revoked).map(([id]) => id),
      verifications: [...this.verifications.values()], credits: [...this.credits.values()], trades: [...this.trades.values()]};
  }
  counts() {
    const byType = {};
    for (const n of this.nodes.values()) byType[n.type] = (byType[n.type] || 0) + 1;
    return {nodes: this.nodes.size, by_type: byType};
  }
}
function addTo(map, k, v) { let s = map.get(k); if (!s) map.set(k, s = new Set()); s.add(v); }
function freezeRecord(a) {
  const r = structuredClone({activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring, evidence: a.evidence});
  return Object.freeze(r);
}
