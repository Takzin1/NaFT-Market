#!/usr/bin/env node
/**
 * Offline verifier for a credit verification package, version 2 (nftm-credit-verification-package/2).
 *
 *   node tools/credit-verifier/verify-credit-package.mjs <package.json> --trusted-keys <keys.json> [--pins <pins.json>] [--out <report.json>] [--strict]
 *
 * keys.json is the verifier's own list, {"<key_id>": "<base64url Ed25519 public key>"}, obtained by a separate channel. The
 * public key inside a package is never trusted on its own. pins.json is optional: values the buyer pinned by a separate
 * channel, {"evidence_root", "result_hash", "pack_hash", "history_entry"} (each a hex string; history_entry is an entry
 * hash seen earlier that must still be in the history chain). A signer that holds the key can produce a package that is
 * internally consistent and false; only values pinned elsewhere can show that it differs from what was published before. Exit code: 0 PASS (or PASS_WITH_WARNINGS without --strict),
 * 1 FAIL, 2 usage or input error. The report is printed as JSON.
 *
 * This file is self-contained: it imports only Node built-ins and shares no code with the market. It has its own
 * canonical JSON, SHA-256 Merkle tree (RFC 6962), Ed25519 check, exact rational arithmetic and evaluator for the
 * methodology formulas, so that it can be copied out of the repository and still check a package. The rules it encodes
 * (number formats, rounding, hash inputs) are those documented in docs/BUYER_VERIFICATION_V2.md.
 *
 * What a PASS shows and does not show is in BOUNDARY below and in every report.
 */
import {createHash, createPublicKey, verify as edVerify} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

export const VERIFIER_VERSION = 'nftm-credit-verifier/2.0.0';
export const REPORT_SCHEMA = 'nftm-credit-package-verification/2';
export const SUPPORTED_SCHEMA = 'nftm-credit-verification-package/2';
const SIGNATURE_SCHEMA = 'nftm-credit-package-signature/2';
export const SECTIONS = Object.freeze(['credit', 'methodology', 'activity', 'evidence', 'quantification', 'uncertainty', 'lineage', 'history', 'reconciliation', 'trades']);
const EDGE_TYPES = new Set(['derived_from', 'depends_on', 'verified_by', 'supersedes', 'references']);
// Node type by id prefix in the evidence DAG (par: is PARAMETER or EMISSION_FACTOR, from the parameter's role in the pack).
const NODE_TYPES = Object.freeze({act: 'ACTIVITY_RECORD', ev: 'RAW_EVIDENCE', mth: 'METHODOLOGY', in: 'INPUT', mon: 'CHECK', evt: 'CHECK', int: 'CHECK', early: 'CHECK', gate: 'CHECK',
  cond: 'CONDITION', calc: 'CALCULATION', res: 'CALCULATION_RESULT', ver: 'VERIFICATION_RESULT', crd: 'CREDIT', trd: 'TRADE_RECORD'});
const LEGAL_RIGHTS_BASIS = 'NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS';
const TREE = 'RFC6962_SHA256_LEAVES_SORTED_BY_EVIDENCE_ID';
const HISTORY_GENESIS = '0'.repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;
export const BOUNDARY = 'A PASS shows byte integrity against keys you trust, documents that hash to the recorded evidence root, an independent recomputation '
  + 'that equals the recorded result, and an internally consistent history, lineage and registry reconciliation. It does not show that any observation is '
  + 'true, that the methodology is scientifically valid, that anyone holds a right on a registry, or that the credit is certified.';

// ---- canonical JSON, hashes, Merkle tree -------------------------------------------------------------------------
export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(x => canonical(x === undefined ? null : x)).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
const sha = text => createHash('sha256').update(text).digest('hex');
const hashOf = v => sha(canonical(v));
const H = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const leafHash = hex => H(Buffer.from([0]), Buffer.from(hex, 'hex'));
function merkleRoot(hexLeaves) {
  if (!hexLeaves.length) return sha('');
  const root = leaves => { if (leaves.length === 1) return leaves[0]; let k = 1; while (k * 2 < leaves.length) k *= 2; return H(Buffer.from([1]), root(leaves.slice(0, k)), root(leaves.slice(k))); };
  return root(hexLeaves.map(leafHash)).toString('hex');
}
function verifyProof(leafHex, index, size, path, expected) {
  if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size || !Array.isArray(path) || !path.every(p => HEX64.test(p))) return false;
  let fn = index, sn = size - 1, r = leafHash(leafHex);
  for (const p of path) {
    if (sn === 0) return false;
    const sib = Buffer.from(p, 'hex');
    if (fn % 2 === 1 || fn === sn) { r = H(Buffer.from([1]), sib, r); if (fn % 2 === 0) while (fn % 2 === 0 && fn !== 0) { fn >>= 1; sn >>= 1; } } else r = H(Buffer.from([1]), r, sib);
    fn >>= 1; sn >>= 1;
  }
  return sn === 0 && r.toString('hex') === expected;
}
const keyIdOf = pub => 'ed25519-' + sha(Buffer.from(pub, 'base64url')).slice(0, 24);

