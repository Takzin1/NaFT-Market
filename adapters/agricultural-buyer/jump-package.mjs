/**
 * Read-only adapter for the signed agricultural buyer package of OPERATION JUMP
 * (NaFT-Market PR #9, `jump/src/package.mjs` at badc252, schema `naft-agricultural-buyer/2`).
 *
 * The adapter does not import or copy the PR #9 code. It re-implements, from the package
 * contents alone, the checks a buyer can do without the issuer's software:
 *
 * - integrity: canonical-JSON SHA-256 of the manifest against the trust anchor, Ed25519
 *   signature against the anchor's SPKI key, key hash;
 * - original document: SHA-256 of the embedded CSV bytes against every evidence row's rawHash,
 *   and each declared input against the CSV row its ref points to;
 * - calculation: the small formula language of the method (gt, gte, sub, mul, floorDiv) is
 *   evaluated with BigInt and compared with the declared result;
 * - boundary: the package must say it is not eligible, not certified and not registered.
 *
 * What it does not do: the full replay of PR #9 (`assemble`, scope derivation, buyer pack
 * rebuild). That needs PR #9's own verifier (`jump/verify.py`). The adapter reports it as
 * NOT_REPLAYED instead of claiming it. An anchor delivered together with the package is the same
 * channel as the package: only a key hash pinned through another route makes it independent.
 */
import {createHash, createPublicKey, verify} from 'node:crypto';
import {canonical, hashObject, HEX64, assertJsonSafe} from '../../packages/shared/canonical.mjs';
import {ensure, fail} from '../../packages/shared/errors.mjs';

export const JUMP_PACKAGE_SCHEMA = 'naft-agricultural-buyer/2';
export const JUMP_ANCHOR_SCHEMA = 'naft-evidence-trust-anchor/1';
export const JUMP_SOURCE = Object.freeze({repository: 'Takzin1/NaFT-Market', pull_request: 9, commit: 'badc25242c197411f97d7c203542a63354069ddf', module: 'jump/src/package.mjs'});
const ISSUER = 'SYN-JUMP';
const MANIFEST_KEYS = ['schema', 'issuer_id', 'claim', 'decision', 'market', 'dependencies', 'history', 'buyer', 'raw', 'pdf'];
const CSV_HEADER = 'evidence,farm,field,activity,start,end,kind,value,unit';
const OPS = new Set(['gt', 'gte', 'sub', 'mul', 'floorDiv']);

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

/** Evaluates one expression of the PR #9 method language over BigInt values. Unknown operators fail closed. */
function evaluate(expr, env) {
  if (typeof expr === 'string') { ensure(Object.hasOwn(env, expr), 'JUMP_FORMULA_UNKNOWN_NAME', 400); return env[expr]; }
  if (typeof expr === 'number') { ensure(Number.isSafeInteger(expr), 'JUMP_FORMULA_NUMBER', 400); return BigInt(expr); }
  ensure(Array.isArray(expr) && OPS.has(expr[0]) && expr.length >= 3, 'JUMP_FORMULA_OPERATOR', 400);
  const [op, ...args] = expr, v = args.map(a => evaluate(a, env));
  switch (op) {
    case 'gt': ensure(v.length === 2, 'JUMP_FORMULA_ARITY', 400); return v[0] > v[1] ? 1n : 0n;
    case 'gte': ensure(v.length === 2, 'JUMP_FORMULA_ARITY', 400); return v[0] >= v[1] ? 1n : 0n;
    case 'sub': ensure(v.length === 2, 'JUMP_FORMULA_ARITY', 400); return v[0] - v[1];
    case 'mul': return v.reduce((a, b) => a * b, 1n);
    case 'floorDiv': {
      ensure(v.length === 2 && v[1] > 0n, 'JUMP_FORMULA_ARITY', 400);
      const q = v[0] / v[1];
      return (v[0] % v[1] !== 0n && v[0] < 0n) ? q - 1n : q;
    }
    default: return fail('JUMP_FORMULA_OPERATOR', 400);
  }
}

