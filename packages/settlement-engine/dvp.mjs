/**
 * Phase IV — delivery-versus-payment (DvP) settlement state machine. Pure: no clock, no I/O, no randomness.
 *
 * One DvP settlement moves an asset leg (synthetic units) from a seller to a buyer and a payment leg
 * (a simulated settlement unit) the other way. Four methods are modelled:
 *
 *   INTERNAL_ATOMIC    both legs inside the market's internal ledger, in one transaction (method A).
 *   ESCROW             both legs held by a (mock) escrow agent; release is confirmed asynchronously (B).
 *   EXTERNAL_REGISTRY  the asset leg moves on a (mock) external registry; the payment leg is held
 *                      internally until the registry confirms the transfer (C).
 *   ONCHAIN_LOCAL      both legs on a local, in-process EVM used only for research (D). The internal
 *                      ledger mirrors the legs once the chain outcome is final.
 *
 * Atomicity: only method A is atomic. B, C and D cross a system boundary; the market can only follow
 * the notices the other system sends. A timeout or an unknown outcome is never treated as a failure:
 * it moves the settlement to RECONCILIATION_REQUIRED, and an instruction is never sent twice.
 * An outcome that is final outside the market is never "undone" by rolling back the internal ledger;
 * a correction is a new, human-approved record.
 */
import {fail} from '../shared/errors.mjs';
import {feeBps} from '../shared/money.mjs';

export const DVP_ENGINE_VERSION = 'nftm-dvp-engine/1';
export const DVP_METHODS = Object.freeze(['INTERNAL_ATOMIC', 'ESCROW', 'EXTERNAL_REGISTRY', 'ONCHAIN_LOCAL']);
export const DVP_STATES = Object.freeze(['PENDING', 'RESERVED', 'PREPARED', 'EXECUTING', 'CONFIRMING', 'SETTLED', 'FAILED', 'EXPIRED', 'CANCELLED', 'RECONCILIATION_REQUIRED']);
export const DVP_TERMINAL = Object.freeze(['SETTLED', 'FAILED', 'EXPIRED', 'CANCELLED']);

/**
 * Allowed transitions. Anything else is refused with DVP_TRANSITION_FORBIDDEN.
 *   PENDING      the seller proposed; the seller's units are reserved for this settlement.
 *   RESERVED     the buyer accepted; both legs are reserved.
 *   PREPARED     every condition was verified and the verification context recorded (PREPARED -> PREPARED re-records it).
 *   EXECUTING    the instruction exists (sent to the provider for B, C and D). It is never sent again.
 *   CONFIRMING   the other system acknowledged or included the transfer; not final yet.
 *   RECONCILIATION_REQUIRED  the outcome is unknown or contradicts the instruction. Only final provider
 *                evidence or a two-person resolution leaves this state; nothing is re-executed.
 */
export const DVP_TRANSITIONS = Object.freeze({
  PENDING: Object.freeze(['RESERVED', 'CANCELLED', 'EXPIRED']),
  RESERVED: Object.freeze(['PREPARED', 'CANCELLED', 'EXPIRED']),
  PREPARED: Object.freeze(['PREPARED', 'EXECUTING', 'CANCELLED', 'EXPIRED']),
  EXECUTING: Object.freeze(['CONFIRMING', 'SETTLED', 'FAILED', 'RECONCILIATION_REQUIRED']),
  CONFIRMING: Object.freeze(['CONFIRMING', 'SETTLED', 'FAILED', 'RECONCILIATION_REQUIRED']),
  RECONCILIATION_REQUIRED: Object.freeze(['SETTLED', 'FAILED']),
  SETTLED: Object.freeze([]), FAILED: Object.freeze([]), EXPIRED: Object.freeze([]), CANCELLED: Object.freeze([])
});

export function canTransition(from, to) { return !!DVP_TRANSITIONS[from] && DVP_TRANSITIONS[from].includes(to); }
export function assertTransition(from, to) { if (!canTransition(from, to)) fail('DVP_TRANSITION_FORBIDDEN:' + from + '->' + to, 409); }
export const isTerminal = state => DVP_TERMINAL.includes(state);
/** States in which both legs sit in the settlement's in-flight account (outside both parties' control). */
export const IN_FLIGHT = Object.freeze(['EXECUTING', 'CONFIRMING', 'RECONCILIATION_REQUIRED']);
/** States before execution, in which a cancellation or the deadline releases the reservation. */
export const PRE_EXECUTION = Object.freeze(['PENDING', 'RESERVED', 'PREPARED']);