// ---- exact rationals -----------------------------------------------------------------------------------------------
const babs = x => x < 0n ? -x : x;
const gcd = (a, b) => { a = babs(a); b = babs(b); while (b) [a, b] = [b, a % b]; return a; };
const R = (n, d = 1n) => { if (d === 0n) throw new Error('DIVISION_BY_ZERO'); if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d) || 1n; return {n: n / g, d: d / g}; };
const radd = (a, b) => R(a.n * b.d + b.n * a.d, a.d * b.d), rsub = (a, b) => R(a.n * b.d - b.n * a.d, a.d * b.d);
const rmul = (a, b) => R(a.n * b.n, a.d * b.d), rdiv = (a, b) => R(a.n * b.d, a.d * b.n);
const rcmp = (a, b) => { const x = a.n * b.d - b.n * a.d; return x < 0n ? -1 : x > 0n ? 1 : 0; };
const ZERO = R(0n), ONE = R(1n);
const DECIMAL = /^(-)?(0|[1-9][0-9]{0,39})(?:\.([0-9]{1,30}))?$/, FRACTION = /^(-)?(0|[1-9][0-9]{0,1200})\/([1-9][0-9]{0,1200})$/;
function parseNumber(text) {
  if (typeof text !== 'string') throw new Error('NOT_A_NUMBER');
  let m = DECIMAL.exec(text);
  if (m) { const f = m[3] || ''; return R(BigInt(m[2] + f) * (m[1] ? -1n : 1n), 10n ** BigInt(f.length)); }
  m = FRACTION.exec(text);
  if (m) return R(BigInt(m[2]) * (m[1] ? -1n : 1n), BigInt(m[3]));
  throw new Error('NOT_A_NUMBER');
}
const fraction = a => a.d === 1n ? a.n.toString() : a.n + '/' + a.d;
/** Rounds to `places` decimals towards -infinity (FLOOR) or +infinity (CEIL) and prints with exactly `places` decimals. */
function decimal(a, places, mode) {
  const num = a.n * 10n ** BigInt(places);
  let q = num / a.d; const r = num % a.d;
  if (r !== 0n) { if (mode === 'FLOOR' && num < 0n) q -= 1n; if (mode === 'CEIL' && num > 0n) q += 1n; }
  const neg = q < 0n, x = babs(q), s = 10n ** BigInt(places);
  return (neg ? '-' : '') + (x / s).toString() + (places ? '.' + (x % s).toString().padStart(places, '0') : '');
}

// ---- independent evaluation of a methodology pack ------------------------------------------------------------------
function dayNumber(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || '');
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]), d = new Date(t);
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? t / 86400000 : null;
}
/** Status, inputs, conditions, every formula value, quantity and range of one activity under one pack. */
export function evaluatePack(pack, activity, evidence) {
  if (!pack) return {status: 'UNKNOWN_METHODOLOGY'};
  if (pack.status !== 'EXECUTABLE') return {status: pack.status};
  const used = new Set(pack.applicable_conditions.map(c => c.input));
  const collect = e => { if ('input' in e) used.add(e.input); for (const a of e.args || []) collect(a); };
  for (const f of Object.values(pack.formulas)) collect(f);
  const values = {}, inputs = {}, missing = [], invalid = [];
  for (const name of Object.keys(pack.inputs).sort()) {
    const d = pack.inputs[name], v = activity.inputs[name];
    if (v === undefined || v === null) { if (d.required || used.has(name)) missing.push(name); continue; }
    if (d.kind === 'boolean') { if (typeof v === 'boolean') values[name] = v; else invalid.push(name); }
    else if (d.kind === 'enum') { if (d.values.includes(v)) values[name] = v; else invalid.push(name); }
    else { try { const x = parseNumber(v); if (d.min !== undefined && rcmp(x, parseNumber(d.min)) < 0) invalid.push(name); else values[name] = x; } catch { invalid.push(name); } }
    if (name in values) inputs[name] = values[name];
  }
  const undeclared = Object.keys(activity.inputs).filter(n => !Object.hasOwn(pack.inputs, n));
  if (missing.length) return {status: 'MISSING_INPUT'};
  if (invalid.length || undeclared.length) return {status: 'INVALID_INPUT'};
  const s = dayNumber(activity.monitoring.start), e = dayNumber(activity.monitoring.end);
  if (s === null || e === null || e < s) return {status: 'INVALID_MONITORING_PERIOD'};
  const days = e - s + 1;
  if (days < pack.monitoring_period.min_days || days > pack.monitoring_period.max_days) return {status: 'INVALID_MONITORING_PERIOD', days};
  values.monitoring_days = R(BigInt(days));
  const types = new Set(evidence.map(x => x.type));
  if (pack.evidence_requirements.some(r => r.required && !types.has(r.type))) return {status: 'MISSING_EVIDENCE', days};
  const param = n => parseNumber(pack.parameters[n].value);
  const test = (c, v) => {
    const operand = c.param !== undefined ? param(c.param) : c.value;
    if (c.op === 'in') return c.values.includes(v);
    if (typeof v === 'boolean' || typeof v === 'string' || typeof operand === 'boolean' || (typeof operand === 'string' && !/^-?[0-9]/.test(operand))) return c.op === 'eq' ? v === operand : c.op === 'neq' ? v !== operand : false;
    const k = rcmp(v, typeof operand === 'object' ? operand : parseNumber(operand));
    return {eq: k === 0, neq: k !== 0, gt: k > 0, gte: k >= 0, lt: k < 0, lte: k <= 0}[c.op];
  };
  const conditions = pack.applicable_conditions.map(c => ({id: c.id, input: c.input, op: c.op, result: test(c, values[c.input]) ? 'PASS' : 'FAIL'}));
  if (conditions.some(c => c.result === 'FAIL')) return {status: 'NOT_APPLICABLE', days, conditions};
  const cache = {};
  const evaluate = x => {
    if ('const' in x) return parseNumber(x.const);
    if ('input' in x) return values[x.input];
    if ('param' in x) return param(x.param);
    if ('ref' in x) return formula(x.ref);
    const a = x.args.map(evaluate);
    switch (x.op) {
      case 'add': return a.reduce(radd); case 'mul': return a.reduce(rmul);
      case 'min': return a.reduce((p, q) => rcmp(p, q) <= 0 ? p : q); case 'max': return a.reduce((p, q) => rcmp(p, q) >= 0 ? p : q);
      case 'sub': return rsub(a[0], a[1]); case 'div': return rdiv(a[0], a[1]);
      case 'max0': return rcmp(a[0], ZERO) >= 0 ? a[0] : ZERO;
      default: throw new Error('OPERATOR_UNSUPPORTED:' + x.op);
    }
  };
  const formula = name => { if (!(name in cache)) cache[name] = evaluate(pack.formulas[name]); return cache[name]; };
  for (const name of Object.keys(pack.formulas)) formula(name);
  const gross = formula('gross_reductions'), u = param(pack.uncertainty.relative_half_width_param);
  const low = rcmp(rmul(gross, rsub(ONE, u)), ZERO) > 0 ? rmul(gross, rsub(ONE, u)) : ZERO, high = rcmp(rmul(gross, radd(ONE, u)), ZERO) > 0 ? rmul(gross, radd(ONE, u)) : ZERO;
  const dec = pack.output.decimals;
  return {status: 'COMPUTED', days, conditions, inputs, formulas: cache, parameters: Object.fromEntries(Object.keys(pack.parameters).filter(n => pack.parameters[n].value !== null).map(n => [n, param(n)])),
    quantity: {value: decimal(low, dec, 'FLOOR'), exact: fraction(low)}, range: {low: decimal(low, dec, 'FLOOR'), high: decimal(high, dec, 'CEIL')},
    deduction: {exact: fraction(rsub(gross, low)), display: decimal(rsub(gross, low), dec, 'CEIL')},
    components: Object.fromEntries(['baseline_emissions', 'project_emissions', 'leakage', 'gross_reductions'].map(k => [k, {exact: fraction(formula(k)), display: decimal(formula(k), dec, 'FLOOR')}]))};
}

