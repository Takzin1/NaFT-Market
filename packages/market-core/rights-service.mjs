/**
 * Phase IV environmental value — rights state of synthetic credits and registry reconciliation, installed on
 * MarketService.prototype. Every state change runs inside MarketService.execute (one transaction, audit entry,
 * idempotency record and journal line); the transitions, their conditions and approvers come from
 * packages/rights-engine/rights-model.mjs.
 *
 *   SUBMIT_CREDIT_EVIDENCE      registrant: activity record and synthetic evidence documents
 *   UPDATE_CREDIT_EVIDENCE      registrant: a new version of one document (after verification it opens a dispute)
 *   REQUEST_CREDIT_TRANSITION   registrant or holder: quantify, request verification, issuance, listing, transfer, retirement
 *   DECIDE_CREDIT_TRANSITION    staff: verify, dispute, restore, invalidate; two-person rules; manual registry confirmation
 *   INGEST_CREDIT_REGISTRY_EVENT  internal source: the (mock) registry's answer to a registry request
 *   RECONCILE_CREDIT_REGISTRY   staff: compare a registry statement with the internal records
 *
 * A credit linked to a market asset (LIST) is the asset's rights record. Whenever the credit is disputed, the
 * asset is suspended through the existing path (orders cancelled, settlements held, a re-verification request
 * that a person decides), and it cannot resume while the credit is DISPUTED or INVALIDATED. Trading the asset
 * moves market units between tenants; it never moves the credit's holder, which only a registry confirmation does.
 *
 * Quantification runs quantify() on the stored documents with the methodology registry of this process
 * (config/methodologies). Replaying a journal with different packs gives different result hashes and the
 * replay stops, which is intended: a pack is identified by its content.
 */
import {fail, ensure} from '../shared/errors.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {makeId, isId} from '../shared/ids.mjs';
import {S} from '../shared/schema.mjs';
import {parseRational, cmp, rat} from '../shared/rational.mjs';
import {formatScaled, currency as currencyOf} from '../shared/money.mjs';
import {ACCOUNTS} from '../ledger-engine/ledger.mjs';
import {quantify, checkActivity, evidenceRoot} from '../quantification-engine/quantify.mjs';
import {loadMethodologyRegistry} from '../quantification-engine/packs.mjs';
import {buildCarbonDag} from '../evidence-graph/carbon-dag.mjs';
import {merkleProof} from '../shared/merkle.mjs';
import {assembleCreditPackage} from '../buyer-verification/credit-package.mjs';
import {valuate, VALUATION_BOUNDARY} from '../valuation-engine/valuation.mjs';
import {TRANSITIONS, RIGHTS_STATES, RIGHTS_BOUNDARY, RIGHTS_SCHEMA, REGISTRY_STATES, DISPUTE_CODES, PARTY_TRANSITIONS, OPERATOR_TRANSITIONS, REGISTRY_TRANSITIONS, CONDITIONS,
  historyEntry, verifyHistory, detectRightsConflicts, targetState, allowedFrom, checkConditions} from '../rights-engine/rights-model.mjs';
import {registryConfig, REGISTRY_IDS, EVENT_TRANSITION, EVENT_REQUEST_KIND, REGISTRY_EVENT_TYPES, REGISTRY_ENTRY_STATUSES} from '../../adapters/credit-registry/interfaces.mjs';
import {assuranceLayers} from '../rights-engine/assurance-layers.mjs';
import {checkClaimLedger} from '../rights-engine/claim-ledger.mjs';
import {assessStatement, compareStatement, fingerprintOf, advanceFingerprints, EFFECTS, DEFAULT_MAX_STATEMENT_AGE_MS, RECONCILIATION_V2_SCHEMA} from '../rights-engine/reconciliation-v2.mjs';
import {parseScaled} from '../shared/money.mjs';

const iso = ms => new Date(ms).toISOString();
const EVD = /^EVD-[A-Z0-9-]{1,60}$/, NAME = /^[a-z][a-z0-9_]{0,63}$/, DOC_KEY = /^[a-z][a-z0-9_]{0,40}$/, DOC_TEXT = /^[A-Za-z0-9_.:\- ]{0,80}$/;
// Keys that would carry personal data or field geometry are refused in synthetic evidence documents.
const FORBIDDEN_DOC_KEY = /^(lat|lon|lng|latitude|longitude|coord|coordinates|geometry|geojson|polygon|address|name|owner|farmer|person|email|phone|tel|birth|passport|account)(_|$)/;
const HOLDER_PERMISSION = Object.freeze({LIST: 'TRADE', UNLIST: 'TRADE', REQUEST_TRANSFER: 'TRADE', REQUEST_RETIREMENT: 'RETIRE'});
const LIVE_ORDER = o => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED';
const OPEN_SETTLEMENT = ['PENDING', 'FAILED_RETRYABLE', 'ON_HOLD'];
let defaultRegistry = null;
export function defaultMethodologyRegistry() { return defaultRegistry ||= loadMethodologyRegistry(); }

export function rightsState() {
  return {credits: new Map(), creditEvidence: new Map(), creditRegistryRequests: new Map(), creditRegistryEvents: new Map(), creditReconciliations: new Map(), creditFindings: new Map(),
    // Version 5 (PROJECT VERITAS): finding fingerprints and the last accepted statement of each registry.
    creditFindingFingerprints: new Map(), creditStatementCursors: new Map()};
}
export const RIGHTS_COUNTERS = Object.freeze({credit: 0, credit_registry_request: 0, credit_reconciliation: 0, credit_finding: 0});