/** Finality per method. EXPLICIT: only a FINALIZED notice is final. DEPTH: k confirmations are final too (probabilistic). */
export const DEFAULT_FINALITY = Object.freeze({
  INTERNAL_ATOMIC: Object.freeze({kind: 'INTERNAL'}),
  ESCROW: Object.freeze({kind: 'EXPLICIT'}),
  EXTERNAL_REGISTRY: Object.freeze({kind: 'EXPLICIT'}),
  ONCHAIN_LOCAL: Object.freeze({kind: 'DEPTH', depth: 2})
});

/** Amounts of one DvP settlement: fees rounded up once, like the order book (fillAmounts). Integers only. */
export function dvpAmounts(amountMinor, buyerFeeBpsValue, sellerFeeBpsValue) {
  if (typeof amountMinor !== 'bigint' || amountMinor <= 0n) fail('DVP_AMOUNT_INVALID', 400);
  const buyerFee = feeBps(amountMinor, buyerFeeBpsValue), sellerFee = feeBps(amountMinor, sellerFeeBpsValue);
  if (sellerFee > amountMinor) fail('FEE_EXCEEDS_NOTIONAL', 409);
  return {amount: amountMinor, buyer_fee: buyerFee, seller_fee: sellerFee, buyer_pays: amountMinor + buyerFee, seller_receives: amountMinor - sellerFee, fees: buyerFee + sellerFee};
}

export const NOTICE_KINDS = Object.freeze(['ACCEPTED', 'INCLUDED', 'CONFIRMED', 'FINALIZED', 'REORGED_OUT', 'REJECTED', 'REVERTED_FINAL', 'TIMEOUT', 'UNKNOWN']);
/** Notices that say the external transfer did not happen and never will (safe to release the reservation). */
const DEFINITIVE_FAILURE = new Set(['REJECTED', 'REVERTED_FINAL']);

/**
 * Decide what one provider notice does to a settlement. Returns {effect, to, reasons}; `to` is null when the
 * state does not change. The caller applies the ledger effect that belongs to `to` (post at SETTLED, release at
 * FAILED) and records the notice either way.
 *
 * settlement: {status, method, buyer_pays, quantity, instruction: {instruction_id, last_sequence, included, conflict, external_ref}}
 * notice:     {kind, sequence, instruction_id, amount_minor?, quantity_atoms?, external_ref?, confirmations?}
 * refOwner:   the settlement already bound to notice.external_ref, or null
 */
