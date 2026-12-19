/**
 * Methodology Registry: versioned, immutable methodology packs (data, not code).
 *
 * A pack is looked up by its exact (methodology_id, methodology_version); there is no implicit
 * "latest" in a calculation. Each pack is checked when the registry is built and is refused,
 * not repaired, when it is inconsistent. The registry keeps three provenances apart:
 *
 *   PUBLIC_METHODOLOGY   a published methodology. It can be EXECUTABLE only when the official document
 *                        is pinned by SHA-256 and every parameter it uses is SOURCE_VERIFIED. Until then
 *                        it is CONFIG_REQUIRED and every calculation result is null.
 *   RESEARCH_ASSUMPTION  a research protocol of this repository. Parameters are labelled assumptions.
 *   SYNTHETIC_TEST       engineering fixtures for tests and benchmarks.
 *
 * A research or synthetic pack never becomes a public one by changing a field: a pack with
 * RESEARCH_ASSUMPTION or SYNTHETIC parameters cannot carry the PUBLIC_METHODOLOGY provenance.
 */
import {fail} from '../shared/errors.mjs';
import {hashObject, deepFreeze} from '../shared/canonical.mjs';
import {parseRational} from '../shared/rational.mjs';
import {formulaOrder, expressionHash} from './formula.mjs';
import {CATEGORIES} from '../market-domain/asset-model.mjs';

