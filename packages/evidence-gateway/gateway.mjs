/**
 * Evidence Gateway — the only boundary between the market and NaFT dMRV Core.
 *
 * Verifies published NaFT outputs with independently written checks and turns them into
 * evidence records the market can reference. It never re-implements NaFT's compiler,
 * impact analysis or dependency algorithms: those results arrive as data and are checked
 * for internal consistency and against independently pinned hashes.
 *
 * A hash match proves byte consistency with a pin. It does not prove authenticity of the
 * observations, scientific validity, legal rights or that anything is a credit.
 */
import {fail, ensure} from '../shared/errors.mjs';
import {hashObject, assertJsonSafe, HEX64, sha256Hex} from '../shared/canonical.mjs';
import {inspectNaftReceipt} from '../../src/naft-receipt-adapter.mjs';

export const COMPILER_SCHEMA = 'naft-evidence-compiler-package-1';
export const NAFT_REPOSITORY = 'Takzin1/NaFT';
const DECISIONS = ['ACCEPT', 'REJECT', 'NEED_MORE_EVIDENCE', 'ABSTAIN'];
const EVAL_STATUSES = ['AUTO_REEVALUATED', 'EVIDENCE_REQUIRED', 'HUMAN_REVIEW_REQUIRED', 'UNSUPPORTED'];
const MAX_ENVELOPE_BYTES = 2 * 1024 * 1024;

function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
function check(list, code, ok) { list.push({check: code, pass: !!ok}); return !!ok; }

/** Pins come from a reviewed trust path (config file or admin action), never from the imported file. */
export function preparePin(pin) {
  ensure(isObj(pin) && HEX64.test(pin.package_hash || ''), 'INVALID_PIN', 400);
  ensure(['NAFT_COMPILER_PACKAGE', 'NAFT_BLUECARBON_RECEIPT'].includes(pin.kind), 'INVALID_PIN_KIND', 400);
  ensure(typeof pin.source_repository === 'string' && pin.source_repository.length <= 120, 'INVALID_PIN_SOURCE', 400);
  if (pin.kind === 'NAFT_COMPILER_PACKAGE') {
    ensure(pin.source_repository === NAFT_REPOSITORY && /^[0-9a-f]{40}$/.test(pin.source_commit || ''), 'INVALID_PIN_SOURCE_COMMIT', 400);
    ensure(typeof pin.claim_id === 'string' && typeof pin.methodology_key === 'string', 'INVALID_PIN_BINDING', 400);
  }
  return {kind: pin.kind, package_hash: pin.package_hash, source_repository: pin.source_repository, source_commit: pin.source_commit || null,
    claim_id: pin.claim_id || null, methodology_key: pin.methodology_key || null, note: typeof pin.note === 'string' ? pin.note.slice(0, 300) : null};
}

/**
 * Verify one Compiler Package Envelope. Returns a report; never throws for data problems
 * after the size/shape gate, so the caller can show every failed check.
 */
