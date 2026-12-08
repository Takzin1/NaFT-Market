/**
 * Offline connection to a pinned NaFT Core checkout (P83-B). Research tooling only.
 *
 * NaFT Core is MIT-licensed (Copyright (c) 2026 NaFT Project (PoC)); it is not vendored here.
 * This module loads a local checkout through NaFT's own loader, refuses any commit other than
 * the pinned one unless explicitly allowed, and never writes into the checkout.
 *
 * Three independent views of the same change are produced:
 *   - claim-level (method C): NaFT `analyzeImpact`, the analysis the market used in P81/P82;
 *   - node-level (method D): NaFT `eiApplyChange` (Evidence Intelligence differential engine);
 *   - ground truth: full recompilation with `compileEvidence` of every Claim before and after,
 *     with the change applied to the raw inputs by this file (not by either analyzer), and a
 *     decision projection fixed in advance (DECISION_PROJECTION below).
 */
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const PINNED_NAFT_COMMIT = '28c5edcb9b249eb37ac0351dbcaaea22a5259f0b';
export const VARIANTS_EXPORT = Object.freeze(['standard', 'standard', 'intensive', 'intensive_complete']);   // same as NaFT scripts/export-market-evidence.mjs
export const VARIANTS_VARIED = Object.freeze(['standard', 'standard', 'intensive', 'intensive_complete', 'sensitive', 'expert', 'ambiguous', 'standard']);

export function loadPinnedNaft(naftPath, {allowOtherCommit = false} = {}) {
  const root = path.resolve(naftPath);
  let commit = 'UNKNOWN', dirty = true;
  try {
    commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
    dirty = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', 'src', 'scripts'], {encoding: 'utf8'}).trim().length > 0;
  } catch { /* reported below */ }
  if (commit !== PINNED_NAFT_COMMIT && !allowOtherCommit) throw new Error('NAFT_COMMIT_NOT_PINNED: expected ' + PINNED_NAFT_COMMIT + ', found ' + commit + ' at ' + root);
  if (dirty && !allowOtherCommit) throw new Error('NAFT_TREE_DIRTY: ' + root);
  createRequire(import.meta.url)(path.join(root, 'scripts/lib/evidence-intel-load.cjs')).loadEvidenceIntel();
  const G = globalThis;
  for (const fn of ['syntheticClaim', 'compileEvidence', 'exportCompilerPackage', 'analyzeImpact', 'eiBuild', 'eiApplyChange', 'eiGraph', 'eiDefaultContext', 'compilerKey', 'digestText'])
    if (typeof G[fn] !== 'function') throw new Error('NAFT_FUNCTION_MISSING:' + fn);
  return {G, commit, dirty, root};
}

export function makeClaims(G, n, {prefix = 'NFTM-CLM-', variants = VARIANTS_EXPORT} = {}) {
  return Array.from({length: n}, (_, i) => G.syntheticClaim(prefix + String(i + 1).padStart(4, '0'), variants[i % variants.length]));
}

/** Deterministic PRNG (mulberry32); the same seed gives the same scenario on every machine. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const sha = text => createHash('sha256').update(text).digest('hex');

// ------------------------------------------------------------------------------- changes
/**
 * Change families. Each returns EI-format changes (the format NaFT's engine accepts).
 * Global families touch every Claim under the pack; per-claim families touch one Claim each.
 */
