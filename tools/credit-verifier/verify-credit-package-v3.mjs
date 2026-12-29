#!/usr/bin/env node
/**
 * Offline verifier for credit verification packages, version 3 (PROJECT VERITAS, Gate D).
 *
 * Reads the same packages as version 2 (nftm-credit-verification-package/2) without any change to them. It runs every
 * version 2 check (./verify-credit-package.mjs), adds checks for values version 2 could not see, and sorts the results
 * into seven dimensions and a market eligibility status. Each takes one of PASS, FAIL, UNKNOWN, STALE, NOT_APPLICABLE.
 *
 * What it adds over version 2:
 *   - provenance: whether the signing key reached the buyer through a channel other than the package's own, whether a
 *     key history shows it revoked or retired, and whether the buyer compared the documents with originals it obtained;
 *   - registry: comparison with a registry statement the buyer obtained, and its age;
 *   - attestation: comparison with the verification statement, when the buyer has it;
 *   - freshness: package age, reconciliation age, a newer methodology version, a later history the buyer has seen;
 *   - checks on lineage values and links that version 2 left to the signer (see docs/veritas/BUYER_VERIFICATION_V3.md).
 *
 * No result here is a purchase decision. Market eligibility PASS means only that every dimension passed and the record is
 * listed; a person decides. Legal rights are never established by this verifier. Time is the signer's claim unless a
 * trusted external timestamp exists, and none exists for this verifier: time is UNVERIFIED.
 *
 * Imports Node.js built-in modules and the two sibling verifiers only. Copy tools/credit-verifier/ and
 * tools/trust-verifier/ together.
 */
import {readFileSync, writeFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyCreditPackage, canonical, PIN_KEYS} from './verify-credit-package.mjs';
import {checkAnchorIndependence, checkHistory, checkCertificates, accepts} from '../trust-verifier/verify-trust.mjs';

export const VERIFIER_VERSION = 'nftm-credit-verifier/3.0.0';
export const REPORT_SCHEMA = 'nftm-credit-package-verification/3';
export const TRUST_SCHEMA = 'nftm-buyer-trust/1';
export const STATUSES = Object.freeze(['PASS', 'FAIL', 'UNKNOWN', 'STALE', 'NOT_APPLICABLE']);
export const DIMENSIONS = Object.freeze(['integrity', 'reproducibility', 'provenance', 'attestation', 'registry', 'rights', 'freshness']);
export const PACKAGE_DOMAIN = 'MARKET_PACKAGE';
export const DEFAULT_POLICY = Object.freeze({max_package_age_ms: 7 * 86400000, max_reconciliation_age_ms: 30 * 86400000, max_statement_age_ms: 7 * 86400000,
  clock_skew_ms: 5 * 60000});
const DEPENDENT = ['BUNDLED_WITH_ARTIFACT', 'SAME_RESPONSE', 'UNDECLARED'];
const LISTABLE = ['ISSUED', 'LISTED', 'TRANSFERRED'];
const NEVER_PURCHASABLE = ['RETIRED', 'INVALIDATED'];
// A suspected double claim, as the market records it: a reconciliation finding (DOUBLE_ISSUANCE_SUSPECTED) or the code of
// a dispute (DOUBLE_ISSUANCE_SUSPECTED, DOUBLE_COUNTING_SUSPECTED, DOUBLE_TRANSFER_SUSPECTED). The bare check names count too.
const SUSPECTED = new Map(['DOUBLE_ISSUANCE', 'DOUBLE_COUNTING', 'DOUBLE_TRANSFER'].flatMap(n => [[n, n], [n + '_SUSPECTED', n]]));
const suspectedOf = code => typeof code === 'string' ? SUSPECTED.get(code) : undefined;
export const BOUNDARY = 'Version 3 adds checks against material the buyer obtained separately. A PASS in any dimension, or market eligibility PASS, is not a purchase '
  + 'decision, a certification, a registry holding or a legal right: a person decides. A hash match shows byte equality with what the buyer holds, not that '
  + 'a document is original or true. Times are claimed by the signer: no trusted external timestamp was checked. All assets and documents are synthetic.';