function parseCsv(bytes) {
  const lines = bytes.toString('utf8').split('\n').filter(l => l.length > 0);
  ensure(lines[0] === CSV_HEADER, 'JUMP_CSV_HEADER', 400);
  const cols = CSV_HEADER.split(',');
  return lines.slice(1).map(l => {
    const cells = l.split(',');
    ensure(cells.length === cols.length, 'JUMP_CSV_ROW', 400);
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
  });
}

/**
 * Checks a PR #9 signed package. `pin` is an optional {key_sha256, manifest_sha256} received
 * through a route other than the package. Returns separated statuses; throws only for a package
 * that cannot be read at all.
 */
export function checkJumpPackage(envelope, anchor, {pin = null} = {}) {
  ensure(envelope && typeof envelope === 'object' && exactKeys(envelope, ['manifest', 'signature']), 'JUMP_ENVELOPE_SHAPE', 400);
  assertJsonSafe(envelope); assertJsonSafe(anchor);
  const m = envelope.manifest, s = envelope.signature;
  ensure(exactKeys(m, MANIFEST_KEYS) && m.schema === JUMP_PACKAGE_SCHEMA && m.issuer_id === ISSUER, 'JUMP_UNKNOWN_SCHEMA', 400);
  ensure(anchor && anchor.schema === JUMP_ANCHOR_SCHEMA && anchor.issuer_id === ISSUER && HEX64.test(anchor.manifest_sha256 || '') && HEX64.test(anchor.key_sha256 || ''), 'JUMP_ANCHOR_SHAPE', 400);
  const findings = [];
  const note = (code, detail) => findings.push(detail === undefined ? {code} : {code, detail});

  // Integrity: the manifest bytes, the key and the signature.
  const manifestSha = hashObject(m);
  let signatureValid = false;
  try {
    const der = Buffer.from(anchor.spki_base64, 'base64');
    const key = createPublicKey({key: der, type: 'spki', format: 'der'});
    signatureValid = key.asymmetricKeyType === 'ed25519' && der.toString('base64') === anchor.spki_base64 && sha(der) === anchor.key_sha256
      && s && s.algorithm === 'Ed25519' && s.key_sha256 === anchor.key_sha256
      && verify(null, Buffer.from(canonical(m)), key, Buffer.from(String(s.value), 'base64'));
  } catch { signatureValid = false; }
  if (manifestSha !== anchor.manifest_sha256) note('MANIFEST_HASH_MISMATCH');
  if (!signatureValid) note('SIGNATURE_INVALID');
  const integrity = manifestSha === anchor.manifest_sha256 && signatureValid ? 'PASS' : 'FAIL';

  // Trust: an anchor that came with the package is not an independent pin.
  let trust = 'SAME_CHANNEL_ONLY';
  if (pin) {
    const pinned = pin.key_sha256 === anchor.key_sha256 && (pin.manifest_sha256 === undefined || pin.manifest_sha256 === manifestSha);
    trust = pinned ? 'PINNED_OUT_OF_BAND' : 'PIN_MISMATCH';
    if (!pinned) note('PIN_MISMATCH');
  }

  // Original document: CSV bytes against the evidence hashes, declared inputs against CSV rows.
  const c = m.claim;
  let raw = null, rows = [];
  try { raw = Buffer.from(String(m.raw), 'base64'); rows = parseCsv(raw); } catch { note('ORIGINAL_UNREADABLE'); }
  const rawHash = raw ? sha(raw) : null;
  const evidence = Array.isArray(c?.evidence) ? c.evidence : [];
  if (!evidence.length) note('EVIDENCE_MISSING');
  for (const e of evidence) {
    if (e.rawHash !== rawHash) note('ORIGINAL_HASH_MISMATCH', e.evidence);
    if (e.missing !== false) note('EVIDENCE_MARKED_MISSING', e.evidence);
  }
  const inputs = c?.inputs && typeof c.inputs === 'object' ? c.inputs : {};
  for (const [name, value] of Object.entries(inputs)) {
    const ref = c.refs?.[name];
    const row = rows.find(r => r.evidence === ref);
    if (!row) { note('INPUT_WITHOUT_ORIGINAL_ROW', name); continue; }
    if (row.kind !== name || String(value) !== row.value) note('INPUT_DIFFERS_FROM_ORIGINAL', name);
    if (c.method?.units?.[name] !== undefined && row.unit !== c.method.units[name]) note('UNIT_DIFFERS_FROM_ORIGINAL', name);
    for (const k of ['farm', 'field', 'activity', 'start', 'end']) if (row[k] !== c.source?.[k]) note('ORIGINAL_SCOPE_DIFFERS', name + ':' + k);
  }
  const original = rows.length && !findings.some(f => /^(ORIGINAL|INPUT|UNIT|EVIDENCE)/.test(f.code)) ? 'MATCHES_DECLARED_INPUTS' : 'MISMATCH_OR_UNREADABLE';

  // Calculation: re-evaluate the method's conditions and formula.
  let reproducibility = 'FAIL', recomputedMicro = null;
  try {
    ensure(hashObject(c.method) === c.methodHash, 'JUMP_METHOD_HASH', 400);
    const env = {};
    for (const [k, v] of Object.entries(inputs)) { ensure(Number.isSafeInteger(v), 'JUMP_INPUT_INTEGER', 400); env[k] = BigInt(v); }
    for (const [k, v] of Object.entries(c.method.factors || {})) { ensure(Number.isSafeInteger(v), 'JUMP_FACTOR_INTEGER', 400); env[k] = BigInt(v); }
    const conditionsHold = (c.method.conditions || []).every(cond => evaluate(cond, env) === 1n);
    recomputedMicro = conditionsHold ? evaluate(c.method.formula, env) : 0n;
    reproducibility = Number.isSafeInteger(c.micro) && recomputedMicro === BigInt(c.micro) ? 'PASS' : 'FAIL';
    if (reproducibility === 'FAIL') note('CALCULATION_DIFFERS', {declared: c.micro, recomputed: String(recomputedMicro)});
  } catch (e) { note('CALCULATION_NOT_EVALUABLE', e.code || e.message); }

  // Boundary: PR #9 never makes a package eligible, certified or registered.
  const mk = m.market || {};
  const boundaryOk = mk.eligible === false && mk.certifiedMicro === null && mk.verifiedMicro === null && mk.registry === 'UNCONFIRMED'
    && c?.method?.status === 'RESEARCH_ASSUMPTIONS_ONLY' && c?.method?.officialFactor === null;
  if (!boundaryOk) note('BOUNDARY_VIOLATION');

  return {
    schema: 'nftm-jump-package-check/1', source: JUMP_SOURCE, claim_id: c?.claimId ?? null, scope: c?.scope ?? null,
    manifest_sha256: manifestSha, integrity_status: integrity, trust_status: trust, original_document_status: original,
    reproducibility_status: reproducibility, recomputed_research_micro: recomputedMicro === null ? null : String(recomputedMicro),
    boundary_status: boundaryOk ? 'PASS' : 'FAIL', full_replay_status: 'NOT_REPLAYED',
    full_replay_note: 'Scope derivation and buyer pack rebuild need the PR #9 verifier (jump/verify.py); the market does not run it.',
    decision: m.decision ? {at: m.decision.at, expires: m.decision.expires} : null,
    research_estimate_only: true, tradable_quantity: null, findings,
  };
}

/**
 * Projects a checked package into the evidence argument of market-domain `tradability`. PR #9 never
 * makes a package eligible, so the projection is never eligible either: the most it can say is that
 * the research evidence is current. Stale decisions and failed checks become STALE.
 */
export function toMarketEvidence(check, {nowIso}) {
  ensure(check && check.schema === 'nftm-jump-package-check/1', 'JUMP_CHECK_REQUIRED', 400);
  const passed = check.integrity_status === 'PASS' && check.reproducibility_status === 'PASS' && check.boundary_status === 'PASS'
    && check.original_document_status === 'MATCHES_DECLARED_INPUTS' && check.trust_status !== 'PIN_MISMATCH';
  const fresh = check.decision && nowIso >= check.decision.at && nowIso < check.decision.expires;
  return {status: passed && fresh ? 'CURRENT' : 'STALE', eligible: false, source: 'naft-market-pr9:' + JUMP_SOURCE.commit.slice(0, 12)};
}