// ---- the checks ----------------------------------------------------------------------------------------------------
const checkOf = (name, status, detail = null) => ({check: name, status, detail});

/** Verifies a parsed package against the verifier's own trusted keys. Returns the report. */
export function verifyCreditPackage(pkg, {trustedKeys = {}, pins = {}} = {}) {
  const checks = [], add = (name, status, detail) => checks.push(checkOf(name, status, detail));
  const p = pkg && typeof pkg === 'object' ? pkg : {};
  if (p.schema !== SUPPORTED_SCHEMA) {
    add('PACKAGE_SCHEMA', 'FAIL', {code: 'UNSUPPORTED_PACKAGE_VERSION', found: p.schema ?? null, supported: SUPPORTED_SCHEMA});
    return report(checks, p);
  }
  add('PACKAGE_SCHEMA', 'PASS');
  // Manifest: every section present, nothing extra, each hash right.
  const m = p.manifest || {}, sections = p.sections && typeof p.sections === 'object' ? p.sections : {};
  const listed = Array.isArray(m.sections) ? m.sections : [];
  const missing = SECTIONS.filter(s => !Object.hasOwn(sections, s) || !listed.some(x => x.name === s));
  const extra = Object.keys(sections).filter(s => !SECTIONS.includes(s)).concat(listed.map(x => x.name).filter(s => !SECTIONS.includes(s)));
  const wrong = listed.filter(x => SECTIONS.includes(x.name) && Object.hasOwn(sections, x.name) && hashOf(sections[x.name]) !== x.sha256).map(x => x.name);
  add('MANIFEST', missing.length || extra.length || wrong.length || m.schema !== SUPPORTED_SCHEMA ? 'FAIL' : 'PASS', missing.length || extra.length || wrong.length ? {missing, unexpected: extra, hash_differs: wrong} : null);
  // Signature over the manifest hash with a key from the verifier's own list.
  const sg = p.signature || {}, trusted = trustedKeys[sg.key_id];
  let sigOk = false, sigDetail = null;
  if (typeof trusted !== 'string' || keyIdOf(trusted) !== sg.key_id) sigDetail = 'KEY_NOT_IN_TRUSTED_LIST';
  else if (sg.manifest_hash !== hashOf(m) || sg.package_id !== m.package_id || sg.schema !== SIGNATURE_SCHEMA) sigDetail = 'SIGNED_HEADER_DOES_NOT_MATCH_MANIFEST';
  else {
    try {
      const key = createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: trusted}, format: 'jwk'});
      sigOk = edVerify(null, Buffer.from(canonical({schema: sg.schema, package_id: sg.package_id, manifest_hash: sg.manifest_hash, key_id: sg.key_id, signed_at_ms: sg.signed_at_ms})), key, Buffer.from(sg.signature || '', 'base64url'));
    } catch { sigOk = false; }
    if (!sigOk) sigDetail = 'SIGNATURE_INVALID';
  }
  add('SIGNATURE', sigOk ? 'PASS' : 'FAIL', sigDetail);
  if (missing.length) return report(checks, p);
  // A section that is not an object, or one that lacks a field a check reads, fails the package instead of stopping the verifier.
  const malformed = SECTIONS.filter(s => s !== 'uncertainty' && (sections[s] === null || typeof sections[s] !== 'object' || Array.isArray(sections[s])));
  if (malformed.length) { add('SECTION_STRUCTURE', 'FAIL', {code: 'SECTION_NOT_AN_OBJECT', sections: malformed}); return report(checks, p); }
  try { checkSections(sections, add, pins && typeof pins === 'object' ? pins : {}); }
  catch (e) { add('SECTION_STRUCTURE', 'FAIL', {code: 'SECTION_MALFORMED', error: String((e && e.message) || e).slice(0, 200)}); }
  return report(checks, p);
}

