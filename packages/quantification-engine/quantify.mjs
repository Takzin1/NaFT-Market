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

// ---------------------------------------------------------------- node-level steps
// quantify() is the composition of these steps; the evidence DAG (packages/evidence-graph/carbon-dag.mjs)
// evaluates the same steps one node at a time, so the differential and the full computation share one rule set.

/** One declared input: {state: OK | MISSING | INVALID | ABSENT_OPTIONAL, value}. */
export function inputStep(pack, analysis, name, raw) {
  const d = pack.inputs[name];
  if (raw === undefined || raw === null) return {state: d.required || analysis.used_inputs.includes(name) ? 'MISSING' : 'ABSENT_OPTIONAL', value: null};
  if (d.kind === 'boolean') return typeof raw === 'boolean' ? {state: 'OK', value: raw} : {state: 'INVALID', value: null};
  if (d.kind === 'enum') return d.values.includes(raw) ? {state: 'OK', value: raw} : {state: 'INVALID', value: null};
  try {
    const r = parseRational(raw, 'INVALID_INPUT');
    return d.min !== undefined && cmp(r, parseRational(d.min)) < 0 ? {state: 'INVALID', value: null} : {state: 'OK', value: r};
  } catch { return {state: 'INVALID', value: null}; }
}
/** Monitoring period: calendar days, both ends included. {state: OK | INVALID_DATES | OUT_OF_RANGE, days}. */
export function monitoringStep(pack, monitoring) {
  const s = dayNumber(monitoring.start), e = dayNumber(monitoring.end);
  if (s === null || e === null || e < s) return {state: 'INVALID_DATES', days: null};
  const days = e - s + 1;
  return {state: days < pack.monitoring_period.min_days || days > pack.monitoring_period.max_days ? 'OUT_OF_RANGE' : 'OK', days};
}
/** Required evidence types that are absent. */
export function evidenceStep(pack, evidence) {
  const types = new Set(evidence.map(x => x.type));
  return pack.evidence_requirements.filter(r => r.required && !types.has(r.type)).map(r => r.type);
}
export function parameterValue(pack, name) {
  const d = pack.parameters[name];
  if (!d || d.value === null) fail('PARAMETER_CONFIG_REQUIRED:' + name, 422);
  return parseRational(d.value);
}
export function conditionStep(pack, c, value) { return testCondition(c, value, c.param !== undefined ? parameterValue(pack, c.param) : undefined) ? 'PASS' : 'FAIL'; }
/**
 * The status gate, in the fixed order of the module comment. `parts` holds the step results:
 * {inputs: {name: inputStep}, undeclared: [names], monitoring: monitoringStep, missing_evidence: [types], conditions: [{id, result}]}.
 */
export function gateStep(parts) {
  const names = Object.keys(parts.inputs).sort();
  const missing = names.filter(n => parts.inputs[n].state === 'MISSING');
  if (missing.length) return {status: 'MISSING_INPUT', reasons: missing.map(n => 'INPUT_MISSING:' + n)};
  const invalid = names.filter(n => parts.inputs[n].state === 'INVALID');
  if (invalid.length || parts.undeclared.length) return {status: 'INVALID_INPUT', reasons: invalid.map(n => 'INPUT_INVALID:' + n).concat(parts.undeclared.map(n => 'INPUT_UNDECLARED:' + n))};
  if (parts.monitoring.state === 'INVALID_DATES') return {status: 'INVALID_MONITORING_PERIOD', reasons: ['MONITORING_DATES_INVALID']};
  if (parts.monitoring.state === 'OUT_OF_RANGE') return {status: 'INVALID_MONITORING_PERIOD', reasons: ['MONITORING_DAYS_OUT_OF_RANGE:' + parts.monitoring.days]};
  if (parts.missing_evidence.length) return {status: 'MISSING_EVIDENCE', reasons: parts.missing_evidence.map(t => 'EVIDENCE_MISSING:' + t)};
  const failed = parts.conditions.filter(c => c.result === 'FAIL');
  if (failed.length) return {status: 'NOT_APPLICABLE', reasons: failed.map(c => 'CONDITION_FAILED:' + c.id)};
  return {status: 'COMPUTED', reasons: []};
}
/** Uncertainty and output rounding from the gross reductions. */
export function resultStep(pack, gross) {
  const u = parameterValue(pack, pack.uncertainty.relative_half_width_param);
  if (isNegative(u) || cmp(u, ONE) > 0) fail('UNCERTAINTY_OUT_OF_RANGE', 422);
  const low = max(mul(gross, sub(ONE, u)), ZERO), high = max(mul(gross, add(ONE, u)), ZERO), dec = pack.output.decimals;
  return {low, high, deduction: sub(gross, low),
    range: {low: toDecimal(low, dec, 'FLOOR'), high: toDecimal(high, dec, 'CEIL'), basis: pack.uncertainty.treatment},
    quantity: {value: toDecimal(low, dec, 'FLOOR'), exact: toFraction(low), unit: pack.output.unit, decimals: dec, rounding: pack.output.rounding, kind: QUANTITY_KIND}};
}

const once = f => { let done = false, v; return () => { if (!done) { v = f(); done = true; } return v; }; };
const value = x => typeof x === 'function' ? x() : x;

/**
 * Builds the result record from the step results. quantify() passes the steps as functions that run on
 * demand; the evidence DAG passes the values of its nodes. Both therefore produce the same record.
 * `steps`: {inputs: {name: inputStep}, monitoring: monitoringStep, early: gateStep without conditions,
 * conditions: [{id, input, op, result}], gate: gateStep with conditions, computed: {formula: rational}}.
 * `conditions`, `gate` and `computed` are read only when the earlier gate passed.
 */
