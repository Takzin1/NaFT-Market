/**
 * Rights State Engine: the life cycle of one synthetic credit record, as data.
 *
 * Every transition names the states it leaves from, the state it reaches, who may take it, how many
 * different people must approve it, the conditions that must hold and the evidence fields it records.
 * MarketService (packages/market-core/rights-service.mjs) evaluates the conditions against the market
 * state and appends one hash-chained history entry per transition; nothing else changes a state.
 *
 * Who may act:
 *   REGISTRANT  the tenant that submitted the evidence (role SELLER)
 *   HOLDER      the registry-confirmed holder (role SELLER); before any transfer it is the registrant
 *   OPERATOR    staff roles listed on the transition; approvals: 2 needs a proposer and a different approver
 *   REGISTRY    an event from a configured synthetic registry adapter, or, for a registry without an API, a
 *               two-person manual confirmation that records the hash of the registry document
 *   SYSTEM      the market itself, when a check finds a conflict (a registry mismatch, evidence changed
 *               after verification); it can only open a dispute
 *
 * Boundaries. The record is internal research state over synthetic data. A state is not a registry entry, a
 * certification or a legal right. Holding market units or a sandbox token never moves the holder: only a
 * registry confirmation does. INVALIDATED invalidates this internal record, not a right or a registry entry.
 */
import {hashObject} from '../shared/canonical.mjs';

export const RIGHTS_SCHEMA = 'nftm-credit-rights-record/1';
export const HISTORY_SCHEMA = 'nftm-credit-rights-transition/1';
export const RIGHTS_STATES = Object.freeze(['EVIDENCE_SUBMITTED', 'QUANTIFIED', 'VERIFICATION_PENDING', 'VERIFIED', 'ISSUANCE_PENDING', 'ISSUED', 'LISTED',
  'TRANSFER_PENDING', 'TRANSFERRED', 'RETIRED', 'DISPUTED', 'INVALIDATED']);
export const TERMINAL_STATES = Object.freeze(['RETIRED', 'INVALIDATED']);
/** States in which a registry entry exists or has been requested: the claim and the evidence are taken. */
export const REGISTRY_STATES = Object.freeze(['ISSUANCE_PENDING', 'ISSUED', 'LISTED', 'TRANSFER_PENDING', 'TRANSFERRED', 'RETIRED']);
export const RIGHTS_BOUNDARY = 'Internal research record of a synthetic credit. A state here is not a registry entry, a certification or a legal right; holding market units or a sandbox token never moves the holder, only a registry confirmation does. INVALIDATED invalidates this internal record only.';
export const ACTOR_KINDS = Object.freeze(['REGISTRANT', 'HOLDER', 'OPERATOR', 'REGISTRY', 'SYSTEM']);
const NON_TERMINAL = RIGHTS_STATES.filter(s => !TERMINAL_STATES.includes(s));

/** Conditions, with the question each one answers. The service computes the facts; check() only reads them. */
export const CONDITIONS = Object.freeze({
  EVIDENCE_INTACT: 'Every stored evidence document still has the SHA-256 recorded when it was submitted.',
  METHODOLOGY_EXECUTABLE: 'The exact methodology version is in the registry and is EXECUTABLE.',
  QUANTIFICATION_COMPUTED: 'quantify() of the current evidence returns COMPUTED.',
  QUANTIFICATION_CURRENT: 'quantify() of the current evidence returns the result hash recorded at QUANTIFIED.',
  ATTESTED_RESULT_MATCHES: 'The result hash the verifier attests equals the current result hash.',
  VERIFIER_INDEPENDENT: 'The verifier is neither the registrant tenant nor the person who submitted or quantified.',
  VERIFICATION_CURRENT: 'The verified result hash equals the current result hash.',
  NO_DOUBLE_ISSUANCE: 'No other credit for the same activity and methodology with an overlapping monitoring period is in a registry state.',
  NO_DOUBLE_COUNTING: 'No other live credit uses the same evidence document or evidence root, and no credit in a registry state claims the same activity and an overlapping period under another methodology.',
  REGISTRY_CONFIGURED: 'The registry is one of the synthetic registries configured in this market.',
  REGISTRY_REFERENCE_UNIQUE: 'No other credit carries the registry reference.',
  QUANTITY_AS_REQUESTED: 'The registry confirms the quantity that was requested.',
  ASSET_LINKABLE: 'The market asset belongs to the holder, is listable, is linked to no other credit and holds no more units than were issued.',
  ASSET_UNWOUND: 'The linked market asset has no live order, no open settlement and no units outside the holder.',
  REGISTRY_RECONCILED: 'The last reconciliation of this credit\'s registry found no difference for it.',
  NO_OPEN_FINDING: 'No reconciliation finding for this credit is open.',
  NO_PENDING_REGISTRY_REQUEST: 'No registry request (issuance, transfer or retirement) is waiting for this credit.',
  TRANSFER_TARGET_VALID: 'The receiving tenant exists and differs from the holder.',
  REGISTRY_MATCHES_REQUEST: 'The registry event names the pending request, its registry and, for a transfer, the requested receiver.'
});