export const GLOBAL_FAMILIES = Object.freeze({
  METHODOLOGY_V1_TO_V2: () => [{type: 'methodology', old_key: 'NAFT-SYNTHETIC@1', new_key: 'NAFT-SYNTHETIC@2'}],
  PARAMETER_UNUSED: () => [{type: 'parameter', pack_key: 'NAFT-SYNTHETIC@1', parameter: 'unused', value: 5}],
  PARAMETER_FACTOR: () => [{type: 'parameter', pack_key: 'NAFT-SYNTHETIC@1', parameter: 'factor', value: 3}],
  PARAMETER_MINIMUM_DAYS: () => [{type: 'parameter', pack_key: 'NAFT-SYNTHETIC@1', parameter: 'minimum_days', value: 11}]
});
export const CLAIM_FAMILIES = Object.freeze({
  EVIDENCE_WITHDRAW: (c, G) => ({type: 'evidence_withdraw', activity_id: c.activity.id, evidence_id: c.evidence[0].id}),
  EVIDENCE_METADATA_ONLY: (c, G) => { const e = structuredClone(c.evidence[c.evidence.length - 1]); e.source = 'urn:naft:synthetic-fixture-relocated'; return {type: 'evidence', activity_id: c.activity.id, evidence_id: e.id, replacement: e}; },
  EVIDENCE_CONTENT_CONSISTENT: (c, G) => { const e = structuredClone(c.evidence[c.evidence.length - 1]); e.content = JSON.stringify({provenance: 'synthetic', claim: c.activity.id, category: e.category, observation: 'engineering fixture', revision: 2}); e.expected_hash = G.digestText(e.content); return {type: 'evidence', activity_id: c.activity.id, evidence_id: e.id, replacement: e}; },
  EVIDENCE_CONTENT_TAMPERED: (c, G) => { const e = structuredClone(c.evidence[c.evidence.length - 1]); e.content = JSON.stringify({provenance: 'synthetic', claim: c.activity.id, category: e.category, observation: 'altered'}); return {type: 'evidence', activity_id: c.activity.id, evidence_id: e.id, replacement: e}; },
  EVIDENCE_ADD_SENSOR: (c, G) => { const content = JSON.stringify({provenance: 'synthetic', claim: c.activity.id, category: 'sensor', observation: 'engineering fixture'}); return {type: 'evidence_add', activity_id: c.activity.id,
    evidence: Object.assign(structuredClone(c.evidence[0]), {id: c.activity.id + '-sensor-added', category: 'sensor', adapter: 'sensor-csv-v1', content, expected_hash: G.digestText(content)})}; },
  FIELD_AREA: (c, G) => ({type: 'field', field_id: c.field.id, patch: {area_ha: c.field.area_ha + 1}}),
  FIELD_NOTE: (c, G) => ({type: 'field', field_id: c.field.id, patch: {note: 'synthetic boundary note revised'}}),
  ACTIVITY_DAYS_BELOW_MINIMUM: (c, G) => ({type: 'activity', activity_id: c.activity.id, patch: {days: 5}}),
  ACTIVITY_DAYS_LONGER: (c, G) => ({type: 'activity', activity_id: c.activity.id, patch: {days: c.activity.days + 2}})
});
export const MIXED_CLAIM_FAMILIES = Object.freeze(Object.keys(CLAIM_FAMILIES));

/** Per-claim batch: `ratio` of the Claims, each with one family drawn by the seeded PRNG. */
export function claimBatch(G, claims, {ratio, seed, families = MIXED_CLAIM_FAMILIES}) {
  const rnd = prng(seed), k = Math.max(1, Math.round(claims.length * ratio)), idx = claims.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  return idx.slice(0, k).sort((a, b) => a - b).map(i => { const family = families[Math.floor(rnd() * families.length)]; return {family, claim_id: claims[i].activity.id, change: CLAIM_FAMILIES[family](claims[i], G)}; });
}

// ------------------------------------------------------------------------------- ground truth
/** Apply an EI-format change to raw Claim inputs (independent of both analyzers). Returns {inputs, packs}. */
export function applyToInputs(G, claims, packKeys, change) {
  const inputs = claims.map(c => c), keys = packKeys.slice();
  const touch = i => { inputs[i] = structuredClone(inputs[i]); return inputs[i]; };
  for (let i = 0; i < inputs.length; i++) {
    const c = inputs[i];
    switch (change.type) {
      case 'methodology': if (keys[i] === change.old_key) { const x = touch(i), v = G.COMPILER_REGISTRY[change.new_key].methodology_version; x.activity.methodology_version = v; x.evidence.forEach(e => { if (e.methodology_version === G.COMPILER_REGISTRY[change.old_key].methodology_version) e.methodology_version = v; }); keys[i] = change.new_key; } break;
      case 'parameter': if (keys[i] === change.pack_key) { const x = touch(i); x.parameter_overrides = Object.assign({}, x.parameter_overrides || {}, {[change.parameter]: change.value}); } break;
      case 'field': if (c.field.id === change.field_id) { const x = touch(i); Object.assign(x.field, structuredClone(change.patch)); } break;
      case 'activity': if (c.activity.id === change.activity_id) { const x = touch(i); Object.assign(x.activity, structuredClone(change.patch)); } break;
      case 'evidence': if (c.activity.id === change.activity_id) { const x = touch(i); x.evidence = x.evidence.map(e => e.id === change.evidence_id ? structuredClone(change.replacement) : e); } break;
      case 'evidence_add': if (c.activity.id === change.activity_id) { const x = touch(i); x.evidence.push(structuredClone(change.evidence)); } break;
      case 'evidence_withdraw': if (c.activity.id === change.activity_id) { const x = touch(i); x.evidence = x.evidence.filter(e => e.id !== change.evidence_id); } break;
      default: throw new Error('GROUND_TRUTH_UNSUPPORTED_CHANGE:' + change.type);
    }
  }
  return {inputs, packKeys: keys};
}
/**
 * Decision projection, fixed before any experiment was run: the outputs a market control decision
 * depends on. Hashes, source URIs, methodology identity and unused parameters are excluded; they
 * are "impact" (a successor package is needed) but not, by this definition, a reason to stop.
 * STRICT_PROJECTION additionally counts a methodology version change as stop-worthy.
 */