export function composeResult(ref, entry, activity, steps) {
  const base = {schema: RESULT_SCHEMA, calculation_version: CALCULATION_VERSION, kind: QUANTITY_KIND, boundary: QUANTIFICATION_BOUNDARY,
    activity_id: activity.activity_id, methodology: {methodology_id: ref.methodology_id, methodology_version: ref.methodology_version, pack_hash: null, provenance: null},
    inputs_hash: hashObject(activity.inputs), monitoring: {start: activity.monitoring.start, end: activity.monitoring.end, days: null},
    evidence_root: evidenceRoot(activity.evidence), evidence_count: activity.evidence.length};
  const done = (status, extra = {}) => {
    const out = {...base, status, reasons: [], conditions: [], components: null, range: null, quantity: null, trace: [], dependencies: null, ...extra};
    out.result_hash = hashObject(out);
    return out;
  };
  if (!entry) return done('UNKNOWN_METHODOLOGY', {reasons: ['METHODOLOGY_VERSION_NOT_IN_REGISTRY']});
  const {pack, pack_hash: packHash, analysis} = entry;
  base.methodology = {methodology_id: pack.methodology_id, methodology_version: pack.methodology_version, pack_hash: packHash, provenance: pack.provenance};
  if (pack.status !== 'EXECUTABLE') return done(pack.status, {reasons: [pack.status_reason].concat(analysis.config_required.map(p => 'PARAMETER_CONFIG_REQUIRED:' + p))});
  const inputs = value(steps.inputs), monitoring = value(steps.monitoring), early = value(steps.early);
  // The result reports the day count once the inputs are accepted and the dates parse (also when out of range).
  if (early.status !== 'MISSING_INPUT' && early.status !== 'INVALID_INPUT' && monitoring.state !== 'INVALID_DATES') base.monitoring.days = monitoring.days;
  if (early.status !== 'COMPUTED') return done(early.status, {reasons: early.reasons});
  const conditions = value(steps.conditions), gate = value(steps.gate);
  if (gate.status !== 'COMPUTED') return done(gate.status, {conditions, reasons: gate.reasons});
  const computed = value(steps.computed), dec = pack.output.decimals;
  const trace = analysis.order.map(name => ({formula: name, expression_hash: expressionHash(pack.formulas[name]), value: toFraction(computed[name]), reads: analysis.deps[name]}));
  const out = resultStep(pack, computed.gross_reductions);
  const components = {};
  for (const k of ['baseline_emissions', 'project_emissions', 'leakage', 'gross_reductions']) components[k] = {exact: toFraction(computed[k]), display: toDecimal(computed[k], dec, 'FLOOR')};
  components.uncertainty_deduction = {exact: toFraction(out.deduction), display: toDecimal(out.deduction, dec, 'CEIL'), relative_half_width: pack.parameters[pack.uncertainty.relative_half_width_param].value};
  // Input evidence binding, for the dependency graph: which evidence supports which inputs.
  const dependencies = {inputs: Object.fromEntries(Object.keys(pack.inputs).sort().filter(n => inputs[n].state === 'OK').map(n => [n, {evidence: activity.evidence.filter(x => pack.inputs[n].evidence.includes(x.type)).map(x => x.evidence_id).sort()}])),
    parameters: analysis.used_params, formulas: analysis.deps};
  return done('COMPUTED', {conditions, components, range: out.range, quantity: out.quantity, trace, dependencies});
}
/** Numeric and enum values of the accepted inputs, plus the derived monitoring_days. */
export function inputValues(inputs, monitoring) {
  const values = {monitoring_days: rat(BigInt(monitoring.days))};
  for (const [n, st] of Object.entries(inputs)) if (st.state === 'OK') values[n] = st.value;
  return values;
}
export function formulaEnv(pack, values, computed) {
  return {input: n => { const v = values[n]; if (!v || typeof v !== 'object') fail('INPUT_NOT_NUMERIC:' + n, 422); return v; }, param: n => parameterValue(pack, n), ref: n => computed[n]};
}

export function quantify(registry, ref, activity) {
  checkActivity(activity);
  const entry = registry.get(ref.methodology_id, ref.methodology_version);
  if (!entry || entry.pack.status !== 'EXECUTABLE') return composeResult(ref, entry, activity, {});
  const {pack, analysis} = entry;
  const inputs = {};
  for (const name of Object.keys(pack.inputs).sort()) inputs[name] = inputStep(pack, analysis, name, activity.inputs[name]);
  const undeclared = Object.keys(activity.inputs).filter(n => !Object.hasOwn(pack.inputs, n)).sort();
  const monitoring = monitoringStep(pack, activity.monitoring), missingEvidence = evidenceStep(pack, activity.evidence);
  const early = gateStep({inputs, undeclared, monitoring, missing_evidence: missingEvidence, conditions: []});
  // Conditions are evaluated only when the earlier groups pass (their inputs are then present and valid).
  const values = once(() => inputValues(inputs, monitoring));
  const conditions = once(() => pack.applicable_conditions.map(c => ({id: c.id, input: c.input, op: c.op, result: conditionStep(pack, c, values()[c.input])})));
  const gate = once(() => gateStep({inputs, undeclared, monitoring, missing_evidence: missingEvidence, conditions: conditions()}));
  const computed = once(() => {
    const out = {}, env = formulaEnv(pack, values(), out);
    for (const name of analysis.order) out[name] = evaluateExpression(pack.formulas[name], env);
    return out;
  });
  return composeResult(ref, entry, activity, {inputs, monitoring, early, conditions, gate, computed});
}