const T = (o) => Object.freeze({approvals: 1, roles: [], conditions: [], evidence: [], ...o});
export const TRANSITIONS = Object.freeze({
  SUBMIT: T({from: [], to: 'EVIDENCE_SUBMITTED', by: 'REGISTRANT'}),
  // A new version of an evidence document. Before verification it sends the record back to EVIDENCE_SUBMITTED;
  // after verification it keeps the state and the market opens a dispute (SYSTEM_DISPUTE) at once.
  CORRECT_EVIDENCE: T({from: ['EVIDENCE_SUBMITTED', 'QUANTIFIED', 'VERIFICATION_PENDING'], to: 'EVIDENCE_SUBMITTED', by: 'REGISTRANT', evidence: ['evidence_id', 'sha256']}),
  AMEND_EVIDENCE: T({from: ['VERIFIED', 'ISSUANCE_PENDING', 'ISSUED', 'LISTED', 'TRANSFER_PENDING', 'TRANSFERRED', 'DISPUTED'], to: 'SAME', by: 'REGISTRANT', evidence: ['evidence_id', 'sha256']}),
  QUANTIFY: T({from: ['EVIDENCE_SUBMITTED'], to: 'QUANTIFIED', by: 'REGISTRANT', conditions: ['EVIDENCE_INTACT', 'METHODOLOGY_EXECUTABLE', 'QUANTIFICATION_COMPUTED']}),
  REQUEST_VERIFICATION: T({from: ['QUANTIFIED'], to: 'VERIFICATION_PENDING', by: 'REGISTRANT', conditions: ['EVIDENCE_INTACT', 'QUANTIFICATION_CURRENT']}),
  VERIFY: T({from: ['VERIFICATION_PENDING'], to: 'VERIFIED', by: 'OPERATOR', roles: ['RISK_OFFICER'],
    conditions: ['EVIDENCE_INTACT', 'QUANTIFICATION_CURRENT', 'ATTESTED_RESULT_MATCHES', 'VERIFIER_INDEPENDENT'], evidence: ['statement_sha256', 'attested_result_hash']}),
  REJECT_VERIFICATION: T({from: ['VERIFICATION_PENDING'], to: 'EVIDENCE_SUBMITTED', by: 'OPERATOR', roles: ['RISK_OFFICER'], conditions: ['VERIFIER_INDEPENDENT'], evidence: ['statement_sha256']}),
  REQUEST_ISSUANCE: T({from: ['VERIFIED'], to: 'ISSUANCE_PENDING', by: 'REGISTRANT',
    conditions: ['EVIDENCE_INTACT', 'VERIFICATION_CURRENT', 'NO_DOUBLE_ISSUANCE', 'NO_DOUBLE_COUNTING', 'REGISTRY_CONFIGURED'], evidence: ['registry_id', 'requested_quantity']}),
  CONFIRM_ISSUANCE: T({from: ['ISSUANCE_PENDING'], to: 'ISSUED', by: 'REGISTRY', conditions: ['REGISTRY_MATCHES_REQUEST', 'REGISTRY_REFERENCE_UNIQUE', 'QUANTITY_AS_REQUESTED'], evidence: ['registry_reference', 'issued_quantity']}),
  REJECT_ISSUANCE: T({from: ['ISSUANCE_PENDING'], to: 'VERIFIED', by: 'REGISTRY', conditions: ['REGISTRY_MATCHES_REQUEST'], evidence: ['registry_reason']}),
  LIST: T({from: ['ISSUED', 'TRANSFERRED'], to: 'LISTED', by: 'HOLDER', conditions: ['EVIDENCE_INTACT', 'ASSET_LINKABLE', 'REGISTRY_RECONCILED', 'NO_OPEN_FINDING', 'NO_PENDING_REGISTRY_REQUEST'], evidence: ['asset_id']}),
  UNLIST: T({from: ['LISTED'], to: 'PREVIOUS', by: 'HOLDER', conditions: ['ASSET_UNWOUND']}),
  REQUEST_TRANSFER: T({from: ['ISSUED', 'TRANSFERRED'], to: 'TRANSFER_PENDING', by: 'HOLDER',
    conditions: ['EVIDENCE_INTACT', 'TRANSFER_TARGET_VALID', 'REGISTRY_RECONCILED', 'NO_OPEN_FINDING', 'NO_PENDING_REGISTRY_REQUEST'], evidence: ['to_tenant']}),
  CONFIRM_TRANSFER: T({from: ['TRANSFER_PENDING'], to: 'TRANSFERRED', by: 'REGISTRY', conditions: ['REGISTRY_MATCHES_REQUEST'], evidence: ['registry_reference', 'to_tenant']}),
  REJECT_TRANSFER: T({from: ['TRANSFER_PENDING'], to: 'PREVIOUS', by: 'REGISTRY', conditions: ['REGISTRY_MATCHES_REQUEST'], evidence: ['registry_reason']}),
  REQUEST_RETIREMENT: T({from: ['ISSUED', 'TRANSFERRED'], to: 'SAME', by: 'HOLDER', conditions: ['REGISTRY_RECONCILED', 'NO_OPEN_FINDING', 'NO_PENDING_REGISTRY_REQUEST'], evidence: ['beneficiary_label']}),
  CONFIRM_RETIREMENT: T({from: ['ISSUED', 'TRANSFERRED'], to: 'RETIRED', by: 'REGISTRY', conditions: ['REGISTRY_MATCHES_REQUEST'], evidence: ['registry_reference']}),
  REJECT_RETIREMENT: T({from: ['ISSUED', 'TRANSFERRED'], to: 'SAME', by: 'REGISTRY', conditions: ['REGISTRY_MATCHES_REQUEST'], evidence: ['registry_reason']}),
  DISPUTE: T({from: NON_TERMINAL.filter(s => s !== 'DISPUTED'), to: 'DISPUTED', by: 'OPERATOR', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], evidence: ['dispute_code']}),
  SYSTEM_DISPUTE: T({from: NON_TERMINAL.filter(s => s !== 'DISPUTED'), to: 'DISPUTED', by: 'SYSTEM', evidence: ['dispute_code']}),
  REFRESH_VERIFICATION: T({from: ['DISPUTED'], to: 'SAME', by: 'OPERATOR', roles: ['RISK_OFFICER'],
    conditions: ['EVIDENCE_INTACT', 'QUANTIFICATION_COMPUTED', 'ATTESTED_RESULT_MATCHES', 'VERIFIER_INDEPENDENT'], evidence: ['statement_sha256', 'attested_result_hash']}),
  RESTORE: T({from: ['DISPUTED'], to: 'PREVIOUS', by: 'OPERATOR', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], approvals: 2,
    conditions: ['EVIDENCE_INTACT', 'VERIFICATION_CURRENT', 'NO_OPEN_FINDING']}),
  INVALIDATE: T({from: ['DISPUTED'], to: 'INVALIDATED', by: 'OPERATOR', roles: ['RISK_OFFICER', 'MARKET_ADMIN'], approvals: 2})
});
export const TRANSITION_NAMES = Object.freeze(Object.keys(TRANSITIONS));
/** Transitions a registrant or holder requests, transitions staff decide, and transitions a registry confirms. */
export const PARTY_TRANSITIONS = Object.freeze(TRANSITION_NAMES.filter(n => ['REGISTRANT', 'HOLDER'].includes(TRANSITIONS[n].by) && !['SUBMIT', 'CORRECT_EVIDENCE', 'AMEND_EVIDENCE'].includes(n)));
export const OPERATOR_TRANSITIONS = Object.freeze(TRANSITION_NAMES.filter(n => TRANSITIONS[n].by === 'OPERATOR'));
export const REGISTRY_TRANSITIONS = Object.freeze(TRANSITION_NAMES.filter(n => TRANSITIONS[n].by === 'REGISTRY'));
/** Dispute codes: why a credit was disputed (by a person or by a check). */
export const DISPUTE_CODES = Object.freeze(['REGISTRY_MISMATCH', 'EVIDENCE_CHANGED_AFTER_VERIFICATION', 'DOUBLE_ISSUANCE_SUSPECTED', 'DOUBLE_COUNTING_SUSPECTED',
  'DOUBLE_TRANSFER_SUSPECTED', 'UNAUTHORIZED_CHANGE_SUSPECTED', 'REVIEW_REQUESTED']);