const sha = s => createHash('sha256').update(s).digest('hex');
const hashOf = v => sha(canonical(v));
const keyIdOf = pub => 'ed25519-' + sha(Buffer.from(String(pub), 'base64url')).slice(0, 24);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const timeOf = s => typeof s === 'string' && ISO.test(s) && !Number.isNaN(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s ? Date.parse(s) : null;
// Exact ratio of a decimal or n/d string, for the one comparison this file makes (estimate below the declared quantity).
function ratio(t) {
  const s = String(t);
  if (/^-?\d+\/\d+$/.test(s)) { const [n, d] = s.split('/'); return [BigInt(n), BigInt(d)]; }
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = m[3] || '';
  return [BigInt(m[1] + m[2] + frac), 10n ** BigInt(frac.length)];
}
const below = (a, b) => { const x = ratio(a), y = ratio(b); return x && y ? x[0] * y[1] < y[0] * x[1] : false; };
const worst = list => ['FAIL', 'STALE', 'UNKNOWN', 'NOT_APPLICABLE', 'PASS'].find(s => list.includes(s)) || 'PASS';

/** The market eligibility rule: every dimension PASS and the record listed. A single PASS never decides it. */
export function decideEligibility(dimensions, {state = null, neverPurchasable = false} = {}) {
  const blocking = DIMENSIONS.filter(d => dimensions[d] !== 'PASS').map(d => d + ':' + dimensions[d]);
  if (neverPurchasable) return {status: 'FAIL', never_purchasable: true, blocking: ['NEVER_PURCHASABLE:' + (state ?? 'UNKNOWN'), ...blocking]};
  const w = worst(DIMENSIONS.map(d => dimensions[d]));
  if (w === 'PASS' && state !== 'LISTED') return {status: 'FAIL', never_purchasable: false, blocking: ['NOT_LISTED:' + state]};
  return {status: w === 'NOT_APPLICABLE' ? 'UNKNOWN' : w, never_purchasable: false, blocking};
}

// ---- checks version 2 does not make ---------------------------------------------------------------------------------
/** Lineage values the package itself determines: the activity record, the verification, the credit and the three checks. */
function derivedLineage(s, v2) {
  const L = s.lineage || {}, nodes = Array.isArray(L.nodes) ? L.nodes : [], a = s.activity || {}, c = s.credit || {};
  const result = s.quantification?.result || {}, leaves = Array.isArray(s.evidence?.leaves) ? s.evidence.leaves : [];
  const recomputed = v2.checks.find(x => x.check === 'RECOMPUTATION')?.status === 'PASS';
  const expect = new Map(), byPrefix = p => nodes.find(n => typeof n?.id === 'string' && n.id.startsWith(p + ':'));
  expect.set('act:' + a.activity_id, hashOf({activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring,
    evidence: leaves.map(l => ({evidence_id: l.evidence_id, type: l.type, sha256: l.sha256}))}));
  const ver = byPrefix('ver'), crd = byPrefix('crd'), v = c.verification;
  if (ver && v) {
    const value = {verification_id: ver.id.slice(4), activity_id: a.activity_id, attested_result_hash: v.attested_result_hash, current_result_hash: result.result_hash,
      status: result.result_hash === v.attested_result_hash ? 'CURRENT' : 'STALE'};
    expect.set(ver.id, hashOf(value));
    if (crd && c.quantification) {
      const flags = [];
      if (value.status === 'STALE') flags.push('VERIFICATION_STALE');
      if (result.result_hash !== v.attested_result_hash) flags.push('RESULT_CHANGED_SINCE_ISSUANCE');
      const declared = c.registry ? c.registry.issued_quantity : c.quantification.quantity;
      if (result.status !== 'COMPUTED') flags.push('RESULT_NOT_COMPUTED');
      else if (below(result.quantity?.exact, declared)) flags.push('ESTIMATE_BELOW_DECLARED');
      expect.set(crd.id, hashOf({credit_id: crd.id.slice(4), activity_id: a.activity_id, verification_id: ver.id.slice(4), declared_quantity: declared,
        unit: c.quantification.unit, status: flags.length ? 'FLAGGED' : 'CONSISTENT', flags}));
    }
  }
  if (recomputed && result.status === 'COMPUTED') {
    const aid = a.activity_id;
    expect.set('early:' + aid, 'early|COMPUTED|'); expect.set('gate:' + aid, 'gate|COMPUTED|'); expect.set('evt:' + aid, 'evt|');
  }
  const differ = [], derived = [];
  for (const [id, value] of expect) { const n = nodes.find(x => x?.id === id); if (!n) continue; derived.push(id); if (n.value_hash !== value) differ.push(id); }
  return {check: 'LINEAGE_DERIVED_VALUES', status: differ.length ? 'FAIL' : 'PASS', detail: differ.length ? {differ} : {derived: derived.length}};
}

/** The edges of each calculation node follow from its formula: the gate, and each input, parameter and formula it reads. */
function formulaEdges(s) {
  const pack = s.methodology?.pack, a = s.activity || {}, L = s.lineage || {};
  if (!pack || !pack.formulas || typeof pack.formulas !== 'object') return {check: 'LINEAGE_FORMULA_EDGES', status: 'NOT_APPLICABLE', detail: {code: 'NO_FORMULAS'}};
  const aid = a.activity_id, mkey = pack.methodology_id + '@' + pack.methodology_version, edges = Array.isArray(L.edges) ? L.edges : [];
  const differ = [];
  let checked = 0;
  for (const [name, f] of Object.entries(pack.formulas)) {
    const from = 'calc:' + aid + ':' + name, want = new Set(['gate>gate:' + aid]);
    const walk = e => { if (!e || typeof e !== 'object') return;
      // monitoring_days is derived from the monitoring period, not declared: its node is the monitoring node.
      if ('input' in e) want.add('input:' + e.input + '>' + (e.input === 'monitoring_days' ? 'mon:' + aid : 'in:' + aid + ':' + e.input));
      if ('param' in e) want.add('param:' + e.param + '>par:' + mkey + ':' + e.param);
      if ('ref' in e) want.add('ref:' + e.ref + '>calc:' + aid + ':' + e.ref);
      for (const x of e.args || []) walk(x); };
    walk(f);
    if (!(L.nodes || []).some(n => n?.id === from)) continue;
    checked += 1;
    const list = edges.filter(e => e?.from === from).map(e => e.slot + '>' + e.to), have = new Set(list);
    if (list.length !== want.size || have.size !== want.size || [...want].some(x => !have.has(x))) differ.push(name);
  }
  return {check: 'LINEAGE_FORMULA_EDGES', status: differ.length ? 'FAIL' : 'PASS', detail: differ.length ? {differ} : {calculations: checked}};
}

/** Each methodology version that supersedes another names a version the package lists, and the links do not loop. */
function versionLinks(s) {
  const known = Array.isArray(s.methodology?.known_versions) ? s.methodology.known_versions : [];
  const ids = new Set(known.map(k => k?.methodology_version)), problems = [];
  for (const k of known) if (k?.supersedes !== null && (!ids.has(k?.supersedes) || k.supersedes === k.methodology_version)) problems.push('UNKNOWN_SUPERSEDED_VERSION:' + k?.methodology_version);
  const next = new Map(known.map(k => [k?.methodology_version, k?.supersedes]));
  for (const k of known) { const seen = new Set(); let x = k?.methodology_version;
    while (x !== null && x !== undefined && next.has(x)) { if (seen.has(x)) { problems.push('SUPERSEDES_LOOP:' + k.methodology_version); break; } seen.add(x); x = next.get(x); } }
  return {check: 'METHODOLOGY_VERSION_LINKS', status: problems.length ? 'FAIL' : 'PASS', detail: problems.length ? {problems} : {versions: known.length}};
}

/** Document version times are well-formed, in order, and not after the package was made (all three are signer claims). */
function versionTimes(s, createdAt) {
  const docs = Array.isArray(s.evidence?.versions) ? s.evidence.versions : [], problems = [];
  for (const d of docs) {
    let prev = -Infinity;
    for (const v of Array.isArray(d?.versions) ? d.versions : []) {
      const t = timeOf(v?.at);
      if (t === null) problems.push('TIME_MALFORMED:' + d.evidence_id);
      else { if (t < prev) problems.push('TIME_OUT_OF_ORDER:' + d.evidence_id); if (createdAt !== null && t > createdAt) problems.push('TIME_AFTER_PACKAGE:' + d.evidence_id); prev = t; }
    }
  }
  return {check: 'EVIDENCE_VERSION_TIMES', status: problems.length ? 'FAIL' : 'PASS', detail: problems.length ? {problems} : {documents: docs.length, time_basis: 'CLAIMED_BY_SIGNER'}};
}

// ---- dimensions -----------------------------------------------------------------------------------------------------
const dim = (status, codes = [], detail = null) => ({status, codes, ...(detail ? {detail} : {})});
const independentChannel = (channel, artifactChannel) => typeof channel === 'string' && channel !== '' && !DEPENDENT.includes(channel) && channel !== artifactChannel;

/** Normalizes the trust input: a version 3 trust file, or a version 2 key list (whose channel is undeclared). */
export function normalizeTrust(trust) {
  if (trust && trust.schema === TRUST_SCHEMA) return {package_keys: Array.isArray(trust.package_keys) ? trust.package_keys : [], anchors: Array.isArray(trust.anchors) ? trust.anchors : []};
  return {package_keys: Object.entries(trust || {}).map(([key_id, public_key]) => ({key_id, public_key, obtained_via: {channel: 'UNDECLARED'}})), anchors: []};
}

/**
 * The trust path of the signing key: pinned directly, or certified by a pinned anchor in the key history of a trust
 * bundle. Returns the keys version 2 may use, and how the signing key reached the buyer.
 */
function trustPath(sg, trust, bundle, artifactChannel) {
  const keys = {}, notes = [];
  for (const k of trust.package_keys) if (k && typeof k.public_key === 'string' && keyIdOf(k.public_key) === k.key_id) keys[k.key_id] = k.public_key;
  const direct = trust.package_keys.find(k => k?.key_id === sg.key_id && keys[k.key_id]);
  let path = direct ? {kind: 'DIRECT_PIN', channel: direct.obtained_via?.channel ?? 'UNDECLARED', independent: independentChannel(direct.obtained_via?.channel, artifactChannel)} : null;
  let history = null, historyCheck = null, certificate = null;
  if (bundle) {
    history = Array.isArray(bundle.key_history) ? bundle.key_history : [];
    historyCheck = checkHistory(history, trust.pinned_history_head ?? null);
    const reg = history.find(e => e?.event === 'KEY_REGISTERED' && e.key_id === sg.key_id);
    if (!path && reg && reg.authorization?.kind === 'ANCHOR_CERTIFIED' && reg.domain === PACKAGE_DOMAIN) {
      const certs = (Array.isArray(bundle.certificates) ? bundle.certificates : []).filter(c => c?.subject_key_id === sg.key_id);
      certificate = certs.length ? checkCertificates(certs, trust.anchors, history)[0] : {status: 'FAIL', problems: ['CERTIFICATE_MISSING']};
      const anchor = trust.anchors.find(x => x?.anchor_key_id === reg.authorization.anchor_key_id);
      const ind = anchor ? checkAnchorIndependence([anchor], artifactChannel)[0] : null;
      if (certificate.status === 'PASS' && ind?.valid) { keys[sg.key_id] = reg.public_key; path = {kind: 'ANCHOR_CERTIFIED', channel: ind.channel, independent: ind.independent, anchor_key_id: ind.anchor_key_id}; }
      else notes.push('CERTIFICATE_NOT_ACCEPTED');
    }
  }
  return {keys, path: path || {kind: 'NONE', channel: null, independent: false}, history, historyCheck, certificate, notes};
}

/** Key status from the history: accepted, accepted only on the signer's claimed time (retired key), or refused. */
function keyStatus(sg, tp, nowMs) {
  if (!tp.history) return {status: 'UNKNOWN', code: 'NO_KEY_HISTORY'};
  if (tp.historyCheck.status !== 'PASS') return {status: 'FAIL', code: 'KEY_HISTORY_BROKEN', problems: tp.historyCheck.problems};
  const refused = accepts(tp.history, sg.key_id, sg.signed_at_ms, nowMs, PACKAGE_DOMAIN);
  if (refused === 'KEY_NOT_IN_HISTORY') return {status: 'UNKNOWN', code: refused};
  if (refused) return {status: 'FAIL', code: refused};
  const retired = tp.history.some(e => e?.key_id === sg.key_id && e.event === 'KEY_RETIRED' && e.at_ms <= nowMs);
  return retired ? {status: 'UNKNOWN', code: 'ACCEPTED_RETIRED_KEY_ON_CLAIMED_TIME', time_basis: 'CLAIMED_SIGNING_TIME'} : {status: 'PASS', code: 'ACCEPTED'};
}

/** The buyer's originals compared with the evidence leaves. Equality shows the bytes match; it does not show they are true. */
function evidenceContent(s, originals, channel, artifactChannel, rootPinned) {
  const leaves = Array.isArray(s.evidence?.leaves) ? s.evidence.leaves : [], compared = [], differ = [];
  for (const l of leaves) {
    const o = originals?.[l?.evidence_id];
    if (o === undefined) continue;
    compared.push(l.evidence_id);
    if (hashOf(o) !== l.sha256) differ.push(l.evidence_id);
  }
  const independent = independentChannel(channel, artifactChannel);
  const status = differ.length ? 'ORIGINAL_DIFFERS' : compared.length && compared.length === leaves.length ? (independent ? 'ORIGINALS_MATCH' : 'ORIGINALS_MATCH_SAME_CHANNEL')
    : compared.length ? 'PARTIAL' : rootPinned ? 'ROOT_MATCHES_PIN_ONLY' : 'INCLUDED_COPIES_ONLY';
  return {status, compared: compared.length, documents: leaves.length, differ, channel: channel ?? null,
    note: 'Documents are compared byte for byte (canonical JSON). No check here shows an observation is true.'};
}

function registryDimension(s, v2check, statementCopy, artifactChannel, policy, nowMs) {
  const c = s.credit || {}, reg = c.registry, rec = s.reconciliation || {}, codes = [], checks = [];
  if (!reg) return {dimension: dim('NOT_APPLICABLE', ['NO_REGISTRY_ENTRY']), checks, registryRetired: false};
  const regCheck = v2check('REGISTRY'), recCheck = v2check('RECONCILIATION');
  const statuses = [];
  if (regCheck?.status === 'FAIL' || recCheck?.status === 'FAIL') { statuses.push('FAIL'); codes.push('V2_' + (regCheck?.status === 'FAIL' ? 'REGISTRY' : 'RECONCILIATION') + '_FAIL'); }
  if (recCheck?.status === 'WARN') { const code = recCheck.detail?.code; statuses.push(code === 'NOT_RECONCILED_SINCE_LAST_REGISTRY_CHANGE' ? 'STALE' : 'UNKNOWN'); codes.push(code); }
  const recAt = timeOf(rec.reconciled_at);
  if (recAt !== null && nowMs - recAt > policy.max_reconciliation_age_ms) { statuses.push('STALE'); codes.push('RECONCILIATION_OLDER_THAN_POLICY'); }
  let registryRetired = false;
  if (!statementCopy) { statuses.push('UNKNOWN'); codes.push('REGISTRY_STATEMENT_NOT_SUPPLIED'); }
  else {
    const st = statementCopy.statement || {}, channel = statementCopy.obtained_via?.channel ?? 'UNDECLARED', problems = [], notes = [];
    const entries = Array.isArray(st.entries) ? st.entries : [];
    if (st.registry_id !== reg.registry_id) problems.push('STATEMENT_FOR_OTHER_REGISTRY');
    const e = entries.find(x => x?.registry_reference === reg.registry_reference);
    if (!e) problems.push('REGISTRY_ENTRY_NOT_IN_STATEMENT');
    else {
      if (e.credit_id !== c.credit_id) problems.push('REGISTRY_ENTRY_FOR_OTHER_CREDIT');
      if (String(e.quantity) !== String(reg.issued_quantity)) problems.push('REGISTRY_QUANTITY_DIFFERS');
      if (e.status === 'RETIRED' && c.state !== 'RETIRED') { problems.push('REGISTRY_SHOWS_RETIRED'); registryRetired = true; }
      else if (e.status !== 'RETIRED' && c.state === 'RETIRED') problems.push('REGISTRY_NOT_RETIRED');
      if (e.holder_tenant !== c.holder_tenant) problems.push('REGISTRY_HOLDER_DIFFERS');
    }
    if (entries.filter(x => x?.credit_id === c.credit_id).length > 1) problems.push('MORE_THAN_ONE_REGISTRY_ENTRY_FOR_CREDIT');
    // The reconciliation run of the record, when the buyer holds the statement it used.
    const runs = Array.isArray(rec.runs) ? rec.runs : [], run = runs.find(r => r?.reconciliation_id === rec.reconciled_by) || runs.at(-1);
    const asOf = Number.isSafeInteger(st.as_of_ms) ? new Date(st.as_of_ms).toISOString() : null;
    if (run) {
      if (hashOf(st) === run.statement_hash) {
        if (run.as_of !== asOf) problems.push('RUN_AS_OF_DIFFERS');
        if (run.source !== st.source) problems.push('RUN_SOURCE_DIFFERS');
        if (!Number.isSafeInteger(run.matched) || run.matched < 0 || run.matched > entries.length) problems.push('RUN_MATCHED_EXCEEDS_STATEMENT');
        const ra = timeOf(run.run_at);
        if (ra === null || ra < st.as_of_ms) problems.push('RUN_BEFORE_STATEMENT');
        notes.push('RECONCILED_STATEMENT_CONFIRMED');
      } else if (run.as_of === asOf) problems.push('RECONCILED_STATEMENT_DIFFERS');
      else notes.push('STATEMENT_IS_NOT_THE_RECONCILED_ONE');
    }
    const age = Number.isSafeInteger(st.as_of_ms) ? nowMs - st.as_of_ms : null;
    checks.push({check: 'REGISTRY_STATEMENT', status: problems.length ? 'FAIL' : 'PASS', detail: {problems, notes, channel, as_of: asOf}});
    if (problems.length) { statuses.push('FAIL'); codes.push(...problems); }
    else if (age === null || age > policy.max_statement_age_ms) { statuses.push('STALE'); codes.push('STATEMENT_OLDER_THAN_POLICY'); }
    else if (!independentChannel(channel, artifactChannel)) { statuses.push('UNKNOWN'); codes.push('STATEMENT_NOT_INDEPENDENT:' + channel); }
  }
  return {dimension: dim(worst(statuses), codes), checks, registryRetired};
}

/**
 * Verifies a package. ctx: trust (version 3 trust file or version 2 key list), pins, bundle (a trust bundle from the
 * market), registryStatement ({obtained_via, statement}), originals ({evidence_id: document}), originalsChannel,
 * verificationStatement (Buffer), statementChannel, nowMs, policy, artifactChannel.
 */
export function verifyCreditPackageV3(pkg, ctx = {}) {
  const nowMs = Number.isSafeInteger(ctx.nowMs) ? ctx.nowMs : Date.now(), policy = {...DEFAULT_POLICY, ...(ctx.policy || {})};
  const artifactChannel = ctx.artifactChannel || 'MARKET_API', trust = normalizeTrust(ctx.trust);
  if (ctx.trust?.pinned_history_head) trust.pinned_history_head = ctx.trust.pinned_history_head;
  const p = pkg && typeof pkg === 'object' ? pkg : {}, sg = p.signature || {}, s = p.sections && typeof p.sections === 'object' ? p.sections : {};
  const tp = trustPath(sg, trust, ctx.bundle || null, artifactChannel);
  const pins = ctx.pins || {}, v2pins = Object.fromEntries(PIN_KEYS.filter(k => k in pins).map(k => [k, pins[k]]));
  const v2 = verifyCreditPackage(p, {trustedKeys: tp.keys, pins: v2pins});
  const v2check = name => v2.checks.find(c => c.check === name) || null, statusOf = name => v2check(name)?.status ?? null;
  const stopped = !v2check('RECOMPUTATION');
  const createdAt = timeOf(p.manifest?.created_at);
  const added = stopped ? [] : [derivedLineage(s, v2), formulaEdges(s), versionLinks(s), versionTimes(s, createdAt)];
  const dims = {}, review = [];
  const anyFail = names => names.some(n => statusOf(n) === 'FAIL');

  // Integrity: bytes signed by a key the buyer trusts, and internally consistent.
  const sig = v2check('SIGNATURE');
  const integrityNames = ['PACKAGE_SCHEMA', 'MANIFEST', 'SECTION_STRUCTURE', 'EVIDENCE_DOCUMENTS', 'EVIDENCE_ROOT', 'EVIDENCE_PROOFS', 'HISTORY_CHAIN', 'LINEAGE_STRUCTURE', 'RECORD_CONSISTENCY'];
  const failedIntegrity = integrityNames.filter(n => statusOf(n) === 'FAIL').concat(added.filter(c => c.status === 'FAIL').map(c => c.check));
  if (sig?.status === 'FAIL' && sig.detail !== 'KEY_NOT_IN_TRUSTED_LIST') failedIntegrity.push('SIGNATURE:' + sig.detail);
  if (failedIntegrity.length) dims.integrity = dim('FAIL', failedIntegrity);
  else if (sig?.status !== 'PASS') dims.integrity = dim('UNKNOWN', ['SIGNING_KEY_NOT_TRUSTED']);
  else dims.integrity = dim(stopped ? 'UNKNOWN' : 'PASS', stopped ? ['CONTENT_CHECKS_NOT_RUN'] : []);

  // Reproducibility: the recorded result follows from the recorded pack, inputs and documents.
  const repro = ['METHODOLOGY_PACK', 'RECOMPUTATION', 'RESULT_HASH', 'UNCERTAINTY', 'LINEAGE_VALUES'];
  dims.reproducibility = stopped ? dim('UNKNOWN', ['CONTENT_CHECKS_NOT_RUN']) : anyFail(repro) ? dim('FAIL', repro.filter(n => statusOf(n) === 'FAIL')) : dim('PASS');

  // Provenance: how the key reached the buyer, its status in a key history, pins, and comparison with originals.
  const ks = keyStatus(sg, tp, nowMs), pv = [], pcodes = [];
  if (tp.path.kind === 'NONE') { pv.push('UNKNOWN'); pcodes.push(tp.notes.includes('CERTIFICATE_NOT_ACCEPTED') ? 'CERTIFICATE_NOT_ACCEPTED' : 'NO_TRUST_PATH'); }
  else if (!tp.path.independent) { pv.push('UNKNOWN'); pcodes.push('KEY_CHANNEL_NOT_INDEPENDENT:' + tp.path.channel); }
  pv.push(ks.status); if (ks.code !== 'ACCEPTED') pcodes.push(ks.code);
  if (ks.code === 'ACCEPTED_RETIRED_KEY_ON_CLAIMED_TIME') review.push('SIGNED_WITH_RETIRED_KEY_ON_CLAIMED_TIME');
  if (statusOf('PINNED_VALUES') === 'FAIL') { pv.push('FAIL'); pcodes.push('PINNED_VALUES_DIFFER:' + (v2check('PINNED_VALUES').detail?.differ || []).join(',')); }
  const hp = pins.history_position, entries = Array.isArray(s.history?.entries) ? s.history.entries : [];
  let historyBehind = false;
  if (hp && Number.isSafeInteger(hp.seq) && hp.seq > 0) {
    if (entries.length < hp.seq) historyBehind = true;
    else if (entries[hp.seq - 1]?.entry_hash !== hp.entry_hash) { pv.push('FAIL'); pcodes.push('HISTORY_DIFFERS_FROM_PINNED_POSITION'); }
  }
  const rootPinned = 'evidence_root' in pins && statusOf('PINNED_VALUES') === 'PASS';
  const content = evidenceContent(s, ctx.originals || null, ctx.originalsChannel ?? (ctx.originals ? 'UNDECLARED' : null), artifactChannel, rootPinned);
  if (content.status === 'ORIGINAL_DIFFERS') { pv.push('FAIL'); pcodes.push('ORIGINAL_DIFFERS'); }
  else if (!['ORIGINALS_MATCH', 'ROOT_MATCHES_PIN_ONLY'].includes(content.status)) { pv.push('UNKNOWN'); pcodes.push('EVIDENCE_' + content.status); }
  dims.provenance = dim(worst(pv), pcodes, {trust_path: tp.path, key_status: ks, evidence_content: content});

  // Attestation: the verification covers the current result, and the buyer compared the statement.
  const att = v2check('ATTESTATION'), v = s.credit?.verification;
  if (!att) dims.attestation = dim('UNKNOWN', ['CONTENT_CHECKS_NOT_RUN']);
  else if (att.status === 'FAIL') dims.attestation = dim('FAIL', [att.detail?.code || 'ATTESTATION_FAIL']);
  else if (att.status === 'WARN') dims.attestation = dim('UNKNOWN', [att.detail?.code || 'NOT_VERIFIED']);
  else {
    const bytes = ctx.verificationStatement, ch = ctx.statementChannel ?? 'UNDECLARED';
    if (!bytes) dims.attestation = dim('UNKNOWN', ['VERIFICATION_STATEMENT_NOT_SUPPLIED'], {statement: 'HASH_RECORDED_ONLY'});
    else if (sha(bytes) !== v?.statement_sha256) dims.attestation = dim('FAIL', ['VERIFICATION_STATEMENT_DIFFERS']);
    else if (!independentChannel(ch, artifactChannel)) dims.attestation = dim('UNKNOWN', ['STATEMENT_NOT_INDEPENDENT:' + ch], {statement: 'MATCHES_HASH'});
    else dims.attestation = dim('PASS', [], {statement: 'MATCHES_HASH', note: 'The statement bytes match the recorded hash. Its content is the verifier\'s; this sandbox verification is not a certification.'});
  }

  // Registry: the market's reconciliation, and a statement the buyer obtained.
  const regd = stopped ? {dimension: dim('UNKNOWN', ['CONTENT_CHECKS_NOT_RUN']), checks: [], registryRetired: false}
    : registryDimension(s, v2check, ctx.registryStatement || null, artifactChannel, policy, nowMs);
  dims.registry = regd.dimension;
  added.push(...regd.checks);
  if (v2check('REGISTRY')?.status === 'WARN' && v2check('REGISTRY').detail?.code === 'DECLARED_ABOVE_RESEARCH_ESTIMATE') review.push('DECLARED_ABOVE_RESEARCH_ESTIMATE');

  // Rights: the market record's state. A market record never establishes a legal right.
  const state = s.credit?.state ?? null, rcodes = [];
  const open = (Array.isArray(s.reconciliation?.findings) ? s.reconciliation.findings : []).filter(f => f?.status === 'OPEN').map(f => f.code);
  const suspected = [...new Set([...open.map(suspectedOf), state === 'DISPUTED' ? suspectedOf(s.credit?.dispute?.code) : undefined].filter(Boolean))];
  if (stopped) dims.rights = dim('UNKNOWN', ['CONTENT_CHECKS_NOT_RUN']);
  else {
    if (!LISTABLE.includes(state)) rcodes.push('STATE:' + state);
    if (statusOf('TRADES') === 'FAIL') rcodes.push('TRADES_EXCEED_ISSUED');
    if (statusOf('HISTORY_CHAIN') === 'FAIL') rcodes.push('HISTORY_CHAIN_FAIL');
    for (const code of suspected) rcodes.push('SUSPECTED_' + code);
    dims.rights = dim(rcodes.length ? 'FAIL' : 'PASS', rcodes);
  }
  const flags = Array.isArray(s.credit?.review_flags) ? s.credit.review_flags : [];
  for (const f of flags) review.push('REVIEW_FLAG:' + (typeof f === 'string' ? f : f?.code ?? 'UNNAMED'));

  // Freshness: claimed times against the verifier's clock, a newer methodology version, a history the buyer saw later.
  const fs = [], fcodes = [];
  if (createdAt === null) { fs.push('UNKNOWN'); fcodes.push('PACKAGE_TIME_MALFORMED'); }
  else if (createdAt - nowMs > policy.clock_skew_ms) { fs.push('UNKNOWN'); fcodes.push('PACKAGE_TIME_AFTER_VERIFIER_CLOCK'); }
  else if (nowMs - createdAt > policy.max_package_age_ms) { fs.push('STALE'); fcodes.push('PACKAGE_OLDER_THAN_POLICY'); }
  if (statusOf('METHODOLOGY_VERSION') === 'WARN') { fs.push('STALE'); fcodes.push('NEWER_METHODOLOGY_VERSION_KNOWN'); }
  if (historyBehind) { fs.push('STALE'); fcodes.push('PACKAGE_OLDER_THAN_PINNED_HISTORY'); }
  if (stopped) { fs.push('UNKNOWN'); fcodes.push('CONTENT_CHECKS_NOT_RUN'); }
  dims.freshness = dim(worst(fs), fcodes, {time_basis: 'CLAIMED_BY_SIGNER', policy});

  const statuses = Object.fromEntries(DIMENSIONS.map(d => [d, dims[d].status]));
  const never = NEVER_PURCHASABLE.includes(state) || regd.registryRetired;
  const eligibility = decideEligibility(statuses, {state, neverPurchasable: never});
  const humanReview = eligibility.status !== 'PASS' || review.length > 0;
  return {
    schema: REPORT_SCHEMA, verifier: VERIFIER_VERSION, package_id: p.manifest?.package_id ?? null, credit_id: p.manifest?.credit_id ?? null,
    dimensions: dims, market_eligibility: {...eligibility, meaning: 'PASS: every dimension passed and the record is listed. It is not a purchase decision.'},
    human_review_required: humanReview, human_review_reasons: humanReview ? [...new Set([...eligibility.blocking, ...review])] : [],
    decision: {made_by_verifier: false, note: 'Purchase, legal eligibility and certification are decided by a person, not by this verifier.'},
    legal_rights: {status: 'NOT_ESTABLISHED', basis: s.credit?.legal_rights_basis ?? null},
    time: {package_created_at: p.manifest?.created_at ?? null, signed_at_ms: sg.signed_at_ms ?? null, signed_time: 'CLAIMED_BY_SIGNER', verifier_clock_ms: nowMs,
      external_timestamp: 'NONE', status: 'UNVERIFIED'},
    added_checks: added, v2: v2, boundary: BOUNDARY};
}

// ---- command line ---------------------------------------------------------------------------------------------------
const USAGE = 'usage: verify-credit-package-v3.mjs <package.json> (--trust <trust.json> | --trusted-keys <keys.json>) [--pins <pins.json>] [--trust-bundle <bundle.json>]\n'
  + '  [--registry-statement <copy.json>] [--originals <dir> --originals-channel <CHANNEL>] [--verification-statement <file> --statement-channel <CHANNEL>]\n'
  + '  [--now <ms|ISO time>] [--policy <policy.json>] [--out <report.json>] [--require-eligible]';
function readJson(file) { return JSON.parse(readFileSync(file, 'utf8')); }
export function main(argv, {out = process.stdout, err = process.stderr} = {}) {
  const args = {}, flags = new Set(['--require-eligible']);
  const pos = [];
  for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (flags.has(a)) args[a] = true; else if (a.startsWith('--')) args[a] = argv[++i]; else pos.push(a); }
  const usage = msg => { err.write(msg + '\n' + USAGE + '\n'); return 2; };
  if (pos.length !== 1 || !(args['--trust'] || args['--trusted-keys'])) return usage('missing package or trust file');
  let pkg, ctx;
  try {
    pkg = readJson(pos[0]);
    ctx = {trust: readJson(args['--trust'] || args['--trusted-keys']), pins: args['--pins'] ? readJson(args['--pins']) : {},
      bundle: args['--trust-bundle'] ? readJson(args['--trust-bundle']) : null, registryStatement: args['--registry-statement'] ? readJson(args['--registry-statement']) : null,
      policy: args['--policy'] ? readJson(args['--policy']) : undefined};
    if (args['--originals']) {
      ctx.originals = {};
      for (const f of readdirSync(args['--originals']).filter(f => f.endsWith('.json')).sort()) { const d = readJson(join(args['--originals'], f)); ctx.originals[d.evidence_id] = d; }
      ctx.originalsChannel = args['--originals-channel'] || 'UNDECLARED';
    }
    if (args['--verification-statement']) { ctx.verificationStatement = readFileSync(args['--verification-statement']); ctx.statementChannel = args['--statement-channel'] || 'UNDECLARED'; }
    if (args['--now']) { const n = /^\d+$/.test(args['--now']) ? Number(args['--now']) : Date.parse(args['--now']); if (!Number.isSafeInteger(n)) return usage('--now is not a time'); ctx.nowMs = n; }
    if (typeof ctx.trust !== 'object' || ctx.trust === null || Array.isArray(ctx.trust)) return usage('trust file is not an object');
  } catch (e) { return usage('unreadable input: ' + e.message); }
  const report = verifyCreditPackageV3(pkg, ctx), text = JSON.stringify(report, null, 2) + '\n';
  out.write(text);
  if (args['--out']) writeFileSync(args['--out'], text);
  const failed = DIMENSIONS.some(d => report.dimensions[d].status === 'FAIL');
  return failed || (args['--require-eligible'] && report.market_eligibility.status !== 'PASS') ? 1 : 0;
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exitCode = main(process.argv.slice(2));