export const PACK_SCHEMA = 'nftm-methodology-pack/1';
export const PROVENANCES = Object.freeze(['PUBLIC_METHODOLOGY', 'RESEARCH_ASSUMPTION', 'SYNTHETIC_TEST']);
export const PACK_STATUSES = Object.freeze(['EXECUTABLE', 'CONFIG_REQUIRED', 'UNSUPPORTED']);
export const PARAMETER_STATUSES = Object.freeze(['SOURCE_VERIFIED', 'RESEARCH_ASSUMPTION', 'SYNTHETIC', 'CONFIG_REQUIRED']);
export const PARAMETER_ROLES = Object.freeze(['EMISSION_FACTOR', 'GWP', 'SCALING_FACTOR', 'RATE', 'UNCERTAINTY', 'CONVERSION', 'THRESHOLD']);
export const SOURCE_KINDS = Object.freeze(['OFFICIAL_DOCUMENT', 'PUBLIC_COMMENT_DRAFT', 'RESEARCH_PROTOCOL', 'SYNTHETIC_PROTOCOL']);
export const CONDITION_OPS = Object.freeze(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte']);
export const REQUIRED_FORMULAS = Object.freeze(['baseline_emissions', 'project_emissions', 'leakage', 'gross_reductions']);
export const DERIVED_INPUTS = Object.freeze(['monitoring_days']);
/** Methodology categories: the asset categories plus categories that no listed asset uses yet. */
export const METHODOLOGY_CATEGORIES = Object.freeze([...Object.keys(CATEGORIES), 'RENEWABLE_ENERGY']);
const ID = /^[A-Z][A-Z0-9-]{1,40}$/, VERSION = /^[0-9A-Za-z][0-9A-Za-z.-]{0,30}$/, NAME = /^[a-z][a-z0-9_]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/, HEX64 = /^[0-9a-f]{64}$/;
const PARAM_ALLOWED = Object.freeze({PUBLIC_METHODOLOGY: ['SOURCE_VERIFIED', 'CONFIG_REQUIRED'], RESEARCH_ASSUMPTION: ['SOURCE_VERIFIED', 'RESEARCH_ASSUMPTION', 'CONFIG_REQUIRED'], SYNTHETIC_TEST: ['SYNTHETIC']});
const SOURCE_ALLOWED = Object.freeze({PUBLIC_METHODOLOGY: ['OFFICIAL_DOCUMENT', 'PUBLIC_COMMENT_DRAFT'], RESEARCH_ASSUMPTION: ['RESEARCH_PROTOCOL'], SYNTHETIC_TEST: ['SYNTHETIC_PROTOCOL']});

const str = (v, max = 400) => typeof v === 'string' && v.length > 0 && v.length <= max;
const keyOf = (id, version) => id + '@' + version;

/** Check one pack. Returns its analysis (formula order and dependencies). Throws on any inconsistency. */
export function checkPack(p) {
  const where = (p && p.methodology_id) + '@' + (p && p.methodology_version);
  const bad = code => fail('PACK_INVALID:' + where + ':' + code, 400);
  if (!p || p.schema !== PACK_SCHEMA) bad('SCHEMA');
  if (!ID.test(p.methodology_id || '') || !VERSION.test(p.methodology_version || '')) bad('IDENTITY');
  if (!str(p.title, 200) || !METHODOLOGY_CATEGORIES.includes(p.category)) bad('TITLE_OR_CATEGORY');
  if (!PROVENANCES.includes(p.provenance) || !PACK_STATUSES.includes(p.status)) bad('PROVENANCE_OR_STATUS');
  if (p.status !== 'EXECUTABLE' && !str(p.status_reason, 600)) bad('STATUS_REASON_REQUIRED');
  const s = p.source_reference;
  if (!s || !SOURCE_KINDS.includes(s.kind) || !SOURCE_ALLOWED[p.provenance].includes(s.kind) || !str(s.title, 300)) bad('SOURCE_REFERENCE');
  if (!(typeof s.url === 'string' && /^(https:\/\/|urn:)[\x21-\x7e]{3,400}$/.test(s.url))) bad('SOURCE_URL');
  if (s.document_sha256 !== null && !HEX64.test(s.document_sha256 || '')) bad('SOURCE_HASH');
  if (s.checked_on !== null && !DATE.test(s.checked_on || '')) bad('SOURCE_DATE');
  if (!str(p.version_note, 600)) bad('VERSION_NOTE');
  if (p.supersedes !== null && !(p.supersedes && VERSION.test(p.supersedes.methodology_version || ''))) bad('SUPERSEDES');
  const mp = p.monitoring_period;
  if (!mp || !Number.isInteger(mp.min_days) || !Number.isInteger(mp.max_days) || mp.min_days < 1 || mp.max_days < mp.min_days || mp.max_days > 3660) bad('MONITORING_PERIOD');
  // Inputs
  if (!p.inputs || typeof p.inputs !== 'object') bad('INPUTS');
  for (const [name, d] of Object.entries(p.inputs)) {
    if (!NAME.test(name) || DERIVED_INPUTS.includes(name) || !d || !['decimal', 'enum', 'boolean'].includes(d.kind) || !str(d.unit, 40) || typeof d.required !== 'boolean') bad('INPUT:' + name);
    if (d.kind === 'enum' && !(Array.isArray(d.values) && d.values.length && d.values.every(v => /^[A-Z][A-Z0-9_]{0,40}$/.test(v)))) bad('INPUT_VALUES:' + name);
    if (d.kind === 'decimal' && d.min !== undefined) parseRational(d.min, 'PACK_INVALID:' + where + ':INPUT_MIN:' + name);
    if (!Array.isArray(d.evidence) || !d.evidence.every(t => NAME.test(t))) bad('INPUT_EVIDENCE:' + name);
  }
  const evidenceTypes = new Set();
  if (!Array.isArray(p.evidence_requirements)) bad('EVIDENCE_REQUIREMENTS');
  for (const r of p.evidence_requirements) {
    if (!r || !NAME.test(r.type || '') || typeof r.required !== 'boolean' || !str(r.description, 300) || evidenceTypes.has(r.type)) bad('EVIDENCE_REQUIREMENT');
    evidenceTypes.add(r.type);
  }
  for (const [name, d] of Object.entries(p.inputs)) for (const t of d.evidence) if (!evidenceTypes.has(t)) bad('INPUT_EVIDENCE_TYPE_UNDECLARED:' + name + ':' + t);
  // Parameters
  if (!p.parameters || typeof p.parameters !== 'object') bad('PARAMETERS');
  for (const [name, d] of Object.entries(p.parameters)) {
    if (!NAME.test(name) || !d || !PARAMETER_STATUSES.includes(d.status) || !PARAMETER_ROLES.includes(d.role) || !str(d.unit, 40) || !str(d.source, 300)) bad('PARAMETER:' + name);
    if (!PARAM_ALLOWED[p.provenance].includes(d.status)) bad('PARAMETER_PROVENANCE_MIXED:' + name + ':' + d.status);
    if ((d.status === 'CONFIG_REQUIRED') !== (d.value === null)) bad('PARAMETER_VALUE_STATUS:' + name);
    if (d.value !== null) parseRational(d.value, 'PACK_INVALID:' + where + ':PARAMETER_VALUE:' + name);
  }
  // Conditions
  if (!Array.isArray(p.applicable_conditions)) bad('CONDITIONS');
  const condIds = new Set(), condParams = new Set();
  for (const c of p.applicable_conditions) {
    if (!c || !NAME.test(c.id || '') || condIds.has(c.id) || !CONDITION_OPS.includes(c.op) || !str(c.description, 300)) bad('CONDITION');
    condIds.add(c.id);
    if (!Object.hasOwn(p.inputs, c.input) && !DERIVED_INPUTS.includes(c.input)) bad('CONDITION_INPUT:' + c.id);
    const has = ['value', 'values', 'param'].filter(k => c[k] !== undefined);
    if (has.length !== 1 || (c.op === 'in') !== (has[0] === 'values')) bad('CONDITION_OPERAND:' + c.id);
    if (c.param !== undefined) { if (!Object.hasOwn(p.parameters, c.param)) bad('CONDITION_PARAM:' + c.id); condParams.add(c.param); }
  }
  // Formulas. A pack that is not executable may leave them out (the translation is the missing part);
  // when present they are checked like any other.
  if (!p.formulas || typeof p.formulas !== 'object') bad('FORMULAS');
  if (p.status !== 'EXECUTABLE' && !Object.keys(p.formulas).length) {
    if (p.uncertainty !== null || p.output !== null) bad('UNTRANSLATED_PACK_HAS_OUTPUT');
    const params = Object.keys(p.parameters).filter(q => p.parameters[q].status === 'CONFIG_REQUIRED').sort();
    return {order: [], deps: {}, used_params: [...condParams].sort(), used_inputs: [...new Set(p.applicable_conditions.map(c => c.input))].sort(), config_required: params, formulas_translated: false};
  }
  for (const f of REQUIRED_FORMULAS) if (!Object.hasOwn(p.formulas, f)) bad('FORMULA_REQUIRED:' + f);
  const {order, deps} = formulaOrder(p.formulas);
  const usedParams = new Set(condParams), usedInputs = new Set(p.applicable_conditions.map(c => c.input));
  for (const [name, d] of deps) {
    for (const i of d.inputs) { if (!Object.hasOwn(p.inputs, i) && !DERIVED_INPUTS.includes(i)) bad('FORMULA_INPUT_UNDECLARED:' + name + ':' + i); usedInputs.add(i); }
    for (const q of d.params) { if (!Object.hasOwn(p.parameters, q)) bad('FORMULA_PARAM_UNDECLARED:' + name + ':' + q); usedParams.add(q); }
  }
  const u = p.uncertainty;
  if (!u || u.treatment !== 'CONSERVATIVE_LOWER_BOUND' || !Object.hasOwn(p.parameters, u.relative_half_width_param) || p.parameters[u.relative_half_width_param].role !== 'UNCERTAINTY') bad('UNCERTAINTY');
  usedParams.add(u.relative_half_width_param);
  const o = p.output;
  if (!o || !str(o.unit, 20) || !Number.isInteger(o.decimals) || o.decimals < 0 || o.decimals > 6 || o.rounding !== 'FLOOR') bad('OUTPUT');
  // Status consistency
  const missing = [...usedParams].filter(q => p.parameters[q].status === 'CONFIG_REQUIRED').sort();
  if (p.status === 'EXECUTABLE') {
    if (missing.length) bad('EXECUTABLE_WITH_CONFIG_REQUIRED:' + missing.join(','));
    if (p.provenance === 'PUBLIC_METHODOLOGY' && !(s.kind === 'OFFICIAL_DOCUMENT' && s.document_sha256 && s.checked_on)) bad('PUBLIC_SOURCE_NOT_PINNED');
  }
  if (p.status === 'CONFIG_REQUIRED' && !missing.length && p.provenance !== 'PUBLIC_METHODOLOGY') bad('CONFIG_REQUIRED_WITHOUT_MISSING_PARAMETER');
  return {order, deps: Object.fromEntries([...deps].map(([k, v]) => [k, v])), used_params: [...usedParams].sort(), used_inputs: [...usedInputs].sort(), config_required: missing, formulas_translated: true};
}

function packDiff(a, b) {
  const changed = (x, y) => hashObject(x === undefined ? null : x) !== hashObject(y === undefined ? null : y);
  const keyed = (x, y, keyFn = v => v) => {
    const xa = x || {}, ya = y || {};
    const names = [...new Set([...Object.keys(xa), ...Object.keys(ya)])].sort();
    return {added: names.filter(n => !(n in xa)), removed: names.filter(n => !(n in ya)), changed: names.filter(n => n in xa && n in ya && changed(keyFn(xa[n]), keyFn(ya[n])))};
  };
  const byId = list => Object.fromEntries((list || []).map(c => [c.id || c.type, c]));
  const out = {
    metadata: ['status', 'status_reason', 'provenance', 'source_reference', 'category', 'title', 'supersedes', 'version_note'].filter(k => changed(a[k], b[k])),
    parameters: keyed(a.parameters, b.parameters),
    formulas: keyed(a.formulas, b.formulas, expressionHash),
    applicable_conditions: keyed(byId(a.applicable_conditions), byId(b.applicable_conditions)),
    inputs: keyed(a.inputs, b.inputs),
    evidence_requirements: keyed(byId(a.evidence_requirements), byId(b.evidence_requirements)),
    monitoring_period: changed(a.monitoring_period, b.monitoring_period),
    uncertainty: changed(a.uncertainty, b.uncertainty),
    output: changed(a.output, b.output)
  };
  out.changed_categories = Object.entries(out).filter(([k, v]) => k !== 'changed_categories' && (Array.isArray(v) ? v.length : typeof v === 'boolean' ? v : (v.added.length + v.removed.length + v.changed.length))).map(([k]) => k);
  return out;
}

export function createMethodologyRegistry(packs) {
  if (!Array.isArray(packs)) fail('REGISTRY_PACKS_INVALID', 400);
  const entries = new Map();
  for (const raw of packs) {
    const pack = structuredClone(raw), analysis = checkPack(pack), hash = hashObject(pack), key = keyOf(pack.methodology_id, pack.methodology_version);
    const prev = entries.get(key);
    if (prev && prev.pack_hash !== hash) fail('PACK_VERSION_CONFLICT:' + key, 409);
    entries.set(key, deepFreeze({pack, pack_hash: hash, analysis}));
  }
  for (const {pack} of entries.values()) if (pack.supersedes && !entries.has(keyOf(pack.methodology_id, pack.supersedes.methodology_version))) fail('PACK_SUPERSEDES_UNKNOWN:' + keyOf(pack.methodology_id, pack.methodology_version), 400);
  const registry = {
    get(id, version) { return entries.get(keyOf(id, version)) || null; },
    has(id, version) { return entries.has(keyOf(id, version)); },
    versions(id) { return [...entries.values()].filter(e => e.pack.methodology_id === id).map(e => e.pack.methodology_version).sort(); },
    list() {
      return [...entries.values()].map(({pack, pack_hash, analysis}) => ({methodology_id: pack.methodology_id, methodology_version: pack.methodology_version, title: pack.title, category: pack.category,
        provenance: pack.provenance, status: pack.status, status_reason: pack.status_reason || null, source_kind: pack.source_reference.kind, pack_hash, config_required: analysis.config_required,
        supersedes: pack.supersedes ? pack.supersedes.methodology_version : null})).sort((x, y) => keyOf(x.methodology_id, x.methodology_version) < keyOf(y.methodology_id, y.methodology_version) ? -1 : 1);
    },
    diff(id, fromVersion, toVersion) {
      const a = entries.get(keyOf(id, fromVersion)), b = entries.get(keyOf(id, toVersion));
      if (!a || !b) fail('METHODOLOGY_VERSION_UNKNOWN', 404);
      return {methodology_id: id, from: fromVersion, to: toVersion, from_hash: a.pack_hash, to_hash: b.pack_hash, ...packDiff(a.pack, b.pack)};
    },
    get size() { return entries.size; }
  };
  return Object.freeze(registry);
}