/** Pins the verifier accepts: values the buyer obtained by a separate channel (an earlier package, a registry entry, an attestation statement). */
export const PIN_KEYS = Object.freeze(['evidence_root', 'result_hash', 'pack_hash', 'history_entry']);

function checkSections(sections, add, pins) {
  const {credit, methodology, activity, evidence, quantification, uncertainty, lineage, history, reconciliation, trades} = sections;
  const result = quantification.result || {};
  // Evidence: document hashes, Merkle root, inclusion proofs.
  const leaves = evidence.leaves || [], docs = evidence.documents || [];
  const docProblems = [];
  const sorted = leaves.slice().sort((a, b) => a.evidence_id < b.evidence_id ? -1 : a.evidence_id > b.evidence_id ? 1 : 0);
  if (canonical(sorted) !== canonical(leaves)) docProblems.push('LEAVES_NOT_SORTED_BY_EVIDENCE_ID');
  if (docs.length !== leaves.length) docProblems.push('DOCUMENT_COUNT_DIFFERS');
  leaves.forEach((l, i) => {
    const d = docs[i];
    if (!d || d.evidence_id !== l.evidence_id) docProblems.push('DOCUMENT_MISSING:' + l.evidence_id);
    else { if (hashOf(d) !== l.sha256) docProblems.push('DOCUMENT_HASH_DIFFERS:' + l.evidence_id); if (d.type !== l.type) docProblems.push('DOCUMENT_TYPE_DIFFERS:' + l.evidence_id); if (d.synthetic !== true) docProblems.push('DOCUMENT_NOT_MARKED_SYNTHETIC:' + l.evidence_id); }
  });
  add('EVIDENCE_DOCUMENTS', docProblems.length ? 'FAIL' : 'PASS', docProblems.length ? docProblems : null);
  const root = leaves.every(l => HEX64.test(l.sha256 || '')) ? merkleRoot(leaves.map(l => l.sha256)) : null;
  const roots = {computed: root, evidence_section: evidence.evidence_root, credit: credit.evidence_root, result: result.evidence_root};
  add('EVIDENCE_ROOT', root && Object.values(roots).every(x => x === root) ? 'PASS' : 'FAIL', root && Object.values(roots).every(x => x === root) ? {root} : roots);
  const badProofs = leaves.filter((l, i) => { const pr = (evidence.proofs || []).find(x => x.evidence_id === l.evidence_id); return !pr || pr.index !== i || pr.size !== leaves.length || !verifyProof(l.sha256, pr.index, pr.size, pr.path, root); }).map(l => l.evidence_id);
  add('EVIDENCE_PROOFS', badProofs.length ? 'FAIL' : 'PASS', badProofs.length ? {invalid: badProofs} : {proofs: leaves.length});
  // Methodology pack: hash, reference, newer versions.
  const pack = methodology.pack;
  const packHash = pack ? hashOf(pack) : null;
  const ref = activity.methodology || {};
  const packOk = pack && packHash === methodology.pack_hash && pack.methodology_id === ref.methodology_id && pack.methodology_version === ref.methodology_version
    && (result.methodology || {}).pack_hash === packHash && canonical(credit.methodology) === canonical(ref);
  add('METHODOLOGY_PACK', packOk ? 'PASS' : 'FAIL', packOk ? {methodology: ref.methodology_id + '@' + ref.methodology_version, pack_hash: packHash} : {computed: packHash, declared: methodology.pack_hash, result: (result.methodology || {}).pack_hash});
  const known = Array.isArray(methodology.known_versions) ? methodology.known_versions : [];
  // A version is newer when its chain of `supersedes` reaches the version used.
  const supersedes = new Map(known.map(k => [k.methodology_version, k.supersedes]));
  const reaches = v => { const seen = new Set(); for (let x = supersedes.get(v); x != null && !seen.has(x); x = supersedes.get(x)) { if (x === ref.methodology_version) return true; seen.add(x); } return false; };
  const newer = known.filter(k => k.methodology_version !== ref.methodology_version && reaches(k.methodology_version)).map(k => k.methodology_version);
  add('METHODOLOGY_VERSION', newer.length ? 'WARN' : 'PASS', newer.length ? {code: 'NEWER_METHODOLOGY_VERSION_KNOWN', used: ref.methodology_version, newer,
    note: 'The package is checked against the pinned version it was quantified with. A newer version may give a different result.'} : {used: ref.methodology_version});
  // Independent recomputation.
  let ind = null;
  try { ind = pack ? evaluatePack(pack, activity, leaves) : null; } catch (e) { ind = {status: 'EVALUATION_ERROR', error: e.message}; }
  const recompute = [];
  if (!ind || ind.status !== result.status) recompute.push({field: 'status', independent: ind ? ind.status : null, package: result.status});
  else if (ind.status === 'COMPUTED') {
    if ((result.monitoring || {}).days !== ind.days) recompute.push({field: 'monitoring.days', independent: ind.days, package: (result.monitoring || {}).days});
    for (const k of Object.keys(ind.components)) if (canonical((result.components || {})[k]) !== canonical(ind.components[k])) recompute.push({field: 'components.' + k, independent: ind.components[k], package: (result.components || {})[k]});
    const ud = (result.components || {}).uncertainty_deduction || {};
    if (ud.exact !== ind.deduction.exact || ud.display !== ind.deduction.display) recompute.push({field: 'components.uncertainty_deduction', independent: ind.deduction, package: ud});
    if (!result.quantity || result.quantity.value !== ind.quantity.value || result.quantity.exact !== ind.quantity.exact) recompute.push({field: 'quantity', independent: ind.quantity, package: result.quantity});
    if (!result.range || result.range.low !== ind.range.low || result.range.high !== ind.range.high) recompute.push({field: 'range', independent: ind.range, package: result.range});
    for (const t of result.trace || []) if (!(t.formula in ind.formulas) || fraction(ind.formulas[t.formula]) !== t.value) recompute.push({field: 'trace.' + t.formula, independent: t.formula in ind.formulas ? fraction(ind.formulas[t.formula]) : null, package: t.value});
    for (const c of result.conditions || []) { const x = ind.conditions.find(y => y.id === c.id); if (!x || x.result !== c.result) recompute.push({field: 'conditions.' + c.id, independent: x ? x.result : null, package: c.result}); }
  }
  add('RECOMPUTATION', recompute.length ? 'FAIL' : 'PASS', recompute.length ? recompute : {status: ind.status, quantity: ind.quantity ? ind.quantity.value : null, unit: (result.quantity || {}).unit || null});
  const {result_hash: rh, ...rest} = result;
  const resultOk = hashOf(rest) === rh && result.inputs_hash === hashOf(activity.inputs) && result.activity_id === activity.activity_id
    && canonical({start: (result.monitoring || {}).start, end: (result.monitoring || {}).end}) === canonical({start: activity.monitoring.start, end: activity.monitoring.end});
  add('RESULT_HASH', resultOk ? 'PASS' : 'FAIL', resultOk ? {result_hash: rh} : {declared: rh, computed: hashOf(rest), inputs_hash_ok: result.inputs_hash === hashOf(activity.inputs)});
  // The attested result is the current one.
  const att = credit.verification ? credit.verification.attested_result_hash : null;
  const lastVerify = (history.entries || []).filter(e => ['VERIFY', 'REFRESH_VERIFICATION'].includes(e.transition)).at(-1);
  const histAtt = lastVerify && lastVerify.evidence ? lastVerify.evidence.attested_result_hash : null;
  if (!att) add('ATTESTATION', 'WARN', {code: 'NOT_VERIFIED'});
  else add('ATTESTATION', att === rh && histAtt === att ? 'PASS' : 'FAIL', att === rh && histAtt === att ? {attested_result_hash: att, verifier_tenant: credit.verification.verifier_tenant}
    : {code: att !== rh ? 'VERIFIED_RESULT_IS_NOT_CURRENT' : 'ATTESTATION_NOT_IN_HISTORY', attested: att, current: rh, history: histAtt});
  // Uncertainty section is the result's.
  if (result.status !== 'COMPUTED') add('UNCERTAINTY', uncertainty === null ? 'PASS' : 'FAIL', null);
  else {
    const ud = result.components.uncertainty_deduction;
    const ok = uncertainty && canonical(uncertainty.range) === canonical(result.range) && uncertainty.relative_half_width === ud.relative_half_width && canonical(uncertainty.deduction) === canonical(ud)
      && pack && uncertainty.relative_half_width === pack.parameters[pack.uncertainty.relative_half_width_param].value && uncertainty.treatment === pack.uncertainty.treatment
      && uncertainty.quantity_is_lower_bound === (uncertainty.treatment === 'CONSERVATIVE_LOWER_BOUND' && result.quantity.value === result.range.low);
    add('UNCERTAINTY', ok ? 'PASS' : 'FAIL', ok ? {range: result.range, relative_half_width: ud.relative_half_width, treatment: uncertainty.treatment} : null);
  }
  // History chain.
  const entries = Array.isArray(history.entries) ? history.entries : [];
  let prev = HISTORY_GENESIS, histProblem = null;
  entries.forEach((e, i) => {
    if (histProblem) return;
    const {entry_hash: eh, ...body} = e;
    if (body.seq !== i + 1 || body.prev_hash !== prev || body.credit_id !== credit.credit_id) histProblem = 'HISTORY_CHAIN_BROKEN:' + (i + 1);
    else if (hashOf(body) !== eh) histProblem = 'HISTORY_ENTRY_ALTERED:' + (i + 1);
    prev = eh;
  });
  if (!histProblem && entries.length && entries.at(-1).to !== credit.state) histProblem = 'STATE_NOT_FROM_HISTORY';
  if (!histProblem && history.head !== prev) histProblem = 'HISTORY_HEAD_DIFFERS';
  add('HISTORY_CHAIN', !entries.length || histProblem ? 'FAIL' : 'PASS', histProblem || {entries: entries.length, head: prev});
  // Lineage structure and the values the verifier can recompute.
  const nodes = new Map((lineage.nodes || []).map(n => [n.id, n]));
  const struct = [];
  if (nodes.size !== (lineage.nodes || []).length) struct.push('DUPLICATE_NODE_ID');
  if (!nodes.has(lineage.root)) struct.push('ROOT_MISSING');
  for (const e of lineage.edges || []) { if (!EDGE_TYPES.has(e.type)) struct.push('EDGE_TYPE_UNKNOWN:' + e.type); if (!nodes.has(e.from) || !nodes.has(e.to)) struct.push('EDGE_ENDPOINT_MISSING:' + e.from + '>' + e.to); }
  const out = new Map(); for (const e of lineage.edges || []) if (e.type !== 'supersedes') (out.get(e.from) || out.set(e.from, []).get(e.from)).push(e.to);
  const color = new Map(), cyclic = id => { if (color.get(id) === 1) return true; if (color.get(id) === 2) return false; color.set(id, 1); for (const t of out.get(id) || []) if (cyclic(t)) return true; color.set(id, 2); return false; };
  if ([...nodes.keys()].some(cyclic)) struct.push('CYCLE');
  const evNodes = [...nodes.values()].filter(n => n.type === 'RAW_EVIDENCE').map(n => n.id.slice(3)).sort();
  if (canonical(evNodes) !== canonical(leaves.map(l => l.evidence_id))) struct.push('EVIDENCE_NODES_DIFFER_FROM_LEAVES');
  for (const n of nodes.values()) {
    const prefix = String(n.id).split(':')[0];
    const role = prefix === 'par' && pack && pack.parameters ? (pack.parameters[String(n.id).split(':').at(-1)] || {}).role : null;
    const want = prefix === 'par' ? (role === 'EMISSION_FACTOR' ? 'EMISSION_FACTOR' : 'PARAMETER') : NODE_TYPES[prefix];
    if (!want) struct.push('NODE_PREFIX_UNKNOWN:' + n.id); else if (n.type !== want) struct.push('NODE_TYPE_DIFFERS_FROM_ID:' + n.id);
  }
  add('LINEAGE_STRUCTURE', struct.length ? 'FAIL' : 'PASS', struct.length ? struct : {nodes: nodes.size, edges: (lineage.edges || []).length, root: lineage.root});
  const aid = activity.activity_id, mkey = ref.methodology_id + '@' + ref.methodology_version, valueProblems = [];
  let checked = 0;
  const rs = v => v === null || v === undefined ? '-' : typeof v === 'object' ? 'r' + fraction(v) : typeof v + ':' + String(v);
  const expect = (id, want) => { const n = nodes.get(id); if (!n) return; checked++; if (n.value_hash !== want) valueProblems.push({node: id, package: n.value_hash, independent: want}); };
  for (const l of leaves) expect('ev:' + l.evidence_id, 'ev|PRESENT|' + l.type + '|' + hashOf(docs.find(d => d.evidence_id === l.evidence_id) || null));
  if (pack) expect('mth:' + mkey, hashOf({methodology_id: pack.methodology_id, methodology_version: pack.methodology_version, pack_hash: packHash, status: pack.status, provenance: pack.provenance}));
  expect('res:' + aid, rh);
  if (ind && ind.status === 'COMPUTED') {
    for (const [name, v] of Object.entries(ind.parameters)) expect('par:' + mkey + ':' + name, 'par|' + rs(v));
    for (const [name, v] of Object.entries(ind.inputs)) expect('in:' + aid + ':' + name, 'in|OK|' + rs(v));
    for (const [name, v] of Object.entries(ind.formulas)) expect('calc:' + aid + ':' + name, 'calc|' + rs(v));
    for (const c of ind.conditions) expect('cond:' + aid + ':' + c.id, 'cond|' + c.result);
    expect('mon:' + aid, 'mon|OK|' + ind.days);
  }
  add('LINEAGE_VALUES', valueProblems.length ? 'FAIL' : 'PASS', valueProblems.length ? valueProblems : {recomputed_nodes: checked, structure_only_nodes: nodes.size - checked});
  // Registry entry, reconciliation and record state.
  const reg = credit.registry;
  if (!reg) add('REGISTRY', 'WARN', {code: 'NOT_ISSUED_BY_REGISTRY', state: credit.state});
  else {
    const issuance = entries.filter(e => e.transition === 'CONFIRM_ISSUANCE').at(-1);
    let issued = null; try { issued = parseNumber(reg.issued_quantity); } catch { issued = null; }
    const ok = issuance && issued && /^[A-Z0-9][A-Z0-9-]{2,80}$/.test(reg.registry_reference || '');
    const above = ok && result.quantity && rcmp(issued, parseNumber(result.quantity.value)) > 0;
    add('REGISTRY', !ok ? 'FAIL' : above ? 'WARN' : 'PASS', !ok ? {code: 'REGISTRY_ENTRY_INCOMPLETE'} : {registry_id: reg.registry_id, registry_reference: reg.registry_reference, issued_quantity: reg.issued_quantity,
      research_estimate: result.quantity ? result.quantity.value : null, ...(above ? {code: 'DECLARED_ABOVE_RESEARCH_ESTIMATE', note: 'The registrant declared more than the research estimate; a person reviews this.'} : {})});
  }
  // The credit section and the reconciliation, evidence and methodology summaries agree with the hash-chained history and
  // with each other. Fields that nothing else records (revision, times of evidence versions, trade prices and times, the
  // reconciliation runs' contents, lineage keys and slots) are the signer's statement only.
  const lastOf = names => entries.filter(e => names.includes(e.transition)).at(-1) || null;
  const incons = [], same = (field, a, b) => { if (canonical(a ?? null) !== canonical(b ?? null)) incons.push(field); };
  const evOf = e => (e && e.evidence) || {};
  same('activity_id', credit.activity_id, activity.activity_id);
  same('evidence_root', credit.evidence_root, root);
  same('legal_rights_basis', credit.legal_rights_basis, LEGAL_RIGHTS_BASIS);
  if (entries[0]) same('registrant_tenant', credit.registrant_tenant, (entries[0].actor || {}).tenant_id);
  const transfer = lastOf(['CONFIRM_TRANSFER']);
  same('holder_tenant', credit.holder_tenant, transfer ? evOf(transfer).to_tenant : credit.registrant_tenant);
  const v = credit.verification, ve = lastOf(['VERIFY', 'REFRESH_VERIFICATION']);
  if (v) {
    if (!ve) incons.push('verification');
    else { same('verification.statement_sha256', v.statement_sha256, evOf(ve).statement_sha256); same('verification.verified_by', v.verified_by, (ve.actor || {}).user_id);
      same('verification.verifier_tenant', v.verifier_tenant, (ve.actor || {}).tenant_id); same('verification.at', v.at, ve.at); }
  }
  if (reg) {
    const iss = lastOf(['CONFIRM_ISSUANCE']), rq = lastOf(['REQUEST_ISSUANCE']);
    if (!iss || !rq) incons.push('registry');
    else { same('registry.registry_id', reg.registry_id, iss.registry_id ?? evOf(rq).registry_id); same('registry.registry_reference', reg.registry_reference, evOf(iss).registry_reference);
      same('registry.issued_quantity', reg.issued_quantity, evOf(iss).issued_quantity); same('registry.requested_quantity', reg.requested_quantity, evOf(rq).requested_quantity);
      same('registry.confirmed_by', reg.confirmed_by, evOf(iss).source); same('registry.confirmed_at', reg.confirmed_at, iss.at); same('registry.document_sha256', reg.document_sha256, evOf(iss).document_sha256 ?? null); }
  }
  same('quantification.recorded', quantification.recorded, credit.quantification);
  same('quantification.recorded_matches_current', quantification.recorded_matches_current, Boolean(quantification.recorded && quantification.recorded.result_hash === rh));
  const rec = quantification.recorded;
  if (rec && rec.result_hash === rh && result.status === 'COMPUTED') {
    same('quantification.recorded.result', {status: rec.status, pack_hash: rec.pack_hash, quantity_exact: rec.quantity_exact, quantity: rec.quantity, unit: rec.unit, kind: rec.kind, range: rec.range, evidence_root: rec.evidence_root},
      {status: result.status, pack_hash: (result.methodology || {}).pack_hash, quantity_exact: (result.quantity || {}).exact, quantity: (result.quantity || {}).value, unit: (result.quantity || {}).unit, kind: (result.quantity || {}).kind, range: result.range, evidence_root: result.evidence_root});
  }
  if (credit.quantification && !entries.some(e => (e.transition === 'QUANTIFY' && evOf(e).result_hash === credit.quantification.result_hash)
    || (e.transition === 'REFRESH_VERIFICATION' && evOf(e).attested_result_hash === credit.quantification.result_hash))) incons.push('quantification.result_hash_not_in_history');
  const link = credit.asset_link, listed = lastOf(['LIST']);
  if (link && link.active) { if (!listed) incons.push('asset_link'); else { same('asset_link.asset_id', link.asset_id, evOf(listed).asset_id); same('asset_link.linked_at', link.linked_at, listed.at); } }
  if (link && !link.active && !lastOf(['UNLIST'])) incons.push('asset_link.active');
  same('trades.settlement', trades.settlement, 'MOCK_SETTLEMENT_UNITS');
  same('trades.asset_id', trades.asset_id, link ? link.asset_id : null);
  if (['DISPUTED', 'INVALIDATED'].includes(credit.state) && !credit.dispute) incons.push('dispute');
  if (credit.dispute && (typeof credit.dispute !== 'object' || !lastOf(['DISPUTE', 'SYSTEM_DISPUTE']))) incons.push('dispute_not_in_history');
  if (['ISSUANCE_PENDING', 'TRANSFER_PENDING'].includes(credit.state) && !credit.pending_registry_request) incons.push('pending_registry_request');
  if (credit.pending_registry_request && (typeof credit.pending_registry_request !== 'object' || !lastOf(['REQUEST_ISSUANCE', 'REQUEST_TRANSFER', 'REQUEST_RETIREMENT']))) incons.push('pending_registry_request_not_in_history');
  same('reconciliation.registry_id', reconciliation.registry_id, reg ? reg.registry_id : credit.pending_registry_request ? credit.pending_registry_request.registry_id : null);
  same('reconciliation.reconciled', reconciliation.reconciled, Boolean(reg && reg.reconciled));
  same('reconciliation.reconciled_by', reconciliation.reconciled_by, reg ? reg.reconciled_by ?? null : null);
  same('reconciliation.reconciled_at', reconciliation.reconciled_at, reg ? reg.reconciled_at ?? null : null);
  if (reconciliation.reconciled && !(reconciliation.runs || []).some(x => x.reconciliation_id === reconciliation.reconciled_by)) incons.push('reconciliation.reconciled_by_not_in_runs');
  same('evidence.tree', evidence.tree, TREE);
  same('evidence.versions', (evidence.versions || []).map(x => [x.evidence_id, ((x.versions || []).at(-1) || {}).sha256]), leaves.map(l => [l.evidence_id, l.sha256]));
  const used = known.filter(k => k.methodology_version === ref.methodology_version);
  if (used.length !== 1 || used[0].pack_hash !== packHash || !pack || used[0].status !== pack.status) incons.push('methodology.known_versions');
  if (new Set(known.map(k => k.methodology_version)).size !== known.length) incons.push('methodology.known_versions_duplicate');
  add('RECORD_CONSISTENCY', incons.length ? 'FAIL' : 'PASS', incons.length ? {differ: incons} : null);
  const open = (reconciliation.findings || []).filter(f => f.status === 'OPEN');
  if (!reg) add('RECONCILIATION', 'SKIPPED', {code: 'NO_REGISTRY_ENTRY'});
  else if (open.some(f => f.disputing)) add('RECONCILIATION', 'FAIL', {code: 'OPEN_DISPUTING_FINDINGS', findings: open.map(f => f.code)});
  else if (open.length || !reconciliation.reconciled) add('RECONCILIATION', 'WARN', {code: open.length ? 'OPEN_FINDINGS' : 'NOT_RECONCILED_SINCE_LAST_REGISTRY_CHANGE', findings: open.map(f => f.code)});
  else add('RECONCILIATION', 'PASS', {reconciled_at: reconciliation.reconciled_at, runs: (reconciliation.runs || []).length});
  const state = credit.state;
  add('CREDIT_STATE', ['DISPUTED', 'INVALIDATED'].includes(state) ? 'FAIL' : ['ISSUED', 'LISTED', 'TRANSFERRED', 'RETIRED'].includes(state) ? 'PASS' : 'WARN',
    {state, ...(credit.dispute ? {dispute: credit.dispute.code || credit.dispute} : {}), legal_rights_basis: credit.legal_rights_basis});
  // Trades of the linked asset never exceed the registry quantity.
  let traded = ZERO; for (const t of trades.items || []) traded = radd(traded, parseNumber(t.quantity));
  if (!(trades.items || []).length) add('TRADES', 'PASS', {trades: 0});
  else add('TRADES', reg && rcmp(traded, parseNumber(reg.issued_quantity)) <= 0 && trades.price_kind === 'MARKET_TRADE_SANDBOX' ? 'PASS' : 'FAIL', {trades: trades.items.length, traded_quantity: fraction(traded),
    issued_quantity: reg ? reg.issued_quantity : null, price_kind: trades.price_kind, settlement: trades.settlement});
  // Values pinned by the buyer. A match shows byte equality with the pinned value only; history_entry is an entry hash the
  // buyer saw earlier, which must still be in the chain (the history was extended, not rewritten).
  const names = Object.keys(pins);
  if (!names.length) add('PINNED_VALUES', 'SKIPPED', {code: 'NO_PINS_GIVEN'});
  else {
    const have = {evidence_root: root, result_hash: rh, pack_hash: packHash}, differ = [];
    for (const k of names) {
      if (!PIN_KEYS.includes(k)) differ.push('UNKNOWN_PIN:' + k);
      else if (k === 'history_entry') { if (!entries.some(e => e.entry_hash === pins[k])) differ.push(k); }
      else if (have[k] !== pins[k]) differ.push(k);
    }
    add('PINNED_VALUES', differ.length ? 'FAIL' : 'PASS', differ.length ? {differ} : {matched: names});
  }
}