export function verifyCompilerEnvelope(envelope, {pin, source_repository, source_commit}) {
  const checks = [];
  if (!isObj(envelope) || Object.keys(envelope).sort().join() !== 'document,package_hash') fail('ENVELOPE_SHAPE', 400);
  if (Buffer.byteLength(JSON.stringify(envelope)) > MAX_ENVELOPE_BYTES) fail('ENVELOPE_TOO_LARGE', 413);
  assertJsonSafe(envelope);
  const doc = envelope.document, hash = envelope.package_hash;
  const digestOk = check(checks, 'SHA256_CANONICAL_DOCUMENT', HEX64.test(hash || '') && isObj(doc) && hashObject(doc) === hash);
  check(checks, 'PINNED_THROUGH_INDEPENDENT_PATH', !!pin && pin.package_hash === hash && pin.kind === 'NAFT_COMPILER_PACKAGE');
  check(checks, 'SOURCE_REPOSITORY_PINNED', !!pin && source_repository === NAFT_REPOSITORY && pin.source_repository === source_repository);
  check(checks, 'SOURCE_COMMIT_PINNED', !!pin && /^[0-9a-f]{40}$/.test(source_commit || '') && pin.source_commit === source_commit);
  const schemaOk = check(checks, 'SCHEMA', isObj(doc) && doc.schema === COMPILER_SCHEMA);
  if (!digestOk || !schemaOk) return {ok: false, checks, failures: checks.filter(c => !c.pass).map(c => c.check)};
  const m = doc.methodology || {}, key = m.methodology_id + '@' + m.methodology_version;
  check(checks, 'RESEARCH_BOUNDARY', doc.formal_certification === false && isObj(doc.calculation) && doc.calculation.result === null && ['DRAFT', 'ATTESTED_RESEARCH_PACKAGE'].includes(doc.status));
  check(checks, 'METHODOLOGY_VERSION_BINDING', typeof m.methodology_id === 'string' && typeof m.methodology_version === 'string' && HEX64.test(m.pack_hash || '') &&
    typeof m.rule_pack_version === 'string' && !!pin && pin.methodology_key === key);
  check(checks, 'CLAIM_BINDING', typeof doc.claim_id === 'string' && isObj(doc.activity_identity) && doc.activity_identity.id === doc.claim_id && !!pin && pin.claim_id === doc.claim_id);
  check(checks, 'INPUT_FINGERPRINT', HEX64.test(doc.input_fingerprint || ''));
  // Provenance graph: reference, schema, closure, package node.
  const g = doc.provenance_graph, nodeIds = new Set();
  let graphOk = isObj(g) && doc.provenance_graph_reference === hashObject(g) && g.schema === 'naft-provenance-1' && g.edge_direction === 'dependency_to_dependent' &&
    Array.isArray(g.nodes) && Array.isArray(g.edges);
  if (graphOk) {
    for (const n of g.nodes) { if (!isObj(n) || typeof n.id !== 'string' || nodeIds.has(n.id) || !HEX64.test(n.hash || '')) { graphOk = false; break; } nodeIds.add(n.id); }
    graphOk = graphOk && g.edges.every(e => isObj(e) && nodeIds.has(e.from) && nodeIds.has(e.to)) && nodeIds.has('package:' + doc.claim_id);
  }
  check(checks, 'PROVENANCE_GRAPH', graphOk);
  // Evidence manifests: each manifest hash, unique IDs, present in the graph.
  const manifests = Array.isArray(doc.evidence_manifests) ? doc.evidence_manifests : null, ids = new Set();
  check(checks, 'EVIDENCE_MANIFEST_HASHES', !!manifests && manifests.every(x => {
    if (!isObj(x) || typeof x.id !== 'string' || ids.has(x.id)) return false;
    ids.add(x.id);
    const {manifest_hash, ...rest} = x;
    return HEX64.test(manifest_hash || '') && hashObject(rest) === manifest_hash && nodeIds.has('evidence:' + x.id);
  }));
  // Human decisions: binding hash, binding to this input and Pack.
  const decisions = Array.isArray(doc.human_decisions) ? doc.human_decisions : [];
  const decisionResults = decisions.map(d => {
    const binding = isObj(d) ? {claim_id: d.claim_id, run_id: d.run_id, exception_code: d.exception_code, input_fingerprint: d.input_fingerprint, pack_hash: d.pack_hash, reviewer: d.reviewer, reason: d.reason, decision: d.decision} : null;
    const valid = !!binding && d.decision_hash === hashObject(binding) && d.claim_id === doc.claim_id && d.input_fingerprint === doc.input_fingerprint && d.pack_hash === m.pack_hash && DECISIONS.includes(d.decision);
    return {exception_code: isObj(d) ? d.exception_code : null, decision: isObj(d) ? d.decision : null, binding_valid: valid, reviewer_identity_verified: false};
  });
  check(checks, 'HUMAN_DECISION_BINDINGS', decisionResults.every(d => d.binding_valid));
  const ev = isObj(doc.evaluation) ? doc.evaluation : {};
  check(checks, 'EVALUATION_SHAPE', EVAL_STATUSES.includes(ev.status) && Array.isArray(ev.missing_evidence) && Array.isArray(ev.outstanding_issues));
  const failures = checks.filter(c => !c.pass).map(c => c.check);
  const supersedes = graphOk ? g.edges.filter(e => e.type === 'supersedes').map(e => e.from.replace(/^package:/, '')).filter(h => HEX64.test(h)) : [];
  const outstanding = (ev.outstanding_issues || []).map(i => ({code: i.code, status: i.status}));
  return {
    ok: failures.length === 0, checks, failures,
    record: failures.length ? null : {
      kind: 'NAFT_COMPILER_PACKAGE', package_hash: hash, claim_ids: [doc.claim_id], methodology_key: key, pack_hash: m.pack_hash,
      source_repository, source_commit, document_status: doc.status, evaluation_status: ev.status,
      outstanding, missing_evidence: ev.missing_evidence.slice(), human_decisions: decisionResults,
      eligible: ev.status === 'AUTO_REEVALUATED' && outstanding.length === 0,
      supersedes: supersedes.length === 1 ? supersedes[0] : null,
      evidence_ids: [...ids].sort(), graph: {nodes: g.nodes.map(n => ({id: n.id, type: n.type, hash: n.hash})), edges: g.edges.map(e => ({from: e.from, to: e.to, type: e.type}))}
    }
  };
}