/** The state a transition reaches from `record`. PREVIOUS and SAME are resolved from the record. */
export function targetState(name, record) {
  const t = TRANSITIONS[name];
  if (t.to === 'SAME') return record.state;
  if (t.to === 'PREVIOUS') {
    if (name === 'UNLIST') return record.listed_from;
    if (name === 'REJECT_TRANSFER') return record.pending_registry_request ? record.pending_registry_request.from_state : null;
    if (name === 'RESTORE') return record.disputed_from;
  }
  return t.to;
}
/** Checks only the state, not the conditions or the actor. */
export function allowedFrom(name, record) {
  const t = TRANSITIONS[name];
  return Boolean(t) && t.from.includes(record.state);
}
/** Evaluates the transition's conditions on precomputed facts (true, false, or a string reason for false). */
export function checkConditions(name, facts) {
  return TRANSITIONS[name].conditions.map(id => {
    const v = facts[id];
    return v === true ? {id, ok: true} : {id, ok: false, detail: typeof v === 'string' ? v : null};
  });
}

// ------------------------------------------------------------------ history chain
export const GENESIS = '0'.repeat(64);
/** One history entry, chained to the previous one by its hash. */
export function historyEntry(record, fields) {
  const prev = record.history.length ? record.history[record.history.length - 1].entry_hash : GENESIS;
  const entry = {schema: HISTORY_SCHEMA, seq: record.history.length + 1, credit_id: record.credit_id, prev_hash: prev, ...fields};
  return Object.freeze({...entry, entry_hash: hashObject(entry)});
}
/** Recomputes the chain. Returns null when it is intact, else the first problem. */
export function verifyHistory(record) {
  let prev = GENESIS;
  for (let i = 0; i < record.history.length; i++) {
    const {entry_hash: h, ...entry} = record.history[i];
    if (entry.seq !== i + 1 || entry.prev_hash !== prev || entry.credit_id !== record.credit_id) return 'HISTORY_CHAIN_BROKEN:' + (i + 1);
    if (hashObject(entry) !== h) return 'HISTORY_ENTRY_ALTERED:' + (i + 1);
    prev = h;
  }
  const last = record.history[record.history.length - 1];
  if (!last || last.to !== record.state) return 'STATE_NOT_FROM_HISTORY';
  if (record.history_head !== prev) return 'HISTORY_HEAD_MISMATCH';
  return null;
}