function report(checks, p) {
  const verdict = checks.some(c => c.status === 'FAIL') ? 'FAIL' : checks.some(c => c.status === 'WARN') ? 'PASS_WITH_WARNINGS' : 'PASS';
  const m = p.manifest || {};
  return {schema: REPORT_SCHEMA, verifier: VERIFIER_VERSION, verdict, package_id: m.package_id ?? null, credit_id: m.credit_id ?? null, created_at: m.created_at ?? null,
    signed_by: p.signature ? p.signature.key_id ?? null : null, checks, boundary: BOUNDARY};
}

// ---- command line --------------------------------------------------------------------------------------------------
function main(argv) {
  const usage = msg => { process.stderr.write((msg ? msg + '\n' : '') + 'usage: verify-credit-package.mjs <package.json> --trusted-keys <keys.json> [--pins <pins.json>] [--out <report.json>] [--strict]\n'); return 2; };
  const opts = {}; let file = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--trusted-keys' || a === '--out' || a === '--pins') { if (!argv[i + 1]) return usage('missing value for ' + a); opts[a.slice(2)] = argv[++i]; }
    else if (a === '--strict') opts.strict = true;
    else if (a.startsWith('--')) return usage('unknown option ' + a);
    else if (file) return usage('only one package file');
    else file = a;
  }
  if (!file || !opts['trusted-keys']) return usage();
  let pkg, keys;
  try { pkg = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return usage('cannot read package: ' + e.message); }
  try { keys = JSON.parse(readFileSync(opts['trusted-keys'], 'utf8')); } catch (e) { return usage('cannot read trusted keys: ' + e.message); }
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return usage('trusted keys must be an object of key_id -> public key');
  let pins = {};
  if (opts.pins) {
    try { pins = JSON.parse(readFileSync(opts.pins, 'utf8')); } catch (e) { return usage('cannot read pins: ' + e.message); }
    if (!pins || typeof pins !== 'object' || Array.isArray(pins)) return usage('pins must be an object');
    const unknown = Object.keys(pins).filter(k => !PIN_KEYS.includes(k) || typeof pins[k] !== 'string');
    if (unknown.length) return usage('unknown or non-string pins: ' + unknown.join(', ') + ' (accepted: ' + PIN_KEYS.join(', ') + ')');
  }
  const r = verifyCreditPackage(pkg, {trustedKeys: keys, pins});
  const text = JSON.stringify(r, null, 2) + '\n';
  if (opts.out) writeFileSync(opts.out, text);
  process.stdout.write(text);
  return r.verdict === 'FAIL' || (opts.strict && r.verdict !== 'PASS') ? 1 : 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