export function noticeEffect(settlement, notice, {finality = DEFAULT_FINALITY[settlement.method], refOwner = null} = {}) {
  const ins = settlement.instruction;
  if (!ins || notice.instruction_id !== ins.instruction_id) return {effect: 'ORPHAN_NOTICE', to: null, reasons: ['INSTRUCTION_UNKNOWN']};
  const state = settlement.status;
  const final = notice.kind === 'FINALIZED' || (finality.kind === 'DEPTH' && notice.kind === 'CONFIRMED' && Number.isSafeInteger(notice.confirmations) && notice.confirmations >= finality.depth);
  // A notice about a settlement that is already terminal never changes it. A contradiction is reported for review.
  if (isTerminal(state)) {
    const contradicts = (state === 'SETTLED' && (DEFINITIVE_FAILURE.has(notice.kind) || notice.kind === 'REORGED_OUT'))
      || (state === 'FAILED' && (final || notice.kind === 'INCLUDED' || notice.kind === 'CONFIRMED'))
      || ((state === 'CANCELLED' || state === 'EXPIRED'));
    return contradicts ? {effect: 'CONTRADICTION_REVIEW', to: null, reasons: ['NOTICE_AFTER_' + state + ':' + notice.kind]} : {effect: 'DUPLICATE_IGNORED', to: null, reasons: []};
  }
  if (!IN_FLIGHT.includes(state)) return {effect: 'CONTRADICTION_REVIEW', to: null, reasons: ['NOTICE_BEFORE_EXECUTION']};
  if (Number.isSafeInteger(ins.last_sequence) && notice.sequence <= ins.last_sequence) return {effect: 'STALE_IGNORED', to: null, reasons: ['SEQUENCE_' + notice.sequence + '<=' + ins.last_sequence]};
  if (final) {
    const reasons = [];
    if (notice.amount_minor !== undefined && BigInt(notice.amount_minor) !== settlement.buyer_pays) reasons.push('AMOUNT_MISMATCH');
    if (notice.quantity_atoms !== undefined && BigInt(notice.quantity_atoms) !== settlement.quantity) reasons.push('QUANTITY_MISMATCH');
    if (!notice.external_ref) reasons.push('EXTERNAL_REF_MISSING');
    if (refOwner && refOwner !== settlement.dvp_id) reasons.push('EXTERNAL_REF_ALREADY_POSTED:' + refOwner);
    if (ins.conflict) reasons.push('CONFLICTING_EVIDENCE_RECORDED');
    if (reasons.length) return state === 'RECONCILIATION_REQUIRED' ? {effect: 'REVIEW_KEPT', to: null, reasons} : {effect: 'RECONCILIATION_REQUIRED', to: 'RECONCILIATION_REQUIRED', reasons};
    return {effect: state === 'RECONCILIATION_REQUIRED' ? 'AUTO_RESOLVED_SETTLED' : 'POST_FINAL_SETTLEMENT', to: 'SETTLED', reasons: []};
  }
  if (DEFINITIVE_FAILURE.has(notice.kind)) {
    // A rejection after the transfer was seen included contradicts the earlier notice: a person decides.
    if (notice.kind === 'REJECTED' && ins.included) return state === 'RECONCILIATION_REQUIRED' ? {effect: 'REVIEW_KEPT', to: null, reasons: ['REJECTED_AFTER_INCLUSION']} : {effect: 'RECONCILIATION_REQUIRED', to: 'RECONCILIATION_REQUIRED', reasons: ['REJECTED_AFTER_INCLUSION']};
    if (ins.conflict) return state === 'RECONCILIATION_REQUIRED' ? {effect: 'REVIEW_KEPT', to: null, reasons: ['CONFLICTING_EVIDENCE_RECORDED']} : {effect: 'RECONCILIATION_REQUIRED', to: 'RECONCILIATION_REQUIRED', reasons: ['CONFLICTING_EVIDENCE_RECORDED']};
    return {effect: state === 'RECONCILIATION_REQUIRED' ? 'AUTO_RESOLVED_FAILED' : 'RELEASE_ON_DEFINITIVE_FAILURE', to: 'FAILED', reasons: [notice.kind]};
  }
  if (notice.kind === 'TIMEOUT' || notice.kind === 'UNKNOWN') {
    return state === 'RECONCILIATION_REQUIRED' ? {effect: 'REVIEW_KEPT', to: null, reasons: [notice.kind]} : {effect: 'RECONCILIATION_REQUIRED', to: 'RECONCILIATION_REQUIRED', reasons: ['OUTCOME_' + notice.kind]};
  }
  // ACCEPTED, INCLUDED, CONFIRMED (not yet final), REORGED_OUT: still in flight.
  if (state === 'RECONCILIATION_REQUIRED') return {effect: 'REVIEW_KEPT', to: null, reasons: ['IN_FLIGHT_NOTICE:' + notice.kind]};
  return {effect: notice.kind === 'REORGED_OUT' ? 'REORG_WAIT' : 'HOLD_IN_FLIGHT', to: 'CONFIRMING', reasons: []};
}

/**
 * Conditions for preparing or executing a settlement, evaluated on a plain snapshot. Returns the list of failures
 * (empty when every condition holds). The same function evaluates the conditions recorded at preparation time and
 * the current ones, which is what separates historical validity from current conformity.
 *
 * snapshot: {now_ms, deadline_ms, market_halted, asset: {market_status, tradable_reasons: []}, evidence: {status, eligible},
 *            policy: {version, policy_hash} | null, parties: [{side, eligible, reason}]}
 */
export function settlementConditionFailures(snapshot) {
  const out = [];
  if (snapshot.now_ms >= snapshot.deadline_ms) out.push('DEADLINE_PASSED');
  if (snapshot.market_halted) out.push('MARKET_HALTED');
  if (!snapshot.asset || snapshot.asset.market_status !== 'LISTABLE') out.push('ASSET_NOT_LISTABLE');
  for (const r of (snapshot.asset && snapshot.asset.tradable_reasons) || []) if (r !== 'MARKET_HALTED') out.push('ASSET:' + r);
  if (!snapshot.evidence || snapshot.evidence.status !== 'CURRENT' || snapshot.evidence.eligible !== true) out.push('EVIDENCE_NOT_CURRENT_OR_INELIGIBLE');
  if (!snapshot.policy) out.push('COMPLIANCE_POLICY_MISSING');
  for (const p of snapshot.parties || []) if (!p.eligible) out.push('PARTICIPANT_' + p.side + ':' + (p.reason || 'NOT_ELIGIBLE'));
  return out.sort();
}