// ------------------------------------------------------------------ conflict detection
const overlaps = (a, b) => !(a.end < b.start || b.end < a.start);
/**
 * Conflicts between records, for the invariant check and for the views. `ctx.assetStatus(id)` gives a
 * linked asset's market status; `ctx.docHash(eid)` the SHA-256 of the stored evidence document now.
 */
export function detectRightsConflicts(records, ctx) {
  const out = [], list = [...records].sort((a, b) => a.credit_id < b.credit_id ? -1 : 1);
  const live = list.filter(r => r.state !== 'INVALIDATED');
  for (const r of list) {
    if (!RIGHTS_STATES.includes(r.state)) out.push({code: 'STATE_UNKNOWN', credit_id: r.credit_id});
    const h = verifyHistory(r);
    if (h) out.push({code: 'UNAUTHORIZED_CHANGE', credit_id: r.credit_id, detail: h});
    for (const e of r.evidence) if (ctx.docHash(e.evidence_id) !== e.sha256) out.push({code: 'EVIDENCE_TAMPERED', credit_id: r.credit_id, detail: e.evidence_id});
    if ((r.state === 'DISPUTED' || r.state === 'INVALIDATED') && r.asset_link && r.asset_link.active && ctx.assetStatus(r.asset_link.asset_id) === 'LISTABLE')
      out.push({code: 'INVALID_CREDIT_TRADABLE', credit_id: r.credit_id, detail: r.asset_link.asset_id});
  }
  const inRegistry = live.filter(r => REGISTRY_STATES.includes(r.state) || (r.state === 'DISPUTED' && REGISTRY_STATES.includes(r.disputed_from)));
  for (let i = 0; i < inRegistry.length; i++) for (let j = i + 1; j < inRegistry.length; j++) {
    const a = inRegistry[i], b = inRegistry[j];
    if (a.activity_id !== b.activity_id || !overlaps(a.monitoring, b.monitoring)) continue;
    // The same claim twice is a double issuance; the same activity and period under another methodology counts one reduction twice.
    if (a.methodology.methodology_id === b.methodology.methodology_id) out.push({code: 'DOUBLE_ISSUANCE', credit_id: a.credit_id, detail: b.credit_id});
    else out.push({code: 'DOUBLE_COUNTING', credit_id: a.credit_id, detail: b.credit_id + ':activity'});
  }
  const byEvidence = new Map(), byRoot = new Map(), byReference = new Map();
  for (const r of live) {
    for (const e of r.evidence) { const k = e.evidence_id; if (byEvidence.has(k) && byEvidence.get(k) !== r.credit_id) out.push({code: 'DOUBLE_COUNTING', credit_id: byEvidence.get(k), detail: r.credit_id + ':' + k}); else byEvidence.set(k, r.credit_id); }
    if (byRoot.has(r.evidence_root)) out.push({code: 'DOUBLE_COUNTING', credit_id: byRoot.get(r.evidence_root), detail: r.credit_id + ':evidence_root'}); else byRoot.set(r.evidence_root, r.credit_id);
    const ref = r.registry && r.registry.registry_reference;
    if (ref) { if (byReference.has(ref)) out.push({code: 'REGISTRY_REFERENCE_DUPLICATE', credit_id: byReference.get(ref), detail: r.credit_id}); else byReference.set(ref, r.credit_id); }
  }
  return out;
}