/** Wraps the unchanged BlueCarbon Bridge v1 inspection (naft-edition-bridge-receipt/1). */
export function verifyBlueCarbonReceipt(receipt, pin) {
  ensure(!!pin && pin.kind === 'NAFT_BLUECARBON_RECEIPT', 'PACKAGE_NOT_PINNED', 409);
  let provenance;
  try { provenance = inspectNaftReceipt(receipt, pin.package_hash); }
  catch (error) { fail(String(error.message).replace(/^NFTM_BRIDGE_BLOCKED:/, 'RECEIPT_'), 422); }
  const claims = receipt.claims.map(c => c.claim_id), eligible = receipt.claims.filter(c => c.readiness === 'RESEARCH_ESTIMATE').map(c => c.claim_id);
  return {ok: true, checks: [{check: 'BLUECARBON_BRIDGE_V1', pass: true}], failures: [], record: {
    kind: 'NAFT_BLUECARBON_RECEIPT', package_hash: provenance.receipt_sha256, claim_ids: claims, methodology_key: provenance.methodology_reference,
    source_repository: provenance.source_repository, source_commit: null, document_status: 'RESEARCH_RECEIPT', evaluation_status: provenance.evidence_gaps ? 'EVIDENCE_GAPS_PRESENT' : 'RESEARCH_ESTIMATE',
    outstanding: [], missing_evidence: [], human_decisions: [], eligible_claims: eligible, eligible: eligible.length > 0, supersedes: null,
    evidence_ids: [], graph: null, source_package_sha256: provenance.source_package_sha256}};
}

/** Does `seed` (e.g. 'evidence:<id>' or 'methodology:<key>') reach the package node? BFS over the package's own graph. */
export function graphReaches(record, seed) {
  if (!record.graph) return null;
  const adjacency = new Map();
  for (const e of record.graph.edges) { if (!adjacency.has(e.from)) adjacency.set(e.from, []); adjacency.get(e.from).push(e.to); }
  const target = 'package:' + record.claim_ids[0];
  if (!record.graph.nodes.some(n => n.id === seed)) return false;
  const seen = new Set([seed]), queue = [seed];
  for (let i = 0; i < queue.length; i++) {
    if (queue[i] === target) return true;
    for (const next of adjacency.get(queue[i]) || []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  return false;
}

/** Public view: no farmer identity, no field identifiers, no normalised observation data. */
export function redactedView(record, fieldKey) {
  const mask = id => /^field:/.test(id) ? 'field:masked-' + sha256Hex(fieldKey + id).slice(0, 12) : id;
  return {
    kind: record.kind, package_hash: record.package_hash, claim_ids: record.claim_ids, methodology_key: record.methodology_key,
    source_repository: record.source_repository, source_commit: record.source_commit, status: record.status, document_status: record.document_status,
    evaluation_status: record.evaluation_status, eligible: record.eligible, outstanding: record.outstanding, missing_evidence: record.missing_evidence,
    human_decisions: record.human_decisions, supersedes: record.supersedes, superseded_by: record.superseded_by, lineage_root: record.lineage_root,
    evidence_ids: record.evidence_ids,
    graph: record.graph ? {nodes: record.graph.nodes.map(n => ({id: mask(n.id), type: n.type, hash: n.hash})), edges: record.graph.edges.map(e => ({from: mask(e.from), to: mask(e.to), type: e.type}))} : null,
    imported_at: record.imported_at, revocation: record.revocation || null,
    boundary: 'Hash and pin consistency only. Not authenticity of observations, scientific validity, legal rights or certification. Farmer and field identifiers are not exposed.'
  };
}
