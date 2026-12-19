/**
 * dMRV Quantification Engine: evaluates one activity record under one exact methodology version.
 *
 * Pure and deterministic: no clock, no randomness, no network, and the input is not mutated. All
 * arithmetic is exact (BigInt rationals); the quantity is rounded once, down, at the pack's declared
 * number of decimals. Checks run in a fixed order and the first failing group decides the status:
 *
 *   UNKNOWN_METHODOLOGY  no pack with that exact version
 *   CONFIG_REQUIRED      the pack needs parameters or a source that are not verified (result null)
 *   UNSUPPORTED          the pack is not executable
 *   MISSING_INPUT / INVALID_INPUT / INVALID_MONITORING_PERIOD / MISSING_EVIDENCE
 *   NOT_APPLICABLE       an applicability condition is false
 *   COMPUTED             every check passed
 *
 * Every status except COMPUTED has quantity null, and none of them can be overridden by a person.
 * A COMPUTED quantity is a RESEARCH_ESTIMATE: it is not a credit, not a certification and it never
 * becomes the quantity of a market asset (assets keep the registrant's declared quantity).
 */
import {fail} from '../shared/errors.mjs';
import {hashObject, HEX64} from '../shared/canonical.mjs';
import {merkleRoot} from '../shared/merkle.mjs';
import {rat, parseRational, cmp, mul, sub, add, max, ZERO, ONE, toFraction, toDecimal, isNegative} from '../shared/rational.mjs';
import {evaluateExpression, expressionHash} from './formula.mjs';

export const CALCULATION_VERSION = 'nftm-quantification/1';
export const RESULT_SCHEMA = 'nftm-quantification-result/1';
export const QUANTITY_KIND = 'RESEARCH_ESTIMATE';
export const QUANTIFICATION_BOUNDARY = 'Research estimate computed from declared inputs under a declared methodology version. Not a credit, not a certification, not a registry entry and never a market quantity.';
const ACTIVITY_ID = /^ACT-[A-Z0-9-]{1,60}$/, EVIDENCE_ID = /^EVD-[A-Z0-9-]{1,60}$/, DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function dayNumber(text) {
  const m = DATE.exec(text || '');
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(t);
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return t / 86400000;
}
/** Shape of an activity record. Malformed records are refused (thrown), not scored. */
export function checkActivity(a) {
  if (!a || typeof a !== 'object' || !ACTIVITY_ID.test(a.activity_id || '')) fail('ACTIVITY_INVALID:ID', 400);
  if (!a.inputs || typeof a.inputs !== 'object' || Array.isArray(a.inputs)) fail('ACTIVITY_INVALID:INPUTS', 400);
  if (Object.keys(a.inputs).length > 64) fail('ACTIVITY_INVALID:TOO_MANY_INPUTS', 400);
  if (!a.monitoring || typeof a.monitoring.start !== 'string' || typeof a.monitoring.end !== 'string') fail('ACTIVITY_INVALID:MONITORING', 400);
  if (!Array.isArray(a.evidence) || a.evidence.length > 512) fail('ACTIVITY_INVALID:EVIDENCE', 400);
  const ids = new Set();
  for (const e of a.evidence) {
    if (!e || !EVIDENCE_ID.test(e.evidence_id || '') || typeof e.type !== 'string' || !HEX64.test(e.sha256 || '') || ids.has(e.evidence_id)) fail('ACTIVITY_INVALID:EVIDENCE_ITEM', 400);
    ids.add(e.evidence_id);
  }
}
/** Evidence Merkle root over SHA-256 digests sorted by evidence_id (RFC 6962 tree). */
export function evidenceRoot(evidence) {
  return merkleRoot(evidence.slice().sort((x, y) => x.evidence_id < y.evidence_id ? -1 : x.evidence_id > y.evidence_id ? 1 : 0).map(e => e.sha256));
}

function testCondition(c, value, paramValue) {
  const operand = c.param !== undefined ? paramValue : c.value;
  if (c.op === 'in') return c.values.includes(value);
  if (typeof value === 'boolean' || typeof operand === 'boolean' || typeof operand === 'string' && !/^-?[0-9]/.test(operand)) {
    if (c.op === 'eq') return value === operand;
    if (c.op === 'neq') return value !== operand;
    return false;
  }
  const x = typeof value === 'object' ? value : parseRational(String(value)), y = typeof operand === 'object' ? operand : parseRational(String(operand));
  const k = cmp(x, y);
  return {eq: k === 0, neq: k !== 0, gt: k > 0, gte: k >= 0, lt: k < 0, lte: k <= 0}[c.op];
}