export function decisionProjection(doc) {
  const ev = doc.evaluation, calc = doc.calculation;
  return {status: ev.status, checks: ev.checks.map(c => [c.code, c.pass]), rules: ev.rules.map(r => [r.id, r.pass, r.supported, r.value, r.threshold]),
    missing: ev.missing_evidence, issues: ev.issues.map(i => [i.code, i.status]), outstanding: (ev.outstanding_issues || []).map(i => [i.code, i.status]),
    calculation: [calc.status, calc.arithmetic_preview, calc.unit, calc.spec ? calc.spec.operation : null, calc.inputs ? calc.inputs.values : null],
    exceptions: (doc.exceptions || []).map(e => [e.code || e.id || null, e.status || null]), unresolved: (doc.unresolved_items || []).map(u => [u.code, u.status])};
}
export function strictProjection(doc) { return Object.assign(decisionProjection(doc), {methodology: [doc.methodology.methodology_id, doc.methodology.methodology_version, doc.methodology.rule_pack_version]}); }

export function compileAll(G, inputs, packKeys) {
  return inputs.map((c, i) => {
    try { const pkg = G.compileEvidence(c, G.COMPILER_REGISTRY[packKeys[i]]); return {claim_id: c.activity.id, package_hash: pkg.package_hash, projection: sha(JSON.stringify(decisionProjection(pkg.document))), strict: sha(JSON.stringify(strictProjection(pkg.document))), status: pkg.document.evaluation.status}; }
    catch (e) { return {claim_id: c.activity.id, error: String(e.message || e)}; }
  });
}
/** Labels: NONE, PROVENANCE (package changed, decision projection unchanged), SEMANTIC, UNKNOWN (could not compile). */
export function labelAll(before, after) {
  return after.map((a, i) => {
    const b = before[i];
    if (a.error || b.error) return {claim_id: a.claim_id, label: 'UNKNOWN', strict: 'UNKNOWN', detail: a.error || b.error};
    const label = a.package_hash === b.package_hash ? 'NONE' : a.projection === b.projection ? 'PROVENANCE' : 'SEMANTIC';
    const strict = a.package_hash === b.package_hash ? 'NONE' : a.strict === b.strict ? 'PROVENANCE' : 'SEMANTIC';
    return {claim_id: a.claim_id, label, strict, status_before: b.status, status_after: a.status};
  });
}
export function groundTruth(G, claims, changes, baseline = null) {
  const packKeys0 = claims.map(c => G.compilerKey(c.activity));
  const before = baseline || compileAll(G, claims, packKeys0);
  let state = {inputs: claims, packKeys: packKeys0};
  for (const ch of changes) state = applyToInputs(G, state.inputs, state.packKeys, ch);
  return {before, after: compileAll(G, state.inputs, state.packKeys), labels: null, finish() { this.labels = labelAll(this.before, this.after); return this; }}.finish();
}

// ------------------------------------------------------------------------------- methods
/** Method C (claim-level, P81/P82): analyzeImpact rows; withdraw/add have no analyzer support and fall back to the named Claim. */
export function methodC(G, claims, changes) {
  const out = new Map();
  const mark = (id, v) => { const prev = out.get(id); if (!prev || (prev === 'POTENTIAL' && v === 'REVERIFY')) out.set(id, v); };
  let unsupported = 0;
  for (const ch of changes) {
    if (ch.type === 'evidence_withdraw' || ch.type === 'evidence_add') { unsupported++; mark(ch.activity_id, 'REVERIFY'); continue; }
    const r = G.analyzeImpact(claims, ch);
    for (const row of r.claims) if (row.potentially_affected) mark(row.claim_id, row.requires_reverification ? 'REVERIFY' : 'POTENTIAL');
  }
  return {rows: out, unsupported};
}
/** Method D (node-level): EI differential engine; rows carry changed leaves and cutoff nodes. */
export function methodD(G, state, changes, ctx) {
  const out = new Map(), deltas = [];
  const rank = {NO_OP: 0, PROVENANCE_ONLY: 1, SEMANTIC_CHANGE: 2};
  for (const ch of changes) {
    const r = G.eiApplyChange(state, ch, ctx);
    state = r.state; deltas.push(r.delta);
    for (const row of r.delta.claims) { const prev = out.get(row.claim_id); if (!prev || rank[row.classification] > rank[prev.classification]) out.set(row.claim_id, row); }
  }
  return {rows: out, state, deltas};
}