function checkDocument(d, activityId) {
  ensure(d && typeof d === 'object' && !Array.isArray(d), 'CREDIT_EVIDENCE_INVALID', 400);
  for (const k of Object.keys(d)) ensure(['schema', 'evidence_id', 'type', 'activity_id', 'synthetic', 'note', 'content'].includes(k), 'CREDIT_EVIDENCE_FIELD_REFUSED:' + k, 400);
  ensure(d.schema === 'nftm-synthetic-evidence/1' && d.synthetic === true && d.activity_id === activityId && EVD.test(d.evidence_id || '') && NAME.test(d.type || ''), 'CREDIT_EVIDENCE_INVALID', 400);
  ensure(d.note === undefined || (typeof d.note === 'string' && d.note.length <= 200 && !/@|[0-9]{10,}/.test(d.note)), 'CREDIT_EVIDENCE_NOTE_REFUSED', 400);
  ensure(d.content && typeof d.content === 'object' && !Array.isArray(d.content) && Object.keys(d.content).length <= 32, 'CREDIT_EVIDENCE_CONTENT_INVALID', 400);
  for (const [k, v] of Object.entries(d.content)) {
    ensure(DOC_KEY.test(k) && !FORBIDDEN_DOC_KEY.test(k), 'CREDIT_EVIDENCE_FIELD_REFUSED:' + k, 400);
    ensure((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || (typeof v === 'string' && DOC_TEXT.test(v) && !/[0-9]{10,}/.test(v)), 'CREDIT_EVIDENCE_VALUE_REFUSED:' + k, 400);
  }
}
const overlaps = (a, b) => !(a.end < b.start || b.end < a.start);
const inRegistry = o => REGISTRY_STATES.includes(o.state) || (o.state === 'DISPUTED' && REGISTRY_STATES.includes(o.disputed_from));
const decimalCmp = (a, b) => cmp(parseRational(a), parseRational(b));

export const rightsMethods = {
  methodologyRegistry() { return this.methodologies || defaultMethodologyRegistry(); },
  creditOr404(id) { const r = isId('credit_id', id) && this.s.credits.get(id); if (!r) fail('CREDIT_NOT_FOUND', 404); return r; },
  /** The stored documents of a record as quantify() sees them: the latest version of each, with its hash now. */
  creditActivity(r) {
    const evidence = r.evidence.map(e => { const v = this.s.creditEvidence.get(e.evidence_id).versions.at(-1); return {evidence_id: e.evidence_id, type: v.doc.type, sha256: hashObject(v.doc)}; });
    return {activity_id: r.activity_id, methodology: r.methodology, inputs: r.inputs, monitoring: r.monitoring, evidence};
  },
  currentQuantification(r) { return quantify(this.methodologyRegistry(), r.methodology, this.creditActivity(r)); },
  liveCredits() { return [...this.s.credits.values()].filter(c => c.state !== 'INVALIDATED'); },
  openFindings(creditId) { return [...this.s.creditFindings.values()].filter(f => f.credit_id === creditId && f.status === 'OPEN' && f.disputing); },
  /** Facts for every condition of the rights model, for one record and one transition. */
  rightsFacts(r, name, actor, ev, now, extra = {}) {
    const need = new Set(TRANSITIONS[name].conditions), f = {};
    const q = (need.has('QUANTIFICATION_COMPUTED') || need.has('QUANTIFICATION_CURRENT') || need.has('ATTESTED_RESULT_MATCHES') || need.has('VERIFICATION_CURRENT')) ? this.currentQuantification(r) : null;
    if (need.has('EVIDENCE_INTACT')) f.EVIDENCE_INTACT = r.evidence.every(e => { const v = this.s.creditEvidence.get(e.evidence_id).versions.at(-1); return hashObject(v.doc) === e.sha256 && v.sha256 === e.sha256; }) || 'STORED_DOCUMENT_HASH_DIFFERS';
    if (need.has('METHODOLOGY_EXECUTABLE')) { const e = this.methodologyRegistry().get(r.methodology.methodology_id, r.methodology.methodology_version); f.METHODOLOGY_EXECUTABLE = !e ? 'UNKNOWN_METHODOLOGY' : e.pack.status === 'EXECUTABLE' || e.pack.status; }
    if (q) {
      f.QUANTIFICATION_COMPUTED = q.status === 'COMPUTED' || q.status;
      f.QUANTIFICATION_CURRENT = (r.quantification && r.quantification.result_hash === q.result_hash) || 'RESULT_HASH_CHANGED';
      f.ATTESTED_RESULT_MATCHES = (ev.attested_result_hash === q.result_hash && q.status === 'COMPUTED') || 'ATTESTED_HASH_IS_NOT_THE_CURRENT_RESULT';
      f.VERIFICATION_CURRENT = (r.verification && r.verification.attested_result_hash === q.result_hash) || 'VERIFIED_RESULT_IS_NOT_CURRENT';
    }
    if (need.has('VERIFIER_INDEPENDENT')) f.VERIFIER_INDEPENDENT = (actor.tenant_id !== r.registrant_tenant && actor.user_id !== r.submitted_by && !(r.quantification && r.quantification.by === actor.user_id)) || 'VERIFIER_NOT_INDEPENDENT';
    if (need.has('NO_DOUBLE_ISSUANCE')) {
      const other = this.liveCredits().find(o => o.credit_id !== r.credit_id && inRegistry(o)
        && o.activity_id === r.activity_id && o.methodology.methodology_id === r.methodology.methodology_id && overlaps(o.monitoring, r.monitoring));
      f.NO_DOUBLE_ISSUANCE = !other || 'SAME_CLAIM_IN:' + other.credit_id;
    }
    if (need.has('NO_DOUBLE_COUNTING')) {
      // The same activity and period under another methodology, or a shared evidence document, would count one reduction twice.
      const ids = new Set(r.evidence.map(e => e.evidence_id));
      const other = this.liveCredits().find(o => o.credit_id !== r.credit_id && (o.evidence_root === r.evidence_root || o.evidence.some(e => ids.has(e.evidence_id))
        || (inRegistry(o) && o.activity_id === r.activity_id && o.methodology.methodology_id !== r.methodology.methodology_id && overlaps(o.monitoring, r.monitoring))));
      f.NO_DOUBLE_COUNTING = !other || 'SAME_REDUCTION_IN:' + other.credit_id;
    }
    if (need.has('REGISTRY_CONFIGURED')) f.REGISTRY_CONFIGURED = REGISTRY_IDS.includes(ev.registry_id) || 'REGISTRY_NOT_CONFIGURED';
    if (need.has('REGISTRY_REFERENCE_UNIQUE')) { const o = [...this.s.credits.values()].find(c => c.credit_id !== r.credit_id && c.registry && c.registry.registry_reference === ev.registry_reference); f.REGISTRY_REFERENCE_UNIQUE = !o || 'REFERENCE_USED_BY:' + o.credit_id; }
    if (need.has('QUANTITY_AS_REQUESTED')) f.QUANTITY_AS_REQUESTED = (r.pending_registry_request && decimalCmp(ev.issued_quantity, r.pending_registry_request.requested_quantity) === 0) || 'QUANTITY_DIFFERS_FROM_REQUEST';
    if (need.has('REGISTRY_MATCHES_REQUEST')) {
      const p = r.pending_registry_request, kind = extra.kind;
      f.REGISTRY_MATCHES_REQUEST = (p && p.request_id === extra.request_id && p.kind === kind && p.registry_id === extra.registry_id
        && (kind !== 'TRANSFER' || !name.startsWith('CONFIRM') || ev.to_tenant === p.to_tenant) && (kind === 'ISSUANCE' || !name.startsWith('CONFIRM') || ev.registry_reference === r.registry.registry_reference)) || 'REGISTRY_ANSWER_DOES_NOT_MATCH_REQUEST';
    }
    if (need.has('ASSET_LINKABLE')) {
      const a = this.s.assets.get(ev.asset_id);
      const linked = [...this.s.credits.values()].find(c => c.asset_link && c.asset_link.active && c.asset_link.asset_id === ev.asset_id);
      f.ASSET_LINKABLE = !a ? 'ASSET_NOT_FOUND' : a.owner_tenant !== r.holder_tenant ? 'ASSET_NOT_OWNED_BY_HOLDER' : a.market_status !== 'LISTABLE' ? 'ASSET_NOT_LISTABLE'
        : linked ? 'ASSET_LINKED_TO:' + linked.credit_id : cmp(rat(BigInt(a.quantity_total), 10n ** BigInt(a.quantity_decimals)), parseRational(r.registry.issued_quantity)) > 0 ? 'ASSET_EXCEEDS_ISSUED_QUANTITY' : true;
    }
    if (need.has('ASSET_UNWOUND')) f.ASSET_UNWOUND = this.assetUnwound(r) || 'ASSET_HAS_ORDERS_SETTLEMENTS_OR_UNITS_OUTSIDE_HOLDER';
    if (need.has('REGISTRY_RECONCILED')) f.REGISTRY_RECONCILED = (r.registry && r.registry.reconciled === true) || 'NOT_RECONCILED_SINCE_LAST_REGISTRY_CHANGE';
    if (need.has('NO_OPEN_FINDING')) f.NO_OPEN_FINDING = !this.openFindings(r.credit_id).length || 'OPEN_FINDING';
    if (need.has('NO_PENDING_REGISTRY_REQUEST')) f.NO_PENDING_REGISTRY_REQUEST = !r.pending_registry_request || 'PENDING:' + r.pending_registry_request.request_id;
    if (need.has('TRANSFER_TARGET_VALID')) { const t = this.tenants.get(ev.to_tenant); f.TRANSFER_TARGET_VALID = (t && t.kind !== 'OPERATOR' && ev.to_tenant !== r.holder_tenant) || 'TRANSFER_TARGET_INVALID'; }
    return {facts: f, quantification: q};
  },
  assetUnwound(r) {
    if (!r.asset_link) return true;
    const id = r.asset_link.asset_id, asset = this.s.assets.get(id);
    if ([...this.s.orders.values()].some(o => o.asset_id === id && LIVE_ORDER(o))) return false;
    if ([...this.s.settlements.values()].some(s => s.asset_id === id && OPEN_SETTLEMENT.includes(s.status))) return false;
    return this.unitsOutsideHolder(asset, r.holder_tenant).length === 0;
  },
  /** Tenants other than the registry holder that hold market units of a linked asset (market units are not rights). */
  unitsOutsideHolder(asset, holder) {
    const out = [], instrument = 'ASSET:' + asset.asset_id;
    for (const [k, v] of this.s.ledger.balances) {
      const [account, ins] = k.split('|');
      if (ins !== instrument || v === 0n || account.startsWith('REGISTRY-ISSUER') || account === ACCOUNTS.retired) continue;
      if (!account.includes(':' + holder + ':') && !account.endsWith(':' + holder)) out.push({account, units: formatScaled(v, asset.quantity_decimals)});
    }
    return out;
  },

  /**
   * Applies one transition: state, record fields, one history entry. Refuses unless the state allows it and every
   * condition holds; the refusal names the failed conditions.
   */
  applyTransition(tx, r, name, {actor, approvers = [actor.user_id], ev = {}, reason = null, now, extra = {}, patch = {}}) {
    ensure(allowedFrom(name, r), 'CREDIT_TRANSITION_NOT_ALLOWED_FROM:' + r.state, 409);
    const {facts, quantification} = this.rightsFacts(r, name, actor, ev, now, extra);
    const conditions = checkConditions(name, facts), failed = conditions.filter(c => !c.ok);
    if (failed.length) fail('CREDIT_CONDITIONS_UNMET', 409, failed.map(c => c.id + (c.detail ? ':' + c.detail : '')));
    const to = targetState(name, r);
    ensure(RIGHTS_STATES.includes(to), 'CREDIT_TARGET_STATE_UNKNOWN', 500);
    const next = {...r, ...patch, state: to, revision: r.revision + 1};
    const entry = historyEntry(r, {transition: name, from: r.state, to, at: iso(now), actor: {user_id: actor.user_id, tenant_id: actor.tenant_id, roles: actor.roles.slice().sort()},
      approvers: approvers.slice(), conditions, evidence: ev, reason, journal_seq: this.commandSeq ?? null});
    next.history = r.history.concat([entry]);
    next.history_head = entry.entry_hash;
    tx.put(this.s.credits, r.credit_id, next);
    return {record: next, entry, quantification};
  },
  /** Opens a dispute: the transition, then the suspension of a linked asset (human decision required to resume). */
  disputeCredit(tx, r, {actor, code, note, now, system = false, approvers}) {
    ensure(DISPUTE_CODES.includes(code), 'DISPUTE_CODE_UNKNOWN', 400);
    const name = system ? 'SYSTEM_DISPUTE' : 'DISPUTE';
    const res = this.applyTransition(tx, r, name, {actor, approvers, ev: {dispute_code: code}, reason: note, now,
      patch: {disputed_from: r.state, dispute: {code, note, by: actor.user_id, at: iso(now), system}, pending_decision: null}});
    const suspended = this.suspendLinkedAsset(tx, res.record, code, note, now);
    this.alert(tx, now, {kind: 'CREDIT_DISPUTED', severity: 'HIGH', credit_id: r.credit_id, dispute_code: code, asset_id: suspended, message: 'Credit rights record disputed (' + code + '). A person decides; nothing is reversed.'});
    return {record: this.s.credits.get(r.credit_id), suspended_asset: suspended};
  },
  suspendLinkedAsset(tx, r, code, note, now) {
    if (!r.asset_link || !r.asset_link.active) return null;
    const asset = this.s.assets.get(r.asset_link.asset_id);
    // An asset that is already suspended gets one more request, so it cannot resume while the credit is disputed.
    if (!asset || asset.market_status === 'DELISTED') return asset ? asset.asset_id : null;
    const summary = {affected_assets: [], cancelled_orders: [], held_settlements: [], risk_notices: [], reverification_requests: [], frozen_distributions: []};
    this.suspendAsset(tx, {asset_id: asset.asset_id, classification: 'SEMANTIC_CHANGE', requires_human: true, successor_package_hash: null, target_methodology_key: null},
      {event_id: 'CREDIT:' + r.credit_id + ':' + r.revision, type: 'CREDIT_RIGHTS_DISPUTED', reason: code + (note ? ': ' + note : ''), source: 'rights-engine', subject: {credit_id: r.credit_id}}, now, summary, {kind: 'IN_ORDER'});
    return asset.asset_id;
  },
  /** True while a credit linked to the asset is DISPUTED or INVALIDATED (re-verification precondition CREDIT_RIGHTS_RESTORED). */
  creditBlocksAsset(assetId) {
    return [...this.s.credits.values()].some(c => c.asset_link && c.asset_link.asset_id === assetId && (c.state === 'DISPUTED' || c.state === 'INVALIDATED'));
  },
  registryRequest(tx, r, kind, now, fields) {
    const id = makeId('credit_registry_request_id', this.next(tx, 'credit_registry_request'));
    const req = {request_id: id, kind, credit_id: r.credit_id, registry_id: fields.registry_id, status: 'OPEN', created_at: iso(now), from_state: r.state, holder_tenant: r.holder_tenant,
      registry_reference: r.registry ? r.registry.registry_reference : null, requested_quantity: fields.requested_quantity ?? null, to_tenant: fields.to_tenant ?? null,
      mode: registryConfig(fields.registry_id).mode};
    tx.put(this.s.creditRegistryRequests, id, req);
    return req;
  },
  closeRegistryRequest(tx, requestId, status, now, by) {
    const q = this.s.creditRegistryRequests.get(requestId);
    if (q) tx.update(this.s.creditRegistryRequests, requestId, {status, closed_at: iso(now), closed_by: by});
  },
  assertRevision(r, expected) { if (expected !== undefined) ensure(expected === r.revision, 'CREDIT_REVISION_STALE', 409, ['expected ' + expected, 'current ' + r.revision]); },

  // ------------------------------------------------------------------ commands
  submitCreditEvidence(tx, actor, p, now) {
    const a = p.activity, ids = new Set();
    for (const d of p.documents) { checkDocument(d, a.activity_id); ensure(!ids.has(d.evidence_id), 'CREDIT_EVIDENCE_DUPLICATE', 400); ids.add(d.evidence_id); ensure(!this.s.creditEvidence.has(d.evidence_id), 'CREDIT_EVIDENCE_ID_IN_USE:' + d.evidence_id, 409); }
    const evidence = p.documents.map(d => ({evidence_id: d.evidence_id, type: d.type, sha256: hashObject(d)})).sort((x, y) => x.evidence_id < y.evidence_id ? -1 : 1);
    const activity = {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring, evidence};
    checkActivity(activity);
    for (const v of Object.values(a.inputs)) ensure(typeof v === 'boolean' || (typeof v === 'string' && DOC_TEXT.test(v)), 'CREDIT_INPUT_VALUE_REFUSED', 400);
    const id = makeId('credit_id', this.next(tx, 'credit'));
    for (const d of p.documents) tx.put(this.s.creditEvidence, d.evidence_id, {evidence_id: d.evidence_id, credit_id: id, versions: [{doc: structuredClone(d), sha256: hashObject(d), at: iso(now), by: actor.user_id}]});
    const base = {schema: RIGHTS_SCHEMA, credit_id: id, activity_id: a.activity_id, methodology: {methodology_id: a.methodology.methodology_id, methodology_version: a.methodology.methodology_version},
      inputs: structuredClone(a.inputs), monitoring: {start: a.monitoring.start, end: a.monitoring.end}, evidence, evidence_root: evidenceRoot(evidence),
      registrant_tenant: actor.tenant_id, submitted_by: actor.user_id, holder_tenant: actor.tenant_id, state: null, revision: 0, quantification: null, verification: null, registry: null,
      pending_registry_request: null, asset_link: null, listed_from: null, disputed_from: null, dispute: null, pending_decision: null, review_flags: [], history: [], history_head: null, boundary: RIGHTS_BOUNDARY};
    const entry = historyEntry(base, {transition: 'SUBMIT', from: null, to: 'EVIDENCE_SUBMITTED', at: iso(now), actor: {user_id: actor.user_id, tenant_id: actor.tenant_id, roles: actor.roles.slice().sort()},
      approvers: [actor.user_id], conditions: [], evidence: {evidence_root: base.evidence_root, documents: evidence.length}, reason: null, journal_seq: this.commandSeq ?? null});
    const rec = {...base, state: 'EVIDENCE_SUBMITTED', revision: 1, history: [entry], history_head: entry.entry_hash};
    tx.put(this.s.credits, id, rec);
    return {subject: id, credit: this.creditView(rec, actor), audit_summary: {credit_id: id, activity_id: a.activity_id, evidence_root: base.evidence_root}};
  },
  updateCreditEvidence(tx, actor, p, now) {
    const r = this.creditOr404(p.credit_id);
    ensure(r.registrant_tenant === actor.tenant_id, 'CREDIT_NOT_FOUND', 404);
    this.requireFence('expected_revision', p.expected_revision);
    this.assertRevision(r, p.expected_revision);
    const d = p.document, slot = this.s.creditEvidence.get(d && d.evidence_id);
    ensure(slot && slot.credit_id === r.credit_id, 'CREDIT_EVIDENCE_NOT_IN_CREDIT', 404);
    checkDocument(d, r.activity_id);
    const sha = hashObject(d);
    ensure(sha !== slot.versions.at(-1).sha256, 'CREDIT_EVIDENCE_UNCHANGED', 409);
    tx.put(this.s.creditEvidence, d.evidence_id, {...slot, versions: slot.versions.concat([{doc: structuredClone(d), sha256: sha, at: iso(now), by: actor.user_id}])});
    const evidence = r.evidence.map(e => e.evidence_id === d.evidence_id ? {evidence_id: e.evidence_id, type: d.type, sha256: sha} : e);
    const patch = {evidence, evidence_root: evidenceRoot(evidence)};
    const pre = TRANSITIONS.CORRECT_EVIDENCE.from.includes(r.state);
    const name = pre ? 'CORRECT_EVIDENCE' : 'AMEND_EVIDENCE';
    if (pre) Object.assign(patch, {quantification: null});
    const res = this.applyTransition(tx, r, name, {actor, ev: {evidence_id: d.evidence_id, sha256: sha, previous_sha256: slot.versions.at(-1).sha256}, reason: p.reason || null, now, patch});
    let dispute = null;
    if (!pre && res.record.state !== 'DISPUTED') dispute = this.disputeCredit(tx, res.record, {actor, code: 'EVIDENCE_CHANGED_AFTER_VERIFICATION', note: 'Evidence ' + d.evidence_id + ' changed after verification.', now, system: true});
    const rec = this.s.credits.get(r.credit_id);
    return {subject: r.credit_id, state: rec.state, disputed: Boolean(dispute), suspended_asset: dispute ? dispute.suspended_asset : null, credit: this.creditView(rec, actor),
      audit_summary: {credit_id: r.credit_id, evidence_id: d.evidence_id, transition: name, disputed: Boolean(dispute)}};
  },
  requestCreditTransition(tx, actor, p, now) {
    const r = this.creditOr404(p.credit_id), t = TRANSITIONS[p.transition];
    ensure(PARTY_TRANSITIONS.includes(p.transition), 'CREDIT_TRANSITION_NOT_A_PARTY_TRANSITION', 400);
    const party = t.by === 'REGISTRANT' ? r.registrant_tenant : r.holder_tenant;
    ensure(party === actor.tenant_id, 'CREDIT_NOT_FOUND', 404);
    ensure(actor.roles.includes(t.by === 'REGISTRANT' ? 'SELLER' : 'TRADER') || actor.roles.includes('SELLER'), 'CREDIT_TRANSITION_ROLE_BLOCKED', 403);
    // The command is classified ISSUE; holder transitions also need the participant permission of what they do.
    if (HOLDER_PERMISSION[p.transition]) this.assertParticipant(actor, HOLDER_PERMISSION[p.transition], now);
    this.requireFence('expected_revision', p.expected_revision);
    this.assertRevision(r, p.expected_revision);
    const ev = structuredClone(p.evidence || {}), patch = {};
    let request = null;
    if (p.transition === 'QUANTIFY') {
      const q = this.currentQuantification(r);
      Object.assign(ev, {result_hash: q.result_hash, status: q.status, pack_hash: q.methodology.pack_hash});
      patch.quantification = q.status === 'COMPUTED' ? {result_hash: q.result_hash, status: q.status, pack_hash: q.methodology.pack_hash, quantity_exact: q.quantity.exact, quantity: q.quantity.value,
        unit: q.quantity.unit, kind: q.quantity.kind, range: q.range, evidence_root: q.evidence_root, by: actor.user_id, at: iso(now)} : null;
    } else if (p.transition === 'REQUEST_ISSUANCE') {
      ensure(typeof ev.registry_id === 'string' && /^(0|[1-9][0-9]{0,30})(\.[0-9]{1,6})?$/.test(ev.requested_quantity || ''), 'CREDIT_ISSUANCE_EVIDENCE_INVALID', 400);
      ensure(decimalCmp(ev.requested_quantity, '0') > 0, 'CREDIT_ISSUANCE_EVIDENCE_INVALID', 400);
      // The registrant declares the quantity; the research estimate is never copied into it. A declaration
      // above the estimate is recorded as a review flag for a person, not refused and not reduced.
      if (r.quantification && decimalCmp(ev.requested_quantity, r.quantification.quantity) > 0) patch.review_flags = r.review_flags.concat(['DECLARED_ABOVE_RESEARCH_ESTIMATE']);
    } else if (p.transition === 'LIST') {
      ensure(isId('asset_id', ev.asset_id), 'CREDIT_LIST_EVIDENCE_INVALID', 400);
      patch.listed_from = r.state;
      patch.asset_link = {asset_id: ev.asset_id, linked_at: iso(now), active: true};
    } else if (p.transition === 'UNLIST') {
      patch.asset_link = {...r.asset_link, active: false, unlinked_at: iso(now)};
      patch.listed_from = null;
    } else if (p.transition === 'REQUEST_TRANSFER') {
      ensure(typeof ev.to_tenant === 'string', 'CREDIT_TRANSFER_EVIDENCE_INVALID', 400);
    } else if (p.transition === 'REQUEST_RETIREMENT') {
      ensure(typeof ev.beneficiary_label === 'string' && ev.beneficiary_label.length >= 3 && ev.beneficiary_label.length <= 120 && !/@|[0-9]{10,}/.test(ev.beneficiary_label), 'CREDIT_RETIREMENT_EVIDENCE_INVALID', 400);
    }
    const res = this.applyTransition(tx, r, p.transition, {actor, ev, reason: p.reason || null, now, patch});
    if (['REQUEST_ISSUANCE', 'REQUEST_TRANSFER', 'REQUEST_RETIREMENT'].includes(p.transition)) {
      const kind = p.transition === 'REQUEST_ISSUANCE' ? 'ISSUANCE' : p.transition === 'REQUEST_TRANSFER' ? 'TRANSFER' : 'RETIREMENT';
      request = this.registryRequest(tx, r, kind, now, {registry_id: kind === 'ISSUANCE' ? ev.registry_id : r.registry.registry_id, requested_quantity: ev.requested_quantity, to_tenant: ev.to_tenant});
      tx.update(this.s.credits, r.credit_id, {pending_registry_request: {request_id: request.request_id, kind, registry_id: request.registry_id, from_state: r.state, to_tenant: request.to_tenant, requested_quantity: request.requested_quantity}});
    }
    const rec = this.s.credits.get(r.credit_id);
    return {subject: r.credit_id, state: rec.state, transition: p.transition, registry_request: request, credit: this.creditView(rec, actor),
      audit_summary: {credit_id: r.credit_id, transition: p.transition, to: rec.state, registry_request: request ? request.request_id : null}};
  },
  decideCreditTransition(tx, actor, p, now) {
    const r = this.creditOr404(p.credit_id), t = TRANSITIONS[p.transition];
    const manualRegistry = REGISTRY_TRANSITIONS.includes(p.transition);
    ensure(OPERATOR_TRANSITIONS.includes(p.transition) || manualRegistry, 'CREDIT_TRANSITION_NOT_A_STAFF_TRANSITION', 400);
    this.requireFence('expected_revision', p.expected_revision);
    this.assertRevision(r, p.expected_revision);
    const roles = manualRegistry ? ['MARKET_ADMIN', 'RISK_OFFICER'] : t.roles;
    ensure(roles.some(x => actor.roles.includes(x)), 'CREDIT_TRANSITION_ROLE_BLOCKED', 403);
    const ev = structuredClone(p.evidence || {});
    if (manualRegistry) {
      // A registry without an API: two staff members record what the registry document says.
      const req = r.pending_registry_request;
      ensure(req && registryConfig(req.registry_id).mode === 'MANUAL_CONFIRMATION', 'CREDIT_REGISTRY_HAS_API_USE_EVENTS', 409);
      ensure(/^[0-9a-f]{64}$/.test(ev.document_sha256 || ''), 'CREDIT_REGISTRY_DOCUMENT_HASH_REQUIRED', 400);
    }
    if (['VERIFY', 'REJECT_VERIFICATION', 'REFRESH_VERIFICATION'].includes(p.transition)) ensure(/^[0-9a-f]{64}$/.test(ev.statement_sha256 || ''), 'CREDIT_VERIFICATION_STATEMENT_HASH_REQUIRED', 400);
    if (p.transition === 'DISPUTE') ensure(DISPUTE_CODES.includes(ev.dispute_code), 'DISPUTE_CODE_UNKNOWN', 400);
    const approvals = manualRegistry ? 2 : t.approvals;
    if (approvals === 2) {
      // Two-person rule: the first call proposes, a different staff member approves the same transition and
      // evidence. A different proposal replaces the pending one; the approval always matches the latest proposal.
      const pd = r.pending_decision, binding = hashObject({transition: p.transition, evidence: ev});
      // Version 5: a proposal is bound to the revision it was made on. If the record changed since, a second staff
      // member cannot approve it (CREDIT_APPROVAL_STALE); the proposer proposes again on the current record.
      const fenced = this.executionVersion >= 5, stale = Boolean(fenced && pd && pd.binding === binding && pd.revision !== r.revision);
      if (stale && pd.proposed_by !== actor.user_id) fail('CREDIT_APPROVAL_STALE', 409, ['proposed on revision ' + (pd.revision ?? 'unknown'), 'current ' + r.revision]);
      if (!pd || pd.binding !== binding || stale) {
        ensure(allowedFrom(p.transition, r), 'CREDIT_TRANSITION_NOT_ALLOWED_FROM:' + r.state, 409);
        tx.update(this.s.credits, r.credit_id, {pending_decision: {transition: p.transition, binding, evidence: ev, reason: p.reason, proposed_by: actor.user_id, proposed_at: iso(now), replaces: pd ? pd.transition : null,
          ...(fenced ? {revision: r.revision + 1, replaced_stale: stale} : {})}, revision: r.revision + 1});
        return {subject: r.credit_id, status: 'PROPOSED', transition: p.transition, replaced: pd ? pd.transition : null, awaiting: 'A second staff member approves the same transition and evidence.',
          credit: this.creditView(this.s.credits.get(r.credit_id), actor), audit_summary: {credit_id: r.credit_id, transition: p.transition, proposed: true}};
      }
      ensure(pd.proposed_by !== actor.user_id, 'CREDIT_SECOND_APPROVER_REQUIRED', 403);
      return this.executeStaffTransition(tx, this.s.credits.get(r.credit_id), p.transition, actor, [pd.proposed_by, actor.user_id], ev, (pd.reason || '') + ' | ' + p.reason, now, manualRegistry);
    }
    return this.executeStaffTransition(tx, r, p.transition, actor, [actor.user_id], ev, p.reason, now, false);
  },
  executeStaffTransition(tx, r, name, actor, approvers, ev, reason, now, manualRegistry) {
    if (name === 'DISPUTE') {
      const d = this.disputeCredit(tx, r, {actor, code: ev.dispute_code, note: reason, now, approvers});
      return {subject: r.credit_id, status: 'APPLIED', state: d.record.state, suspended_asset: d.suspended_asset, credit: this.creditView(this.s.credits.get(r.credit_id), actor), audit_summary: {credit_id: r.credit_id, transition: name}};
    }
    if (manualRegistry) return this.applyRegistryAnswer(tx, r, name, {actor, approvers, ev, reason, now, request_id: r.pending_registry_request.request_id, registry_id: r.pending_registry_request.registry_id, source: 'MANUAL_CONFIRMATION'});
    const patch = {pending_decision: null};
    if (name === 'VERIFY' || name === 'REFRESH_VERIFICATION') {
      const q = this.currentQuantification(r);
      patch.verification = {statement_sha256: ev.statement_sha256, attested_result_hash: ev.attested_result_hash, verified_by: actor.user_id, verifier_tenant: actor.tenant_id, at: iso(now)};
      if (name === 'REFRESH_VERIFICATION' && q.status === 'COMPUTED') patch.quantification = {...(r.quantification || {}), result_hash: q.result_hash, status: q.status, pack_hash: q.methodology.pack_hash, quantity_exact: q.quantity.exact,
        quantity: q.quantity.value, unit: q.quantity.unit, kind: q.quantity.kind, range: q.range, evidence_root: q.evidence_root, by: 'REFRESH:' + actor.user_id, at: iso(now)};
    }
    if (name === 'REJECT_VERIFICATION') Object.assign(patch, {quantification: null, verification: null});
    if (name === 'RESTORE') Object.assign(patch, {disputed_from: null, dispute: {...r.dispute, resolved_at: iso(now), resolved_by: approvers}});
    // An invalidated record asks nothing more of a registry: its open request is closed (the request record stays).
    if (name === 'INVALIDATE' && r.pending_registry_request) { this.closeRegistryRequest(tx, r.pending_registry_request.request_id, 'CLOSED_BY_INVALIDATION', now, approvers.join('+')); patch.pending_registry_request = null; }
    // The asset stays suspended: the existing re-verification request is decided by a person (DECIDE_REVERIFICATION).
    const res = this.applyTransition(tx, r, name, {actor, approvers, ev, reason, now, patch});
    if (name === 'INVALIDATE') this.alert(tx, now, {kind: 'CREDIT_INVALIDATED', severity: 'HIGH', credit_id: r.credit_id, asset_id: r.asset_link ? r.asset_link.asset_id : null,
      message: 'Internal credit record invalidated by two staff members. This is not a cancellation of a right or of a registry entry.'});
    return {subject: r.credit_id, status: 'APPLIED', state: res.record.state, credit: this.creditView(res.record, actor), audit_summary: {credit_id: r.credit_id, transition: name, approvers}};
  },
  /** A registry answer (event or manual record) applied to the pending request. */
  applyRegistryAnswer(tx, r, name, {actor, approvers, ev, reason, now, request_id, registry_id, source}) {
    const req = r.pending_registry_request, kind = EVENT_REQUEST_KIND[Object.keys(EVENT_TRANSITION).find(k => EVENT_TRANSITION[k] === name)];
    const patch = {pending_registry_request: null, pending_decision: null};
    if (name === 'CONFIRM_ISSUANCE') patch.registry = {registry_id, registry_reference: ev.registry_reference, issued_quantity: ev.issued_quantity, requested_quantity: req.requested_quantity, confirmed_by: source,
      document_sha256: ev.document_sha256 || null, confirmed_at: iso(now), reconciled: false};
    if (name === 'CONFIRM_TRANSFER') Object.assign(patch, {holder_tenant: ev.to_tenant, registry: {...r.registry, reconciled: false, last_transfer_at: iso(now)}});
    if (name === 'CONFIRM_RETIREMENT') patch.registry = {...r.registry, retired_at: iso(now), beneficiary_label: null, reconciled: false};
    const res = this.applyTransition(tx, r, name, {actor, approvers, ev: {...ev, source}, reason, now, patch, extra: {kind, request_id, registry_id}});
    this.closeRegistryRequest(tx, request_id, name.startsWith('CONFIRM') ? 'CONFIRMED' : 'REJECTED', now, source);
    return {subject: r.credit_id, status: 'APPLIED', state: res.record.state, transition: name, credit: this.creditView(res.record, actor), audit_summary: {credit_id: r.credit_id, transition: name, source}};
  },
  /**
   * A registry answer from an adapter. Applied when it matches the pending request; otherwise recorded as a
   * finding and, unless the credit is already disputed or final, the credit is disputed. An answer that was not
   * applied can be delivered again (the relay holds answers for disputed credits until a person restores them);
   * a repeated refusal adds no finding.
   */
  ingestCreditRegistryEvent(tx, actor, p, now) {
    const b = p.body;
    const cfg = registryConfig(b.registry_id);
    ensure(cfg.mode === 'MOCK_API', 'CREDIT_REGISTRY_EVENT_FROM_MANUAL_REGISTRY', 409);
    const bodyHash = hashObject(b), known = this.s.creditRegistryEvents.get(b.event_id);
    if (known) {
      ensure(known.body_hash === bodyHash, 'EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT', 409);
      if (known.applied) return {subject: b.event_id, status: 'DUPLICATE_EVENT_IGNORED', audit_summary: {duplicate: true}};
    }
    const r = this.s.credits.get(b.credit_id), name = EVENT_TRANSITION[b.type];
    const ev = {registry_reference: b.registry_reference ?? null, issued_quantity: b.quantity ?? null, to_tenant: b.to_tenant ?? null, registry_reason: b.reason ?? null};
    let outcome;
    try {
      ensure(r, 'CREDIT_NOT_FOUND', 404);
      // Conditions are checked before anything is written, so a refused answer leaves the record unchanged.
      outcome = this.applyRegistryAnswer(tx, r, name, {actor, approvers: [actor.user_id], ev, reason: b.reason || null, now, request_id: b.request_id, registry_id: b.registry_id, source: 'REGISTRY_EVENT:' + b.event_id});
    } catch (error) {
      if (!error || !['CREDIT_CONDITIONS_UNMET', 'CREDIT_TRANSITION_NOT_ALLOWED_FROM', 'CREDIT_NOT_FOUND'].some(c => String(error.code).startsWith(c))) throw error;
      if (known) return {subject: b.event_id, event_id: b.event_id, status: 'NOT_APPLIED_AGAIN', refusal: error.code, audit_summary: {event_id: b.event_id, applied: false, repeated: true}};
      const disputing = Boolean(r && r.state !== 'DISPUTED' && !['RETIRED', 'INVALIDATED'].includes(r.state));
      const finding = this.openFinding(tx, {credit_id: r ? r.credit_id : null, registry_id: b.registry_id, code: 'REGISTRY_EVENT_NOT_APPLICABLE',
        detail: {event_id: b.event_id, type: b.type, refusal: error.code, reasons: error.detail || []}, disputing, now});
      let dispute = null;
      if (disputing) dispute = this.disputeCredit(tx, r, {actor, code: 'REGISTRY_MISMATCH', note: 'Registry event ' + b.event_id + ' does not match the internal record.', now, system: true});
      outcome = {subject: b.event_id, status: 'NOT_APPLIED', refusal: error.code, finding_id: finding.finding_id, disputed: Boolean(dispute), suspended_asset: dispute ? dispute.suspended_asset : null,
        audit_summary: {event_id: b.event_id, applied: false, finding_id: finding.finding_id}};
    }
    const applied = outcome.status === 'APPLIED';
    if (known) tx.update(this.s.creditRegistryEvents, b.event_id, {applied, applied_at: iso(now)});
    else tx.put(this.s.creditRegistryEvents, b.event_id, {event_id: b.event_id, registry_id: b.registry_id, type: b.type, credit_id: b.credit_id, request_id: b.request_id, body_hash: bodyHash, received_at: iso(now), applied});
    return {...outcome, subject: b.event_id, event_id: b.event_id};
  },
  openFinding(tx, {credit_id, registry_id, code, detail, disputing, now, reconciliation_id = null, extra = {}}) {
    const id = makeId('credit_finding_id', this.next(tx, 'credit_finding'));
    const f = {finding_id: id, credit_id, registry_id, code, detail, disputing, status: 'OPEN', reconciliation_id, created_at: iso(now), ...extra};
    tx.put(this.s.creditFindings, id, f);
    return f;
  },
  /**
   * Compares a registry statement with the internal records of that registry. Each difference is a finding;
   * a difference for a credit in a registry state disputes the credit (and suspends its asset). Findings of
   * earlier runs close when this run finds the credit matching again; the credit itself stays disputed until
   * two staff members restore it.
   */
  reconcileCreditRegistry(tx, actor, p, now) {
    const cfg = registryConfig(p.registry_id), st = p.statement;
    ensure(st.registry_id === p.registry_id, 'CREDIT_STATEMENT_REGISTRY_MISMATCH', 400);
    ensure(cfg.mode === 'MOCK_API' ? st.source === 'MOCK_API' : st.source === 'MANUAL_STATEMENT' && /^[0-9a-f]{64}$/.test(st.document_sha256 || ''), 'CREDIT_STATEMENT_SOURCE_INVALID', 400);
    const id = makeId('credit_reconciliation_id', this.next(tx, 'credit_reconciliation'));
    const byRef = new Map(), dupes = new Set();
    for (const e of st.entries) { ensure(REGISTRY_ENTRY_STATUSES.includes(e.status), 'CREDIT_STATEMENT_ENTRY_INVALID', 400); if (byRef.has(e.registry_reference)) dupes.add(e.registry_reference); byRef.set(e.registry_reference, e); }
    const findings = [], matched = [], seenRefs = new Set();
    const mine = [...this.s.credits.values()].filter(c => (c.registry && c.registry.registry_id === p.registry_id) || (c.pending_registry_request && c.pending_registry_request.registry_id === p.registry_id)).sort((a, b) => a.credit_id < b.credit_id ? -1 : 1);
    for (const c of mine) {
      const ref = c.registry ? c.registry.registry_reference : null, e = ref ? byRef.get(ref) : [...byRef.values()].find(x => x.credit_id === c.credit_id);
      if (e) seenRefs.add(e.registry_reference);
      if (c.state === 'INVALIDATED') continue;
      const pend = c.pending_registry_request, diffs = [];
      const diff = (code, detail, disputing = true) => diffs.push({code, detail, disputing});
      if (!c.registry) {
        // Issuance requested, not yet confirmed: the registry may be ahead, but only with what was requested.
        if (e) {
          if (e.status !== 'ISSUED') diff('STATUS_MISMATCH', {internal: c.state, registry: e.status});
          if (e.holder_tenant !== c.holder_tenant) diff('HOLDER_MISMATCH', {internal: c.holder_tenant, registry: e.holder_tenant});
          if (decimalCmp(e.quantity, pend.requested_quantity) !== 0) diff('QUANTITY_MISMATCH', {requested: pend.requested_quantity, registry: e.quantity});
          if (!diffs.length) diff('AWAITING_EVENT', e.registry_reference, false);
        }
      } else if (!e) diff('MISSING_IN_REGISTRY', ref);
      else {
        const base = c.state === 'DISPUTED' ? c.disputed_from : c.state;
        if (dupes.has(e.registry_reference)) diff('DUPLICATE_REFERENCE', e.registry_reference);
        if (e.status !== (base === 'RETIRED' ? 'RETIRED' : 'ISSUED')) {
          if (pend && pend.kind === 'RETIREMENT' && e.status === 'RETIRED') diff('AWAITING_EVENT', {pending: 'RETIREMENT'}, false);
          else diff('STATUS_MISMATCH', {internal: c.state, registry: e.status});
        }
        if (e.holder_tenant !== c.holder_tenant) {
          if (pend && pend.kind === 'TRANSFER' && e.holder_tenant === pend.to_tenant) diff('AWAITING_EVENT', {pending: 'TRANSFER'}, false);
          else diff('HOLDER_MISMATCH', {internal: c.holder_tenant, registry: e.holder_tenant});
        }
        if (decimalCmp(e.quantity, c.registry.issued_quantity) !== 0) diff('QUANTITY_MISMATCH', {internal: c.registry.issued_quantity, registry: e.quantity});
        if (e.credit_id !== c.credit_id) diff('CREDIT_ID_MISMATCH', {internal: c.credit_id, registry: e.credit_id});
      }
      const disputing = diffs.filter(d => d.disputing);
      if (!disputing.length) {
        matched.push(c.credit_id);
        for (const f of [...this.s.creditFindings.values()].filter(x => x.credit_id === c.credit_id && x.status === 'OPEN'))
          tx.update(this.s.creditFindings, f.finding_id, {status: 'RESOLVED_BY_RECONCILIATION', resolved_by: id, resolved_at: iso(now)});
        if (c.registry && !c.registry.reconciled) tx.update(this.s.credits, c.credit_id, {registry: {...c.registry, reconciled: true, reconciled_by: id, reconciled_at: iso(now)}});
      }
      const cur = this.s.credits.get(c.credit_id), open = cur.state !== 'DISPUTED' && !['RETIRED', 'INVALIDATED'].includes(cur.state);
      for (const d of diffs) findings.push(this.openFinding(tx, {credit_id: c.credit_id, registry_id: p.registry_id, code: d.code, detail: d.detail, disputing: d.disputing && (open || cur.state === 'DISPUTED'), now, reconciliation_id: id}));
      if (disputing.length && open) this.disputeCredit(tx, cur, {actor, code: 'REGISTRY_MISMATCH', note: disputing.map(d => d.code).join(','), now, system: true});
      else if (disputing.length && cur.registry && cur.registry.reconciled) tx.update(this.s.credits, cur.credit_id, {registry: {...cur.registry, reconciled: false}});
    }
    // Entries the market does not expect: another entry for a known credit is a suspected double issuance.
    for (const e of byRef.values()) if (!seenRefs.has(e.registry_reference)) {
      const known = this.s.credits.get(e.credit_id), live = known && !['RETIRED', 'INVALIDATED'].includes(known.state);
      findings.push(this.openFinding(tx, {credit_id: known ? known.credit_id : null, registry_id: p.registry_id, code: known ? 'DOUBLE_ISSUANCE_SUSPECTED' : 'UNKNOWN_IN_REGISTRY',
        detail: {registry_reference: e.registry_reference}, disputing: Boolean(live), now, reconciliation_id: id}));
      if (live && known.state !== 'DISPUTED') this.disputeCredit(tx, known, {actor, code: 'DOUBLE_ISSUANCE_SUSPECTED', note: 'Registry lists another entry ' + e.registry_reference + ' for this credit.', now, system: true});
    }
    const disputed = findings.filter(f => f.disputing).map(f => f.credit_id);
    const run = {reconciliation_id: id, registry_id: p.registry_id, source: st.source, document_sha256: st.document_sha256 || null, statement_hash: hashObject(st), as_of: iso(st.as_of_ms), run_at: iso(now), run_by: actor.user_id,
      entries: st.entries.length, credits_checked: mine.length, matched: matched.length, findings: findings.map(f => ({finding_id: f.finding_id, credit_id: f.credit_id, code: f.code, disputing: f.disputing})), disputed: [...new Set(disputed)]};
    tx.put(this.s.creditReconciliations, id, run);
    if (findings.length) this.alert(tx, now, {kind: 'CREDIT_REGISTRY_RECONCILIATION', severity: disputed.length ? 'HIGH' : 'MEDIUM', reconciliation_id: id, findings: findings.length, message: 'Registry statement differs from internal records. Trading on disputed credits stopped; a person decides.'});
    return {subject: id, reconciliation: run, audit_summary: {reconciliation_id: id, findings: findings.length, matched: matched.length}};
  },

  /**
   * Version 2 of the registry comparison (RECONCILE_CREDIT_REGISTRY_V2). The statement carries the registry's sequence
   * number, the fetch time and whether it is complete. A stale or out-of-sequence statement is recorded only; a partial
   * one may raise findings and holds but clears nothing. Findings are fingerprinted: a difference seen again continues
   * its finding, one that is gone from a complete, fresh statement is resolved, one that comes back recurs.
   */
  reconcileCreditRegistryV2(tx, actor, p, now) {
    const cfg = registryConfig(p.registry_id), st = p.statement;
    ensure(st.registry_id === p.registry_id, 'CREDIT_STATEMENT_REGISTRY_MISMATCH', 400);
    ensure(cfg.mode === 'MOCK_API' ? st.source === 'MOCK_API' : st.source === 'MANUAL_STATEMENT' && /^[0-9a-f]{64}$/.test(st.document_sha256 || ''), 'CREDIT_STATEMENT_SOURCE_INVALID', 400);
    for (const e of st.entries) ensure(REGISTRY_ENTRY_STATUSES.includes(e.status), 'CREDIT_STATEMENT_ENTRY_INVALID', 400);
    const cursor = this.s.creditStatementCursors.get(p.registry_id) || null;
    const quality = assessStatement(st, cursor, {nowMs: now, maxAgeMs: this.config.registry_statement_max_age_ms ?? DEFAULT_MAX_STATEMENT_AGE_MS});
    ensure(!quality.duplicate, 'CREDIT_STATEMENT_ALREADY_RECONCILED', 409);
    const id = makeId('credit_reconciliation_id', this.next(tx, 'credit_reconciliation'));
    const cmpd = compareStatement([...this.s.credits.values()], st, {registry_id: p.registry_id, complete: quality.complete});
    const observed = cmpd.results.flatMap(x => x.diffs.map(d => ({...d, credit_id: x.credit_id})))
      .concat(cmpd.unexpected).map(d => ({...d, registry_id: p.registry_id, fingerprint: fingerprintOf({registry_id: p.registry_id, credit_id: d.credit_id, code: d.code, subject: d.subject})}));
    const existing = [...this.s.creditFindingFingerprints.values()].filter(f => f.registry_id === p.registry_id);
    const {records, transitions} = advanceFingerprints(existing, observed, {effect: quality.effect, run_id: id, at: iso(now)});
    const findings = [], disputed = new Set(), matched = [];
    if (quality.effect !== EFFECTS.RECORDED_ONLY) {
      const byFp = new Map(records.map(r => [r.fingerprint, r]));
      for (const t of transitions) {
        const rec = byFp.get(t.fingerprint);
        if (t.transition === 'FIRST_DETECTED' || t.transition === 'RECURRED') {
          const o = observed.find(x => x.fingerprint === t.fingerprint);
          const cur = o.credit_id ? this.s.credits.get(o.credit_id) : null;
          const open = Boolean(cur && cur.state !== 'DISPUTED' && !['RETIRED', 'INVALIDATED'].includes(cur.state));
          const f = this.openFinding(tx, {credit_id: o.credit_id, registry_id: p.registry_id, code: o.code, detail: o.detail, disputing: o.disputing && Boolean(cur) && (open || cur.state === 'DISPUTED'), now, reconciliation_id: id,
            extra: {fingerprint: t.fingerprint, episode: rec.episodes.length}});
          rec.finding_ids = rec.finding_ids.concat([f.finding_id]);
          findings.push(f);
        } else if (t.transition === 'RESOLVED') {
          for (const fid of rec.finding_ids) if ((this.s.creditFindings.get(fid) || {}).status === 'OPEN')
            tx.update(this.s.creditFindings, fid, {status: 'RESOLVED_BY_RECONCILIATION', resolved_by: id, resolved_at: iso(now)});
        }
      }
      for (const rec of records) tx.put(this.s.creditFindingFingerprints, rec.fingerprint, rec);
      // Holds: a disputing difference in a covered entry disputes the credit (also from a partial statement).
      for (const x of cmpd.results) {
        const d = x.diffs.filter(y => y.disputing), cur = this.s.credits.get(x.credit_id);
        if (d.length && cur.state !== 'DISPUTED' && !['RETIRED', 'INVALIDATED'].includes(cur.state)) {
          this.disputeCredit(tx, cur, {actor, code: 'REGISTRY_MISMATCH', note: d.map(y => y.code).join(','), now, system: true});
          disputed.add(x.credit_id);
        } else if (d.length && cur.registry && cur.registry.reconciled) tx.update(this.s.credits, cur.credit_id, {registry: {...cur.registry, reconciled: false}});
        // Only a complete, fresh, in-sequence statement marks a credit reconciled or clears event findings.
        if (!d.length && quality.effect === EFFECTS.FULL) {
          matched.push(x.credit_id);
          for (const f of [...this.s.creditFindings.values()].filter(y => y.credit_id === x.credit_id && y.status === 'OPEN' && !y.fingerprint))
            tx.update(this.s.creditFindings, f.finding_id, {status: 'RESOLVED_BY_RECONCILIATION', resolved_by: id, resolved_at: iso(now)});
          const c2 = this.s.credits.get(x.credit_id);
          if (c2.registry && !c2.registry.reconciled) tx.update(this.s.credits, c2.credit_id, {registry: {...c2.registry, reconciled: true, reconciled_by: id, reconciled_at: iso(now)}});
        }
      }
      for (const u of cmpd.unexpected) {
        const known = u.credit_id ? this.s.credits.get(u.credit_id) : null;
        if (u.disputing && known && known.state !== 'DISPUTED') { this.disputeCredit(tx, known, {actor, code: 'DOUBLE_ISSUANCE_SUSPECTED', note: 'Registry lists another entry ' + u.subject + ' for this credit.', now, system: true}); disputed.add(known.credit_id); }
      }
      tx.put(this.s.creditStatementCursors, p.registry_id, {registry_id: p.registry_id, statement_seq: st.statement_seq, as_of_ms: st.as_of_ms, statement_hash: quality.statement_hash, run_id: id});
    }
    const run = {reconciliation_id: id, schema: RECONCILIATION_V2_SCHEMA, registry_id: p.registry_id, source: st.source, document_sha256: st.document_sha256 || null, statement_hash: quality.statement_hash,
      statement_seq: st.statement_seq, as_of: iso(st.as_of_ms), fetched_at: iso(st.fetched_at_ms), run_at: iso(now), run_by: actor.user_id, quality, effect: quality.effect,
      entries: st.entries.length, total_entries: st.total_entries, credits_checked: cmpd.credits_checked, covered: cmpd.covered.length, matched: matched.length,
      observed: observed.map(o => ({fingerprint: o.fingerprint, credit_id: o.credit_id, code: o.code, disputing: o.disputing})), transitions,
      findings: findings.map(f => ({finding_id: f.finding_id, credit_id: f.credit_id, code: f.code, disputing: f.disputing})), disputed: [...disputed]};
    tx.put(this.s.creditReconciliations, id, run);
    if (quality.effect === EFFECTS.RECORDED_ONLY) this.alert(tx, now, {kind: 'CREDIT_REGISTRY_STATEMENT_NOT_APPLIED', severity: quality.conflict ? 'HIGH' : 'MEDIUM', reconciliation_id: id, reasons: quality.reasons,
      message: 'Registry statement recorded only (' + quality.reasons.join(',') + '). Findings and holds are unchanged.'});
    else if (findings.length || disputed.size) this.alert(tx, now, {kind: 'CREDIT_REGISTRY_RECONCILIATION', severity: disputed.size ? 'HIGH' : 'MEDIUM', reconciliation_id: id, findings: findings.length,
      message: 'Registry statement differs from internal records. Trading on disputed credits stopped; a person decides.'});
    return {subject: id, reconciliation: run, audit_summary: {reconciliation_id: id, effect: quality.effect, transitions: transitions.length, disputed: disputed.size}};
  },
  findingFingerprints({registry_id} = {}) {
    return [...this.s.creditFindingFingerprints.values()].filter(f => !registry_id || f.registry_id === registry_id);
  },

  /** Facts per assurance layer for one record. Each layer gets only its own facts (packages/rights-engine/assurance-layers.mjs). */
  creditAssuranceFacts(r) {
    const q = this.currentQuantification(r), asset = r.asset_link ? this.s.assets.get(r.asset_link.asset_id) : null;
    const versions = r.evidence.map(e => this.s.creditEvidence.get(e.evidence_id).versions.at(-1));
    const intact = r.evidence.every((e, i) => hashObject(versions[i].doc) === e.sha256 && versions[i].sha256 === e.sha256);
    const active = Boolean(r.asset_link && r.asset_link.active), pend = r.pending_registry_request;
    return {
      RESEARCH_CLAIM: {activity_id: r.activity_id, methodology: r.methodology, monitoring: r.monitoring},
      EVIDENCE_PACKAGE: {hashes_match: intact, changed_after_verification: Boolean(r.verification && versions.some(v => v.at > r.verification.at)), evidence_root: r.evidence_root, documents: r.evidence.length},
      QUANTIFICATION_RESULT: {recorded_hash: r.quantification ? r.quantification.result_hash : null, current_hash: q.result_hash, current_status: q.status},
      VERIFICATION_ATTESTATION: {attested_hash: r.verification ? r.verification.attested_result_hash : null, current_hash: q.status === 'COMPUTED' ? q.result_hash : null},
      REGISTRY_RECORD: {confirmed: Boolean(r.registry), reconciled: Boolean(r.registry && r.registry.reconciled), requested: Boolean(pend && pend.kind === 'ISSUANCE'), retired: Boolean(r.registry && r.registry.retired_at),
        open_findings: this.openFindings(r.credit_id).length, registry_id: r.registry ? r.registry.registry_id : pend ? pend.registry_id : null,
        registry_reference: r.registry ? r.registry.registry_reference : null, registry_holder: r.registry ? r.holder_tenant : null},
      LEGAL_RIGHTS_BASIS: {},
      MARKET_ASSET: {asset_id: r.asset_link ? r.asset_link.asset_id : null, active, market_status: asset ? asset.market_status : null},
      // Only the number of accounts: the names of other tenants' accounts are not shown to the registrant or the holder.
      TOKEN_REPRESENTATION: {asset_active: active && Boolean(asset), accounts_outside_holder: active && asset ? this.unitsOutsideHolder(asset, r.holder_tenant).length : 0},
      RETIREMENT_RECORD: {retired: Boolean(r.registry && r.registry.retired_at), retirement_requested: Boolean(pend && pend.kind === 'RETIREMENT'), retired_at: r.registry ? r.registry.retired_at ?? null : null},
      DISPUTE_RECORD: {open: r.state === 'DISPUTED', invalidated: r.state === 'INVALIDATED', resolved: Boolean(r.dispute && r.dispute.resolved_at), code: r.dispute ? r.dispute.code : null, system: r.dispute ? r.dispute.system : null}
    };
  },
  /**
   * Registry data of this market as claim-ledger input: one block per confirmed credit, and the confirmed transfers and
   * retirements from the hash-chained history, numbered per registry. The market holds no registry serial numbers, so each
   * block gets a run of positions of its own (the issued quantity in millionths), one run after another within a
   * registry. Two credits therefore never share a position: SERIALS_ISSUED_TWICE cannot come from market data, and a
   * second issuance of the same claim shows as SAME_CLAIM_ISSUED_TWICE. (Gate F fix: every block used to start at 1, so
   * any two credits of one registry were reported as serials issued twice.)
   */
  claimLedgerInput() {
    const blocks = [], events = [], seq = new Map(), nextPosition = new Map();
    const credits = [...this.s.credits.values()].filter(c => c.registry && c.state !== 'INVALIDATED').sort((a, b) => a.credit_id < b.credit_id ? -1 : 1);
    for (const c of credits) {
      const units = parseScaled(c.registry.issued_quantity, 6, 'CREDIT_QUANTITY_INVALID'), reg = c.registry.registry_id;
      const start = nextPosition.get(reg) ?? 1, end = BigInt(start) + units - 1n;
      if (units <= 0n || end > BigInt(Number.MAX_SAFE_INTEGER)) continue;
      nextPosition.set(reg, Number(end) + 1);
      const span = {serial_start: start, serial_end: Number(end)};
      blocks.push({registry_id: reg, block_id: c.registry.registry_reference, ...span, holder: c.registrant_tenant, activity_id: c.activity_id, field_id: null,
        methodology_id: c.methodology.methodology_id, methodology_version: c.methodology.methodology_version, monitoring: c.monitoring, evidence_root: c.evidence_root, credit_id: c.credit_id});
      let holder = c.registrant_tenant;
      for (const h of c.history) {
        if (h.transition !== 'CONFIRM_TRANSFER' && h.transition !== 'CONFIRM_RETIREMENT') continue;
        events.push({registry_id: reg, event_id: c.credit_id + ':' + h.seq, at: h.at, journal_seq: h.journal_seq ?? 0, type: h.transition === 'CONFIRM_TRANSFER' ? 'TRANSFER' : 'RETIREMENT',
          ...span, from: holder, ...(h.transition === 'CONFIRM_TRANSFER' ? {to: h.evidence.to_tenant} : {})});
        if (h.transition === 'CONFIRM_TRANSFER') holder = h.evidence.to_tenant;
      }
    }
    events.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.journal_seq - b.journal_seq);
    for (const e of events) { const n = (seq.get(e.registry_id) || 0) + 1; seq.set(e.registry_id, n); e.seq = n; delete e.journal_seq; }
    return {blocks, events};
  },
  /** The ten assurance layers and the three claim checks of one record, read-only. No layer or check decides a purchase. */
  creditAssurance(id, actor) {
    const r = this.creditOr404(id);
    if (!actor || !this.canSeeCredit(r, actor)) fail('CREDIT_NOT_FOUND', 404);
    const layers = assuranceLayers(r.credit_id, this.creditAssuranceFacts(r));
    const ledger = checkClaimLedger(this.claimLedgerInput()), block = r.registry ? r.registry.registry_reference : null;
    const mine = f => block !== null && (f.block_id === block || f.other_block_id === block);
    return {...layers, revision: r.revision, state: r.state,
      claim_checks: ledger.checks.map(c => ({check: c.check, status: block === null ? 'NOT_APPLICABLE' : c.findings.some(f => mine(f) && f.verdict === 'FAIL') ? 'FAIL' : c.findings.some(f => mine(f)) ? 'UNKNOWN' : 'PASS',
        findings: c.findings.filter(mine)})),
      claim_check_boundary: ledger.boundary};
  },

  // ------------------------------------------------------------------ views
  canSeeCredit(r, actor) { return !actor || actor.roles.some(x => ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'].includes(x)) || actor.tenant_id === r.registrant_tenant || actor.tenant_id === r.holder_tenant; },
  /** Party, staff and auditor view. Public summaries (no inputs, no documents) come from creditPublicView. */
  creditView(r, actor) {
    const asset = r.asset_link ? this.s.assets.get(r.asset_link.asset_id) : null;
    return {credit_id: r.credit_id, state: r.state, revision: r.revision, activity_id: r.activity_id, methodology: r.methodology, monitoring: r.monitoring, inputs: r.inputs, evidence: r.evidence, evidence_root: r.evidence_root,
      registrant_tenant: r.registrant_tenant, holder_tenant: r.holder_tenant, quantification: r.quantification, verification: r.verification, registry: r.registry, pending_registry_request: r.pending_registry_request,
      asset_link: r.asset_link, market_units_outside_holder: asset && r.asset_link.active ? this.unitsOutsideHolder(asset, r.holder_tenant) : [], listed_from: r.listed_from, disputed_from: r.disputed_from,
      dispute: r.dispute, pending_decision: r.pending_decision ? {transition: r.pending_decision.transition, proposed_by: r.pending_decision.proposed_by, proposed_at: r.pending_decision.proposed_at} : null,
      review_flags: r.review_flags, history: r.history, history_head: r.history_head, history_check: verifyHistory(r) || 'INTACT', boundary: r.boundary,
      legal_rights_basis: 'NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS'};
  },
  creditPublicView(r) {
    return {credit_id: r.credit_id, state: r.state, methodology: r.methodology, monitoring: r.monitoring, evidence_root: r.evidence_root, evidence_count: r.evidence.length,
      quantification: r.quantification && {status: r.quantification.status, quantity: r.quantification.quantity, unit: r.quantification.unit, kind: r.quantification.kind, range: r.quantification.range, result_hash: r.quantification.result_hash},
      verification: r.verification && {attested_result_hash: r.verification.attested_result_hash, statement_sha256: r.verification.statement_sha256, at: r.verification.at},
      registry: r.registry && {registry_id: r.registry.registry_id, registry_reference: r.registry.registry_reference, issued_quantity: r.registry.issued_quantity, reconciled: r.registry.reconciled},
      asset_id: r.asset_link && r.asset_link.active ? r.asset_link.asset_id : null, history_head: r.history_head, boundary: r.boundary};
  },
  credits(actor) { return [...this.s.credits.values()].filter(r => this.canSeeCredit(r, actor)).map(r => actor ? this.creditView(r, actor) : this.creditPublicView(r)); },
  credit(id, actor) {
    const r = this.creditOr404(id);
    if (actor && !this.canSeeCredit(r, actor)) fail('CREDIT_NOT_FOUND', 404);
    const view = actor ? this.creditView(r, actor) : this.creditPublicView(r);
    const q = this.currentQuantification(r);
    view.current = {result_hash: q.result_hash, status: q.status, quantification_current: Boolean(r.quantification && r.quantification.result_hash === q.result_hash),
      verification_current: Boolean(r.verification && r.verification.attested_result_hash === q.result_hash)};
    view.lineage = this.creditLineage(r);
    view.findings = [...this.s.creditFindings.values()].filter(f => f.credit_id === r.credit_id);
    view.conflicts = detectRightsConflicts([...this.s.credits.values()], this.rightsCtx()).filter(c => c.credit_id === r.credit_id || String(c.detail).startsWith(r.credit_id));
    return view;
  },
  /** Parties, staff and auditors, and tenants that bought or sold units of the linked asset, may verify a record. */
  canVerifyCredit(r, actor) {
    if (this.canSeeCredit(r, actor)) return true;
    const assetId = r.asset_link ? r.asset_link.asset_id : null;
    return Boolean(assetId) && [...this.s.trades.values()].some(t => t.asset_id === assetId && (t.buyer_tenant === actor.tenant_id || t.seller_tenant === actor.tenant_id));
  },
  /**
   * The unsigned verification package (version 2) of one record, from the current state. Read-only. The documents are
   * the synthetic documents as submitted (personal-data keys were refused on submission); counterparties of trades
   * are not named.
   */
  creditVerificationPackage(id, actor, {createdAtMs = this.clock()} = {}) {
    const r = this.creditOr404(id);
    if (!actor || !this.canVerifyCredit(r, actor)) fail('CREDIT_NOT_FOUND', 404);
    const registry = this.methodologyRegistry(), entry = registry.get(r.methodology.methodology_id, r.methodology.methodology_version);
    const activity = this.creditActivity(r), result = quantify(registry, r.methodology, activity);
    const leaves = activity.evidence.slice().sort((x, y) => x.evidence_id < y.evidence_id ? -1 : x.evidence_id > y.evidence_id ? 1 : 0);
    const documents = leaves.map(e => this.s.creditEvidence.get(e.evidence_id).versions.at(-1).doc);
    const asset = r.asset_link ? this.s.assets.get(r.asset_link.asset_id) : null;
    const credit = {credit_id: r.credit_id, state: r.state, revision: r.revision, activity_id: r.activity_id, methodology: r.methodology, evidence_root: r.evidence_root,
      registrant_tenant: r.registrant_tenant, holder_tenant: r.holder_tenant, registry: r.registry, pending_registry_request: r.pending_registry_request, verification: r.verification,
      quantification: r.quantification, asset_link: r.asset_link, dispute: r.dispute, review_flags: r.review_flags, legal_rights_basis: 'NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS', boundary: r.boundary};
    const sections = {
      credit,
      methodology: {pack: entry ? entry.pack : null, pack_hash: entry ? entry.pack_hash : null,
        known_versions: registry.list().filter(x => x.methodology_id === r.methodology.methodology_id).map(x => ({methodology_version: x.methodology_version, pack_hash: x.pack_hash, status: x.status, supersedes: x.supersedes}))},
      activity: {activity_id: r.activity_id, methodology: r.methodology, inputs: r.inputs, monitoring: r.monitoring},
      evidence: {documents, leaves, evidence_root: evidenceRoot(leaves), tree: 'RFC6962_SHA256_LEAVES_SORTED_BY_EVIDENCE_ID',
        proofs: leaves.map((e, i) => ({evidence_id: e.evidence_id, index: i, size: leaves.length, path: merkleProof(leaves.map(x => x.sha256), i)})),
        versions: leaves.map(e => ({evidence_id: e.evidence_id, versions: this.s.creditEvidence.get(e.evidence_id).versions.map(v => ({sha256: v.sha256, at: v.at}))}))},
      quantification: {result, recorded: r.quantification, recorded_matches_current: Boolean(r.quantification && r.quantification.result_hash === result.result_hash)},
      uncertainty: result.status === 'COMPUTED' ? {range: result.range, relative_half_width: result.components.uncertainty_deduction.relative_half_width, deduction: result.components.uncertainty_deduction,
        treatment: entry.pack.uncertainty.treatment, quantity_is_lower_bound: true} : null,
      lineage: (({schema, root, nodes, edges, note}) => ({schema, root, nodes, edges, note}))(this.creditLineage(r)),
      history: {entries: r.history, head: r.history_head ?? null},
      reconciliation: {registry_id: r.registry ? r.registry.registry_id : r.pending_registry_request ? r.pending_registry_request.registry_id : null, reconciled: Boolean(r.registry && r.registry.reconciled),
        reconciled_by: r.registry ? r.registry.reconciled_by ?? null : null, reconciled_at: r.registry ? r.registry.reconciled_at ?? null : null,
        runs: [...this.s.creditReconciliations.values()].filter(x => r.registry && x.registry_id === r.registry.registry_id)
          .map(x => ({reconciliation_id: x.reconciliation_id, source: x.source, statement_hash: x.statement_hash, as_of: x.as_of, run_at: x.run_at, matched: x.matched, findings_for_credit: x.findings.filter(f => f.credit_id === r.credit_id).map(f => f.code)})),
        findings: [...this.s.creditFindings.values()].filter(f => f.credit_id === r.credit_id).map(f => ({finding_id: f.finding_id, code: f.code, status: f.status, disputing: f.disputing, detail: f.detail}))},
      trades: {asset_id: asset ? asset.asset_id : null, quantity_decimals: asset ? asset.quantity_decimals : null, price_kind: 'MARKET_TRADE_SANDBOX', settlement: 'MOCK_SETTLEMENT_UNITS',
        items: asset ? [...this.s.trades.values()].filter(t => t.asset_id === asset.asset_id).map(t => ({trade_id: t.trade_id, quantity: formatScaled(BigInt(t.quantity), asset.quantity_decimals),
          price: formatScaled(BigInt(t.price), currencyOf(t.currency).decimals), currency: t.currency, executed_at: iso(t.executed_at_ms), own: t.buyer_tenant === actor.tenant_id || t.seller_tenant === actor.tenant_id})) : []},
    };
    return assembleCreditPackage(sections, {creditId: r.credit_id, createdAtMs, asOfJournalSeq: this.journal ? this.journal.count : null});
  },
  /** Methodology registry for the public view: every version with its frozen pack and the changes between consecutive versions. */
  methodologyVersions(id) {
    const registry = this.methodologyRegistry(), versions = registry.versions(id);
    if (!versions.length) fail('METHODOLOGY_UNKNOWN', 404);
    const listed = registry.list().filter(x => x.methodology_id === id);
    const chain = listed.filter(x => x.supersedes).map(x => ({...registry.diff(id, x.supersedes, x.methodology_version)}));
    return {methodology_id: id, versions: listed.map(x => ({...x, pack: registry.get(id, x.methodology_version).pack})), changes: chain,
      note: 'Frozen research methodology packs. PUBLIC_METHODOLOGY packs restate a public document only as far as their parameters are SOURCE_VERIFIED; RESEARCH_ASSUMPTION and SYNTHETIC_TEST values are not official.'};
  },
  /**
   * The record's activity and documents quantified under every version of its methodology the registry knows (research
   * what-if, read-only). The record keeps the version it was quantified and verified with; nothing here changes it.
   */
  creditMethodologyImpact(id, actor) {
    const r = this.creditOr404(id);
    if (!actor || !this.canSeeCredit(r, actor)) fail('CREDIT_NOT_FOUND', 404);
    const registry = this.methodologyRegistry(), activity = this.creditActivity(r), used = r.methodology.methodology_version;
    const results = registry.list().filter(x => x.methodology_id === r.methodology.methodology_id).map(x => {
      const q = quantify(registry, {methodology_id: x.methodology_id, methodology_version: x.methodology_version}, activity);
      return {methodology_version: x.methodology_version, used: x.methodology_version === used, status: q.status, supersedes: x.supersedes, pack_hash: x.pack_hash, provenance: x.provenance,
        quantity: q.quantity ? q.quantity.value : null, unit: q.quantity ? q.quantity.unit : null, range: q.range || null, result_hash: q.result_hash, reasons: q.reasons || [],
        changed_categories: x.methodology_version === used ? [] : registry.diff(x.methodology_id, used, x.methodology_version).changed_categories};
    });
    return {credit_id: r.credit_id, methodology_id: r.methodology.methodology_id, used_version: used, recorded_result_hash: r.quantification ? r.quantification.result_hash : null, results,
      note: 'Research comparison. The record stays on the version it was quantified and verified with; a different version is not applied to it, to any quantity or to any price.'};
  },
  /**
   * Research valuation of a record's research estimate (packages/valuation-engine). The sandbox has no observed market
   * price, so the headline stays missing. Sandbox trades of the linked asset are shown apart and never used as prices.
   */
  creditValuation(id, actor, {currency = 'JPY'} = {}) {
    const r = this.creditOr404(id);
    if (!actor || !this.canSeeCredit(r, actor)) fail('CREDIT_NOT_FOUND', 404);
    const q = r.quantification;
    if (!q || q.status !== 'COMPUTED') return {credit_id: r.credit_id, status: 'NO_COMPUTED_ESTIMATE', valuation: null, sandbox_trades: [], boundary: VALUATION_BOUNDARY};
    const valuation = valuate({quantity: {point: q.quantity, low: q.range.low, high: q.range.high, unit: q.unit, kind: q.kind}, currency, observations: []});
    const asset = r.asset_link ? this.s.assets.get(r.asset_link.asset_id) : null;
    const sandboxTrades = asset ? [...this.s.trades.values()].filter(t => t.asset_id === asset.asset_id).map(t => ({trade_id: t.trade_id, quantity: formatScaled(BigInt(t.quantity), asset.quantity_decimals),
      price: formatScaled(BigInt(t.price), currencyOf(t.currency).decimals), currency: t.currency, price_kind: 'MARKET_TRADE_SANDBOX', used_as_price: false})) : [];
    return {credit_id: r.credit_id, status: 'VALUED', valuation, sandbox_trades: sandboxTrades,
      note: 'No MARKET_OBSERVED price exists in this sandbox. Sandbox trades are in mock settlement units of a synthetic asset; they are not market prices of a credit and are not used.', boundary: VALUATION_BOUNDARY};
  },
  /** Evidence -> activity -> methodology and parameters -> calculation -> result -> verification -> credit, from the evidence DAG. */
  creditLineage(r) {
    const n = r.credit_id.slice(4), activity = this.creditActivity(r);
    const docs = r.evidence.map(e => this.s.creditEvidence.get(e.evidence_id).versions.at(-1).doc);
    const verifications = r.verification ? [{verification_id: 'VER-' + n, activity_id: r.activity_id, verifier: r.verification.verified_by, attested_result_hash: r.verification.attested_result_hash, attested_on: r.verification.at.slice(0, 10)}] : [];
    const credits = r.verification && r.quantification ? [{credit_id: 'CRD-' + n, activity_id: r.activity_id, verification_id: 'VER-' + n, declared_quantity: r.registry ? r.registry.issued_quantity : r.quantification.quantity,
      unit: r.quantification.unit, issued_against_result_hash: r.verification.attested_result_hash}] : [];
    // Market trades of the linked asset are downstream of the credit: they inherit its flags, they do not move it.
    const assetId = r.asset_link ? r.asset_link.asset_id : null;
    const asset = assetId ? this.s.assets.get(assetId) : null;
    const trades = credits.length && asset ? [...this.s.trades.values()].filter(t => t.asset_id === assetId)
      .map(t => ({trade_id: t.trade_id, credit_id: 'CRD-' + n, quantity: formatScaled(BigInt(t.quantity), asset.quantity_decimals)})) : [];
    const dag = buildCarbonDag({registry: this.methodologyRegistry(), activities: [{...activity, evidence: r.evidence}], evidence: docs, verifications, credits, trades});
    const root = credits.length ? 'crd:CRD-' + n : 'res:' + r.activity_id;
    const lin = dag.lineage(root);
    return {schema: lin.schema, root, nodes: lin.nodes, edges: lin.edges, integrity: dag.value('int:' + r.activity_id), result: dag.result(r.activity_id),
      verification: verifications.length ? dag.value('ver:VER-' + n) : null, credit_check: credits.length ? dag.value('crd:CRD-' + n) : null,
      trades: trades.map(t => ({trade_id: t.trade_id, ...dag.value('trd:' + t.trade_id)})),
      note: 'Lineage of this record in the evidence DAG (node ids are local to this view: VER-/CRD- stand for this record\'s verification and credit).'};
  },
  rightsCtx() {
    return {assetStatus: id => (this.s.assets.get(id) || {}).market_status, docHash: eid => { const s = this.s.creditEvidence.get(eid); return s ? hashObject(s.versions.at(-1).doc) : null; }};
  },
  /** Registry requests with the credit's state now; the relay holds answers for DISPUTED credits until a person restores them. */
  creditRegistryRequests({status} = {}) {
    return [...this.s.creditRegistryRequests.values()].filter(q => !status || q.status === status).map(q => ({...q, credit_state: (this.s.credits.get(q.credit_id) || {}).state || null}));
  },
  creditRegistryOverview() {
    return {registries: REGISTRY_IDS.map(id => registryConfig(id)), requests: this.creditRegistryRequests(), reconciliations: [...this.s.creditReconciliations.values()].reverse(),
      findings: [...this.s.creditFindings.values()].reverse(), events: [...this.s.creditRegistryEvents.values()].reverse()};
  },
  rightsModel() {
    return {states: RIGHTS_STATES, transitions: TRANSITIONS, conditions: CONDITIONS, dispute_codes: DISPUTE_CODES, boundary: RIGHTS_BOUNDARY};
  },
  rightsInvariants(problems) {
    for (const c of detectRightsConflicts([...this.s.credits.values()], this.rightsCtx())) problems.push('CREDIT_' + c.code + ':' + c.credit_id + (c.detail ? ':' + c.detail : ''));
    for (const c of this.s.credits.values()) {
      const p = c.pending_registry_request;
      if (p && (this.s.creditRegistryRequests.get(p.request_id) || {}).status !== 'OPEN') problems.push('CREDIT_PENDING_REQUEST_NOT_OPEN:' + c.credit_id);
    }
    const open = [...this.s.creditRegistryRequests.values()].filter(q => q.status === 'OPEN');
    for (const q of open) { const c = this.s.credits.get(q.credit_id); if (!c || !c.pending_registry_request || c.pending_registry_request.request_id !== q.request_id) problems.push('CREDIT_REGISTRY_REQUEST_ORPHAN:' + q.request_id); }
    return {credits: this.s.credits.size, registry_requests_open: open.length, findings_open: [...this.s.creditFindings.values()].filter(f => f.status === 'OPEN').length};
  }
};

// ------------------------------------------------------------------ command table
const methodologyRef = {type: 'object', required: ['methodology_id', 'methodology_version'], additionalProperties: false, properties: {
  methodology_id: {type: 'string', pattern: '^[A-Z][A-Z0-9-]{1,40}$'}, methodology_version: {type: 'string', pattern: '^[0-9A-Za-z][0-9A-Za-z.-]{0,30}$'}}};
const docSchema = {type: 'object', required: ['schema', 'evidence_id', 'type', 'activity_id', 'synthetic', 'content'], additionalProperties: true, properties: {
  schema: {type: 'string', enum: ['nftm-synthetic-evidence/1']}, evidence_id: {type: 'string', pattern: '^EVD-[A-Z0-9-]{1,60}$'}, type: {type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$'},
  activity_id: {type: 'string', pattern: '^ACT-[A-Z0-9-]{1,60}$'}, synthetic: {type: 'boolean'}, content: {type: 'object', additionalProperties: true}}};
const evidenceSchema = {type: 'object', additionalProperties: false, properties: {
  registry_id: {type: 'string', enum: REGISTRY_IDS}, requested_quantity: S.decimal(6), asset_id: S.id('AST'), to_tenant: {type: 'string', pattern: '^T-[A-Z0-9-]{1,40}$'},
  beneficiary_label: {type: 'string', minLength: 3, maxLength: 120}, statement_sha256: S.hex64, attested_result_hash: S.hex64, dispute_code: {type: 'string', enum: DISPUTE_CODES},
  registry_reference: {type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{2,80}$'}, issued_quantity: S.decimal(6), document_sha256: S.hex64, registry_reason: {type: 'string', minLength: 3, maxLength: 300}}};
const reason = {type: 'string', minLength: 10, maxLength: 1000};
const revision = {type: 'integer', minimum: 0, maximum: 1e9};

export const RIGHTS_EXPOSURE = Object.freeze({SUBMIT_CREDIT_EVIDENCE: 'ISSUE', UPDATE_CREDIT_EVIDENCE: 'ISSUE', REQUEST_CREDIT_TRANSITION: 'ISSUE'});
export const RIGHTS_PRIVILEGED = Object.freeze(['DECIDE_CREDIT_TRANSITION', 'RECONCILE_CREDIT_REGISTRY', 'RECONCILE_CREDIT_REGISTRY_V2']);
/** Commands that exist only under execution version 5 (docs/adr/0005-fenced-execution-version.md). */
export const RIGHTS_V5_COMMANDS = Object.freeze(['RECONCILE_CREDIT_REGISTRY_V2']);
export const RIGHTS_INFRASTRUCTURE = Object.freeze(['INGEST_CREDIT_REGISTRY_EVENT']);
export const RIGHTS_COMMANDS = {
  SUBMIT_CREDIT_EVIDENCE: {roles: ['SELLER'], schema: {type: 'object', required: ['activity', 'documents'], additionalProperties: false, properties: {
    activity: {type: 'object', required: ['activity_id', 'methodology', 'inputs', 'monitoring'], additionalProperties: false, properties: {
      activity_id: {type: 'string', pattern: '^ACT-[A-Z0-9-]{1,60}$'}, methodology: methodologyRef, inputs: {type: 'object', additionalProperties: true},
      monitoring: {type: 'object', required: ['start', 'end'], additionalProperties: false, properties: {start: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'}, end: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'}}}}},
    documents: {type: 'array', minItems: 1, maxItems: 32, items: docSchema}}},
    run(tx, actor, p, now) { return this.submitCreditEvidence(tx, actor, p, now); }},
  UPDATE_CREDIT_EVIDENCE: {roles: ['SELLER'], schema: {type: 'object', required: ['credit_id', 'document', 'reason'], additionalProperties: false, properties: {
    credit_id: S.id('CRL'), expected_revision: revision, document: docSchema, reason}},
    run(tx, actor, p, now) { return this.updateCreditEvidence(tx, actor, p, now); }},
  REQUEST_CREDIT_TRANSITION: {roles: ['SELLER', 'TRADER'], schema: {type: 'object', required: ['credit_id', 'transition'], additionalProperties: false, properties: {
    credit_id: S.id('CRL'), transition: {type: 'string', enum: PARTY_TRANSITIONS}, expected_revision: revision, evidence: evidenceSchema, reason}},
    run(tx, actor, p, now) { return this.requestCreditTransition(tx, actor, p, now); }},
  DECIDE_CREDIT_TRANSITION: {roles: ['RISK_OFFICER', 'MARKET_ADMIN'], schema: {type: 'object', required: ['credit_id', 'transition', 'reason'], additionalProperties: false, properties: {
    credit_id: S.id('CRL'), transition: {type: 'string', enum: OPERATOR_TRANSITIONS.concat(REGISTRY_TRANSITIONS)}, expected_revision: revision, evidence: evidenceSchema, reason}},
    run(tx, actor, p, now) { return this.decideCreditTransition(tx, actor, p, now); }},
  INGEST_CREDIT_REGISTRY_EVENT: {roles: ['INTERNAL_EVENT_SOURCE'], schema: {type: 'object', required: ['body'], additionalProperties: false, properties: {body: {type: 'object',
    required: ['event_id', 'registry_id', 'type', 'request_id', 'credit_id', 'mock'], additionalProperties: false, properties: {
      event_id: {type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{2,80}$'}, registry_id: {type: 'string', enum: REGISTRY_IDS}, type: {type: 'string', enum: REGISTRY_EVENT_TYPES},
      request_id: S.id('CRR'), credit_id: S.id('CRL'), registry_reference: {type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{2,80}$'}, quantity: S.decimal(6),
      holder_tenant: {type: 'string', pattern: '^T-[A-Z0-9-]{1,40}$'}, to_tenant: {type: 'string', pattern: '^T-[A-Z0-9-]{1,40}$'}, reason: {type: 'string', minLength: 3, maxLength: 300}, mock: {type: 'boolean', enum: [true]}}}}},
    run(tx, actor, p, now) { return this.ingestCreditRegistryEvent(tx, actor, p, now); }},
  RECONCILE_CREDIT_REGISTRY: {roles: ['RISK_OFFICER', 'MARKET_ADMIN'], schema: {type: 'object', required: ['registry_id', 'statement'], additionalProperties: false, properties: {
    registry_id: {type: 'string', enum: REGISTRY_IDS}, statement: {type: 'object', required: ['registry_id', 'source', 'as_of_ms', 'entries'], additionalProperties: false, properties: {
      registry_id: {type: 'string', enum: REGISTRY_IDS}, source: {type: 'string', enum: ['MOCK_API', 'MANUAL_STATEMENT']}, as_of_ms: {type: 'integer', minimum: 0, maximum: 8640000000000000},
      document_sha256: S.hex64, entries: {type: 'array', maxItems: 10000, items: {type: 'object', required: ['registry_reference', 'credit_id', 'status', 'holder_tenant', 'quantity'], additionalProperties: false, properties: {
        registry_reference: {type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{2,80}$'}, credit_id: {type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{2,40}$'}, status: {type: 'string', enum: REGISTRY_ENTRY_STATUSES},
        holder_tenant: {type: 'string', pattern: '^T-[A-Z0-9-]{1,40}$'}, quantity: S.decimal(6)}}}}}}},
    run(tx, actor, p, now) { return this.reconcileCreditRegistry(tx, actor, p, now); }},
  RECONCILE_CREDIT_REGISTRY_V2: {roles: ['RISK_OFFICER', 'MARKET_ADMIN'], schema: {type: 'object', required: ['registry_id', 'statement'], additionalProperties: false, properties: {
    registry_id: {type: 'string', enum: REGISTRY_IDS}, statement: {type: 'object', required: ['registry_id', 'source', 'statement_seq', 'as_of_ms', 'fetched_at_ms', 'complete', 'total_entries', 'entries'], additionalProperties: false, properties: {
      registry_id: {type: 'string', enum: REGISTRY_IDS}, source: {type: 'string', enum: ['MOCK_API', 'MANUAL_STATEMENT']}, statement_seq: {type: 'integer', minimum: 1, maximum: 1e12},
      as_of_ms: {type: 'integer', minimum: 0, maximum: 8640000000000000}, fetched_at_ms: {type: 'integer', minimum: 0, maximum: 8640000000000000},
      complete: {type: 'boolean'}, total_entries: {type: 'integer', minimum: 0, maximum: 10000}, document_sha256: S.hex64,
      entries: {type: 'array', maxItems: 10000, items: {type: 'object', required: ['registry_reference', 'credit_id', 'status', 'holder_tenant', 'quantity'], additionalProperties: false, properties: {
        registry_reference: {type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{2,80}$'}, credit_id: {type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{2,40}$'}, status: {type: 'string', enum: REGISTRY_ENTRY_STATUSES},
        holder_tenant: {type: 'string', pattern: '^T-[A-Z0-9-]{1,40}$'}, quantity: S.decimal(6)}}}}}}},
    run(tx, actor, p, now) { return this.reconcileCreditRegistryV2(tx, actor, p, now); }}
};
export const RIGHTS_COMMAND_NAMES = Object.freeze(Object.keys(RIGHTS_COMMANDS));