export function quantify(registry, ref, activity) {
  checkActivity(activity);
  const base = {schema: RESULT_SCHEMA, calculation_version: CALCULATION_VERSION, kind: QUANTITY_KIND, boundary: QUANTIFICATION_BOUNDARY,
    activity_id: activity.activity_id, methodology: {methodology_id: ref.methodology_id, methodology_version: ref.methodology_version, pack_hash: null, provenance: null},
    inputs_hash: hashObject(activity.inputs), monitoring: {start: activity.monitoring.start, end: activity.monitoring.end, days: null},
    evidence_root: evidenceRoot(activity.evidence), evidence_count: activity.evidence.length};
  const done = (status, extra = {}) => {
    const out = {...base, status, reasons: [], conditions: [], components: null, range: null, quantity: null, trace: [], dependencies: null, ...extra};
    out.result_hash = hashObject(out);
    return out;
  };
  const entry = registry.get(ref.methodology_id, ref.methodology_version);
  if (!entry) return done('UNKNOWN_METHODOLOGY', {reasons: ['METHODOLOGY_VERSION_NOT_IN_REGISTRY']});
  const {pack, pack_hash: packHash, analysis} = entry;
  base.methodology = {methodology_id: pack.methodology_id, methodology_version: pack.methodology_version, pack_hash: packHash, provenance: pack.provenance};
  if (pack.status !== 'EXECUTABLE') return done(pack.status, {reasons: [pack.status_reason].concat(analysis.config_required.map(p => 'PARAMETER_CONFIG_REQUIRED:' + p))});

  // Inputs: presence, type and range. Every malformed value is listed, in name order.
  const values = {}, missing = [], invalid = [];
  for (const name of Object.keys(pack.inputs).sort()) {
    const d = pack.inputs[name], v = activity.inputs[name];
    if (v === undefined || v === null) { if (d.required || analysis.used_inputs.includes(name)) missing.push(name); continue; }
    if (d.kind === 'boolean') { if (typeof v !== 'boolean') invalid.push(name); else values[name] = v; continue; }
    if (d.kind === 'enum') { if (!d.values.includes(v)) invalid.push(name); else values[name] = v; continue; }
    try {
      const r = parseRational(v, 'INVALID_INPUT');
      if (d.min !== undefined && cmp(r, parseRational(d.min)) < 0) invalid.push(name); else values[name] = r;
    } catch { invalid.push(name); }
  }
  const unknown = Object.keys(activity.inputs).filter(n => !Object.hasOwn(pack.inputs, n)).sort();
  if (missing.length) return done('MISSING_INPUT', {reasons: missing.map(n => 'INPUT_MISSING:' + n)});
  if (invalid.length || unknown.length) return done('INVALID_INPUT', {reasons: invalid.map(n => 'INPUT_INVALID:' + n).concat(unknown.map(n => 'INPUT_UNDECLARED:' + n))});

  // Monitoring period: calendar days, both ends included.
  const s = dayNumber(activity.monitoring.start), e = dayNumber(activity.monitoring.end);
  if (s === null || e === null || e < s) return done('INVALID_MONITORING_PERIOD', {reasons: ['MONITORING_DATES_INVALID']});
  const days = e - s + 1;
  base.monitoring.days = days;
  if (days < pack.monitoring_period.min_days || days > pack.monitoring_period.max_days) return done('INVALID_MONITORING_PERIOD', {reasons: ['MONITORING_DAYS_OUT_OF_RANGE:' + days]});
  values.monitoring_days = rat(BigInt(days));

  // Evidence: every required type present at least once.
  const types = new Set(activity.evidence.map(x => x.type));
  const missingEvidence = pack.evidence_requirements.filter(r => r.required && !types.has(r.type)).map(r => 'EVIDENCE_MISSING:' + r.type);
  if (missingEvidence.length) return done('MISSING_EVIDENCE', {reasons: missingEvidence});

  const param = name => { const d = pack.parameters[name]; if (!d || d.value === null) fail('PARAMETER_CONFIG_REQUIRED:' + name, 422); return parseRational(d.value); };
  // Applicability conditions, in pack order. All are reported; any false one decides NOT_APPLICABLE.
  const conditions = pack.applicable_conditions.map(c => ({id: c.id, input: c.input, op: c.op, result: testCondition(c, values[c.input], c.param !== undefined ? param(c.param) : undefined) ? 'PASS' : 'FAIL'}));
  if (conditions.some(c => c.result === 'FAIL')) return done('NOT_APPLICABLE', {conditions, reasons: conditions.filter(c => c.result === 'FAIL').map(c => 'CONDITION_FAILED:' + c.id)});

  // Formulas, in dependency order.
  const computed = {}, trace = [];
  const env = {input: n => { const v = values[n]; if (!v || typeof v !== 'object') fail('INPUT_NOT_NUMERIC:' + n, 422); return v; }, param, ref: n => computed[n]};
  for (const name of analysis.order) {
    computed[name] = evaluateExpression(pack.formulas[name], env);
    trace.push({formula: name, expression_hash: expressionHash(pack.formulas[name]), value: toFraction(computed[name]), reads: analysis.deps[name]});
  }
  const gross = computed.gross_reductions;
  const u = param(pack.uncertainty.relative_half_width_param);
  if (isNegative(u) || cmp(u, ONE) > 0) fail('UNCERTAINTY_OUT_OF_RANGE', 422);
  const low = max(mul(gross, sub(ONE, u)), ZERO), high = max(mul(gross, add(ONE, u)), ZERO);
  const dec = pack.output.decimals, show = r => toDecimal(r, dec, 'FLOOR');
  const components = {};
  for (const k of ['baseline_emissions', 'project_emissions', 'leakage', 'gross_reductions']) components[k] = {exact: toFraction(computed[k]), display: show(computed[k])};
  components.uncertainty_deduction = {exact: toFraction(sub(gross, low)), display: toDecimal(sub(gross, low), dec, 'CEIL'), relative_half_width: pack.parameters[pack.uncertainty.relative_half_width_param].value};
  // Input evidence binding, for the dependency graph: which evidence types support which inputs.
  const dependencies = {inputs: Object.fromEntries(Object.keys(pack.inputs).sort().filter(n => values[n] !== undefined).map(n => [n, {evidence: activity.evidence.filter(x => pack.inputs[n].evidence.includes(x.type)).map(x => x.evidence_id).sort()}])),
    parameters: analysis.used_params, formulas: analysis.deps};
  return done('COMPUTED', {conditions, components,
    range: {low: toDecimal(low, dec, 'FLOOR'), high: toDecimal(high, dec, 'CEIL'), basis: pack.uncertainty.treatment},
    quantity: {value: toDecimal(low, dec, 'FLOOR'), exact: toFraction(low), unit: pack.output.unit, decimals: dec, rounding: pack.output.rounding, kind: QUANTITY_KIND},
    trace, dependencies});
}
