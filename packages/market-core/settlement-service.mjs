/**
 * Phase IV — programmable DvP settlement, installed on MarketService.prototype like the Phase II and III services.
 * Every change runs inside MarketService.execute: one transaction, one audit entry, one idempotency record and one
 * journal line, replayed deterministically. New commands of this module run under the current journal execution version
 * (4); a replayed line keeps the version it was written with, and a DvP line older than version 3 is refused. Version 4
 * adds reconciliation rule set 2, keeps decided findings closed and checks an acknowledgement again when it is approved.
 *
 *   PROPOSE_DVP_SETTLEMENT      seller: asset, quantity, unit price, buyer organisation, method, deadline. Reserves the units.
 *   ACCEPT_DVP_SETTLEMENT       buyer: reserves the payment, checks both participants and the transaction risk, then
 *                               prepares (records the verification context) when every condition holds.
 *   PREPARE_DVP_SETTLEMENT      operator: re-evaluates the conditions and re-records the context.
 *   EXECUTE_DVP_SETTLEMENT      operator: bound to the context hash it reviewed. Creates the single instruction; method A
 *                               settles in the same transaction, B/C/D wait for provider notices.
 *   CANCEL_DVP_SETTLEMENT       a party or the operator, only before execution.
 *   INGEST_SETTLEMENT_NOTICE    internal provider source: one notice (accepted, included, confirmed, final, reorg, rejected,
 *                               reverted, timeout, unknown). Unknown outcomes go to RECONCILIATION_REQUIRED.
 *   RUN_SETTLEMENT_RECONCILIATION  operator or risk: compares ledger, payment statement and registry statement.
 *   PROPOSE/APPROVE_SETTLEMENT_RESOLUTION  two different risk officers decide an exception.
 *
 * Boundaries: every unit and amount is synthetic or simulated. Nothing here signs, sends or receives a real transfer;
 * provider notices come from mock adapters through the internal source. Rolling back the internal ledger never undoes
 * a final external outcome: a correction is a reversal entry approved by two people.
 */
import {DeadlineIndex} from './deadline-index.mjs';
import {Tx} from './transaction.mjs';
import {fail, ensure, MarketError} from '../shared/errors.mjs';
import {makeId} from '../shared/ids.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {S} from '../shared/schema.mjs';
import {SETTLEMENT_CURRENCIES, parseAmount, parseScaled, formatAmount, formatScaled, notional} from '../shared/money.mjs';
import {ACCOUNTS, LEDGER_BOUNDARY} from '../ledger-engine/ledger.mjs';
import {DVP_METHODS, DVP_ENGINE_VERSION, DEFAULT_FINALITY, NOTICE_KINDS, IN_FLIGHT, PRE_EXECUTION, assertTransition, dvpAmounts, noticeEffect,
  settlementConditionFailures, isTerminal} from '../settlement-engine/dvp.mjs';
import {reconcile} from '../settlement-engine/reconciliation.mjs';

const iso = ms => new Date(ms).toISOString();
export const SETTLEMENT_NOTICE_SOURCE = 'internal:settlement-provider';
export const DVP_PROVIDERS = Object.freeze({INTERNAL_ATOMIC: 'internal-ledger', ESCROW: 'mock-escrow-agent', EXTERNAL_REGISTRY: 'mock-registry-transfer', ONCHAIN_LOCAL: 'local-evm-research'});
/** Versions of what executes each method. The local EVM contract never leaves this machine (see contracts/README.md). */
export const DVP_CONTRACT_VERSIONS = Object.freeze({INTERNAL_ATOMIC: 'nftm-internal-ledger/1', ESCROW: 'nftm-mock-escrow-agent/1', EXTERNAL_REGISTRY: 'nftm-mock-registry-transfer/1',
  ONCHAIN_LOCAL: 'nftm-dvp-settlement-sol/1 (local in-process EVM only)'});
export const DVP_LIMITS = Object.freeze({min_deadline_ms: 60 * 1000, max_deadline_ms: 7 * 24 * 3600 * 1000, confirmation_timeout_ms: 30 * 60 * 1000, statement_items: 1000});
export const DVP_BOUNDARY = 'Research sandbox. Synthetic units and simulated settlement units only. Mock providers; no real transfer, custody, registry entry or chain transaction.';

export function dvpState() {
  return {dvpSettlements: new Map(), dvpNotices: new Map(), dvpExternalRefs: new Map(), dvpReconciliations: new Map(), dvpExceptions: new Map(), dvpExceptionByFinding: new Map()};
}
export const DVP_COUNTERS = Object.freeze({dvp: 0, dvp_instruction: 0, reconciliation_run: 0, reconciliation_exception: 0});
/** Command security for the Phase III guard (institutional-service.mjs). */
export const DVP_EXPOSURE = Object.freeze({PROPOSE_DVP_SETTLEMENT: 'TRADE', ACCEPT_DVP_SETTLEMENT: 'TRADE'});
export const DVP_REDUCTIONS = Object.freeze(['CANCEL_DVP_SETTLEMENT']);
export const DVP_PRIVILEGED = Object.freeze(['PREPARE_DVP_SETTLEMENT', 'EXECUTE_DVP_SETTLEMENT', 'RUN_SETTLEMENT_RECONCILIATION', 'PROPOSE_SETTLEMENT_RESOLUTION', 'APPROVE_SETTLEMENT_RESOLUTION']);
export const DVP_INFRASTRUCTURE = Object.freeze(['INGEST_SETTLEMENT_NOTICE']);

const choice = (...values) => ({type: 'string', enum: values});
const integer = (minimum = 0, maximum = 8640000000000000) => ({type: 'integer', minimum, maximum});
const atoms = {type: 'string', pattern: '^(0|[1-9][0-9]{0,30})$'};
const externalRef = {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9:._-]{3,129}$'};
const schema = (properties, required = Object.keys(properties)) => ({type: 'object', properties, required, additionalProperties: false});
const statementSchema = schema({provider_id: choice(...Object.values(DVP_PROVIDERS)), as_of_ms: integer(), items: {type: 'array', maxItems: DVP_LIMITS.statement_items, items: schema({
  external_ref: externalRef, dvp_id: S.id('DVP'), amount_minor: atoms, quantity_atoms: atoms, status: choice('FINAL', 'PENDING', 'REVERTED', 'UNKNOWN'),
  participant_ref: {type: 'string', pattern: '^SYN-P-[A-Z0-9][A-Z0-9-]{0,63}$'}}, ['external_ref', 'status'])}});
export const NOTICE_SCHEMA = schema({notice_id: {type: 'string', pattern: '^SYN-STN-[A-Z0-9][A-Z0-9-]{0,63}$'}, provider_id: choice(...Object.values(DVP_PROVIDERS)), dvp_id: S.id('DVP'),
  instruction_id: S.id('DVI'), sequence: integer(1, 1e9), kind: choice(...NOTICE_KINDS), external_ref: externalRef, amount_minor: atoms, quantity_atoms: atoms,
  confirmations: integer(0, 1e6), observed_at_ms: integer()}, ['notice_id', 'provider_id', 'dvp_id', 'instruction_id', 'sequence', 'kind']);
const RESOLUTION_REASONS = ['EXTERNAL_FINALITY_CONFIRMED', 'EXTERNAL_NON_EXECUTION_CONFIRMED', 'EXTERNAL_LEG_RETURNED', 'DIFFERENCE_EXPLAINED', 'SYNTHETIC_SCENARIO'];

function transition(service, tx, st, to, now, by, cause, extra = {}) {
  assertTransition(st.status, to);
  const entry = {from: st.status, to, at_ms: now, by, cause, journal_seq: service.commandSeq ?? null};
  const next = Object.assign({}, st, extra, {status: to, history: st.history.concat(entry)});
  tx.put(service.s.dvpSettlements, st.dvp_id, next);
  service.dvpDeadlines.update(tx, st.dvp_id, deadlineOf(next));
  return next;
}
/** The time at which the maintenance sweep must look at a settlement: its deadline before execution, its confirmation limit in flight. */
function deadlineOf(st) {
  if (PRE_EXECUTION.includes(st.status)) return st.deadline_ms;
  if (st.status === 'EXECUTING' || st.status === 'CONFIRMING') return st.confirm_by_ms;
  return null;
}
const inFlightAccount = st => st.method === 'ESCROW' ? ACCOUNTS.dvpEscrow(st.dvp_id) : ACCOUNTS.dvpPending(st.dvp_id);
const assetInstrument = st => 'ASSET:' + st.asset_id;

export const settlementMethods = {
  rebuildDvpIndex() {
    this.dvpDeadlines = new DeadlineIndex();
    const tx = new Tx();
    for (const st of this.s.dvpSettlements.values()) this.dvpDeadlines.update(tx, st.dvp_id, deadlineOf(st));
    tx.commit();
  },
  dvpOr404(id, actor) {
    const st = this.s.dvpSettlements.get(id);
    const operator = actor && actor.roles.some(r => ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR', 'INTERNAL_EVENT_SOURCE', 'SYSTEM_MAINTENANCE'].includes(r));
    if (!st || (actor && !operator && st.buyer_tenant !== actor.tenant_id && st.seller_tenant !== actor.tenant_id)) fail('DVP_NOT_FOUND', 404);
    return st;
  },
  /** Eligibility of one party, as a plain fact (never throws for a 403 refusal). */
  dvpPartyFact(side, userId, tenantId, now, policy) {
    const p = this.participantFor({user_id: userId, tenant_id: tenantId});
    let eligible = true, reason = null;
    try { this.assertParticipant({user_id: userId, tenant_id: tenantId}, 'TRADE', now); }
    catch (error) { if (!(error instanceof MarketError) || error.status !== 403) throw error; eligible = false; reason = error.code; }
    return {side, participant_id: p ? p.participant_id : null, organization_id: p ? p.organization_id : null, status: p ? p.status : null,
      risk_class: p ? p.risk_classification ?? null : null, revision: p ? p.revision : null, membership_revision: p && p.membership ? p.membership.revision : null,
      eligible, reason, policy_version: policy ? policy.version : null};
  },
  dvpConditionSnapshot(st, now) {
    const asset = this.s.assets.get(st.asset_id), ev = this.s.evidence.get(asset.evidence.package_hash), policy = this.activeInstitutionalPolicy(now);
    const parties = [this.dvpPartyFact('SELLER', st.seller_user, st.seller_tenant, now, policy)];
    if (st.buyer_user) parties.push(this.dvpPartyFact('BUYER', st.buyer_user, st.buyer_tenant, now, policy));
    return {now_ms: now, deadline_ms: st.deadline_ms, market_halted: this.s.market.halted,
      asset: {asset_id: asset.asset_id, market_status: asset.market_status, tradable_reasons: this.tradabilityOf(asset, now).reasons.slice().sort(), epoch: this.epochOf(asset.asset_id)},
      evidence: ev ? {package_hash: ev.package_hash, status: ev.status, eligible: this.evidenceFor(asset)?.eligible === true, methodology_key: ev.methodology_key ?? null,
        pack_hash: ev.pack_hash ?? null, superseded_by: ev.superseded_by ?? null, lineage_root: ev.lineage_root ?? null} : null,
      policy: policy ? {version: policy.version, policy_hash: policy.policy_hash} : null, parties};
  },
  /** What a settlement was verified against. Its hash binds the execution decision to it. */
  dvpVerificationContext(st, snap) {
    const asset = this.s.assets.get(st.asset_id);
    return {schema: 'nftm-settlement-verification-context/1', dvp_id: st.dvp_id, recorded_at_ms: snap.now_ms,
      mrv: {methodology_key: asset.methodology_key ?? null, evidence_kind: asset.evidence.kind, evidence_package_hash: asset.evidence.package_hash, research_claim_id: asset.evidence.research_claim_id,
        evidence_status: snap.evidence ? snap.evidence.status : null, evidence_eligible: snap.evidence ? snap.evidence.eligible : false, pack_hash: snap.evidence ? snap.evidence.pack_hash : null,
        lineage_root: snap.evidence ? snap.evidence.lineage_root : null, asset_epoch: snap.asset.epoch},
      participants: snap.parties.map(p => ({side: p.side, participant_id: p.participant_id, organization_id: p.organization_id, status: p.status, risk_class: p.risk_class,
        revision: p.revision, membership_revision: p.membership_revision, eligible: p.eligible})),
      compliance_policy: snap.policy,
      market_rules: {execution_version: this.executionVersion, dvp_engine: DVP_ENGINE_VERSION, rules_hash: hashObject({buyer_fee_bps: this.config.buyer_fee_bps, seller_fee_bps: this.config.seller_fee_bps,
        source_max_silence_ms: this.config.source_max_silence_ms, dvp_limits: DVP_LIMITS})},
      asset_registry: {registry_id: asset.registry.registry_id, registry_serial: asset.registry.registry_serial, project_id: asset.project_id, vintage: asset.vintage,
        note: 'Synthetic registry reference. A token or internal unit does not prove a right on any external registry.'},
      settlement_contract: {method: st.method, provider_id: st.provider_id, finality: st.finality, contract_version: DVP_CONTRACT_VERSIONS[st.method]},
      trade: {asset_id: st.asset_id, quantity_atoms: st.quantity.toString(), currency: st.currency, price_minor: st.price.toString(), buyer_pays_minor: st.buyer_pays.toString(),
        seller_receives_minor: st.seller_receives.toString(), fees_minor: st.fees.toString()}};
  },
  /** The parts of a context that must not have changed between preparation and execution. */
  dvpContextCore(context) {
    return hashObject({mrv: context.mrv, participants: context.participants, compliance_policy: context.compliance_policy, market_rules: context.market_rules,
      asset_registry: context.asset_registry, settlement_contract: context.settlement_contract, trade: context.trade});
  },
  prepareDvp(tx, st, actor, now) {
    const snap = this.dvpConditionSnapshot(st, now), failures = settlementConditionFailures(snap);
    if (failures.length) {
      const next = Object.assign({}, st, {blocked_reasons: failures});
      tx.put(this.s.dvpSettlements, st.dvp_id, next);
      return next;
    }
    const context = this.dvpVerificationContext(st, snap);
    return transition(this, tx, st, 'PREPARED', now, actor.user_id, st.status === 'PREPARED' ? 'RE_PREPARED' : 'CONDITIONS_VERIFIED',
      {blocked_reasons: [], context, context_hash: hashObject(context)});
  },
  /** Release every leg the settlement still holds back to its owner and close it (CANCELLED, EXPIRED or FAILED). */
  releaseDvp(tx, st, now, to, by, cause) {
    const at = iso(now), from = IN_FLIGHT.includes(st.status) ? inFlightAccount(st) : ACCOUNTS.dvpReserved(st.dvp_id);
    const L = this.s.ledger, kind = 'RELEASE';
    const units = L.balance(from, assetInstrument(st)), funds = L.balance(from, st.currency);
    if (units > 0n) L.transfer(tx, {at, ref: st.dvp_id, memo: 'dvp release: units to seller (' + to.toLowerCase() + ')', from, to: ACCOUNTS.available(st.seller_tenant), instrument: assetInstrument(st), amount: units, kind});
    if (funds > 0n) L.transfer(tx, {at, ref: st.dvp_id, memo: 'dvp release: funds to buyer (' + to.toLowerCase() + ')', from, to: ACCOUNTS.available(st.buyer_tenant), instrument: st.currency, amount: funds, kind});
    return transition(this, tx, st, to, now, by, cause, {outcome: {status: to, cause, at_ms: now}});
  },
  /** Post both legs from the in-flight account. The external reference is bound to this settlement once. */
  settleDvp(tx, st, ref, now, by, cause) {
    ensure(typeof ref === 'string' && ref.length >= 4, 'DVP_EXTERNAL_REF_REQUIRED', 409);
    const key = st.provider_id + '|' + ref, owner = this.s.dvpExternalRefs.get(key);
    ensure(!owner || owner.dvp_id === st.dvp_id, 'DVP_EXTERNAL_REF_ALREADY_POSTED', 409);
    const at = iso(now), from = inFlightAccount(st), L = this.s.ledger;
    L.post(tx, {at, ref: st.dvp_id, memo: 'dvp settlement: payment leg', kind: 'SETTLEMENT', external_ref: key, postings: [
      {account: from, instrument: st.currency, amount: -st.buyer_pays},
      {account: ACCOUNTS.available(st.seller_tenant), instrument: st.currency, amount: st.seller_receives},
      ...(st.fees > 0n ? [{account: ACCOUNTS.fees, instrument: st.currency, amount: st.fees}] : [])]});
    L.transfer(tx, {at, ref: st.dvp_id, memo: 'dvp settlement: delivery leg', from, to: ACCOUNTS.available(st.buyer_tenant), instrument: assetInstrument(st), amount: st.quantity, kind: 'SETTLEMENT', external_ref: key});
    if (!owner) tx.put(this.s.dvpExternalRefs, key, {provider_id: st.provider_id, external_ref: ref, dvp_id: st.dvp_id, bound_at_ms: now});
    const refs = st.external_refs.some(r => r.external_ref === ref) ? st.external_refs : st.external_refs.concat({provider_id: st.provider_id, external_ref: ref});
    const settled = transition(this, tx, st, 'SETTLED', now, by, cause, {settled_at_ms: now, external_refs: refs, outcome: {status: 'SETTLED', cause, at_ms: now}});
    // The outside world decided; the market only records concerns it cannot act on any more.
    const concerns = [];
    if (this.s.market.halted) concerns.push('SETTLED_DURING_MARKET_HALT');
    for (const p of this.dvpConditionSnapshot(settled, now).parties) if (!p.eligible) concerns.push('PARTY_NOT_ELIGIBLE_AT_FINALITY:' + p.side + ':' + p.reason);
    if (concerns.length) this.alert(tx, now, {kind: 'DVP_SETTLED_WITH_CONCERNS', severity: 'MEDIUM', dvp_id: st.dvp_id, reasons: concerns,
      message: 'External finality was recorded although a condition no longer holds. The outcome is not rolled back; review the settlement.'});
    return settled;
  },
  openDvpException(tx, actor, now, f, source) {
    if (this.s.dvpExceptionByFinding.has(f.finding_id)) return this.s.dvpExceptionByFinding.get(f.finding_id);
    const id = makeId('reconciliation_exception_id', this.next(tx, 'reconciliation_exception'));
    const cases = [];
    if (f.kind === 'UNKNOWN_EXTERNAL_TX' && f.participant_ref) {
      const p = this.s.participants.get(f.participant_ref);
      if (p) cases.push(this.openComplianceCase(tx, p, actor, now, hashObject(['reconciliation', f.finding_id]), 'RECONCILIATION_EXCEPTION'));
    }
    tx.put(this.s.dvpExceptions, id, {exception_id: id, finding_id: f.finding_id, kind: f.kind, dvp_id: f.dvp_id, external_ref: f.external_ref, provider_id: f.provider_id,
      detail: f.detail, source, status: 'OPEN', opened_at_ms: now, opened_by: actor.user_id, proposal: null, resolution: null, compliance_case_ids: cases, history: [{action: 'OPEN', at_ms: now, by: actor.user_id, journal_seq: this.commandSeq ?? null}]});
    tx.put(this.s.dvpExceptionByFinding, f.finding_id, id);
    return id;
  },
  /**
   * ACKNOWLEDGE closes an exception without changing the books. For a settlement under review it is allowed only while
   * another exception of that settlement stays unresolved, so the review always has an exception that a person must decide.
   */
  acknowledgeApplicable(x, st) {
    return !st || st.status !== 'RECONCILIATION_REQUIRED'
      || [...this.s.dvpExceptions.values()].some(o => o.dvp_id === st.dvp_id && o.exception_id !== x.exception_id && o.status !== 'RESOLVED');
  },
  /** Move an executing or confirming settlement to RECONCILIATION_REQUIRED (unknown outcome, never FAILED). */
  requireReconciliation(tx, st, now, by, cause) {
    if (st.status === 'EXECUTING' || st.status === 'CONFIRMING') return transition(this, tx, st, 'RECONCILIATION_REQUIRED', now, by, cause);
    return st;
  },
  applyNotice(tx, actor, body, now) {
    const contentHash = hashObject(body), existing = this.s.dvpNotices.get(body.notice_id);
    let exceptionId = null;
    const escalate = (kind, reasons, st) => {
      exceptionId = this.openDvpException(tx, actor, now, {finding_id: 'N-' + hashObject([body.notice_id, contentHash]).slice(0, 24), kind, dvp_id: st ? st.dvp_id : body.dvp_id,
        external_ref: body.external_ref ?? null, provider_id: body.provider_id, detail: {notice_id: body.notice_id, reasons}}, 'NOTICE');
    };
    const record = (effect, reasons, st) => {
      const key = existing ? body.notice_id + '#' + contentHash.slice(0, 16) : body.notice_id;
      tx.put(this.s.dvpNotices, key, {notice_id: body.notice_id, content_hash: contentHash, provider_id: body.provider_id, dvp_id: body.dvp_id, instruction_id: body.instruction_id,
        kind: body.kind, sequence: body.sequence, external_ref: body.external_ref ?? null, effect, reasons, status_after: st ? this.s.dvpSettlements.get(st.dvp_id).status : null,
        exception_id: exceptionId, at_ms: now, journal_seq: this.commandSeq ?? null});
      return {subject: body.dvp_id, notice_id: body.notice_id, effect, reasons, status: st ? this.s.dvpSettlements.get(st.dvp_id).status : null, exception_id: exceptionId};
    };
    if (existing && existing.content_hash === contentHash) return {subject: body.dvp_id, notice_id: body.notice_id, effect: 'DUPLICATE_IGNORED', reasons: [], status: existing.status_after};
    let st = this.s.dvpSettlements.get(body.dvp_id);
    if (existing) {
      // The same notice id with different content: the provider contradicts itself. A person decides.
      if (st && st.instruction) {
        st = Object.assign({}, st, {instruction: Object.assign({}, st.instruction, {conflict: true})});
        tx.put(this.s.dvpSettlements, st.dvp_id, st);
        st = this.requireReconciliation(tx, st, now, actor.user_id, 'NOTICE_CONFLICT:' + body.notice_id);
      }
      escalate('DUPLICATE_NOTICE', ['SAME_NOTICE_ID_DIFFERENT_CONTENT'], st);
      return record('NOTICE_CONFLICT', ['SAME_NOTICE_ID_DIFFERENT_CONTENT'], st);
    }
    if (!st || !st.instruction || st.provider_id !== body.provider_id) return record('ORPHAN_NOTICE', [!st ? 'DVP_UNKNOWN' : !st.instruction ? 'NOT_EXECUTED' : 'PROVIDER_MISMATCH'], st && st.instruction ? st : null);
    const owner = body.external_ref ? this.s.dvpExternalRefs.get(st.provider_id + '|' + body.external_ref) : null;
    const decision = noticeEffect(st, body, {finality: st.finality, refOwner: owner ? owner.dvp_id : null});
    if (decision.effect === 'ORPHAN_NOTICE') return record('ORPHAN_NOTICE', decision.reasons, null);
    if (!['STALE_IGNORED', 'DUPLICATE_IGNORED', 'CONTRADICTION_REVIEW'].includes(decision.effect)) {
      const ins = st.instruction, included = body.kind === 'REORGED_OUT' ? false : ['INCLUDED', 'CONFIRMED', 'FINALIZED'].includes(body.kind) ? true : ins.included;
      st = Object.assign({}, st, {instruction: Object.assign({}, ins, {last_sequence: Math.max(ins.last_sequence ?? 0, body.sequence), included,
        confirmations: body.confirmations ?? (body.kind === 'REORGED_OUT' ? 0 : ins.confirmations), external_ref: ins.external_ref ?? body.external_ref ?? null, notices: ins.notices + 1,
        reorgs: ins.reorgs + (body.kind === 'REORGED_OUT' ? 1 : 0)})});
      tx.put(this.s.dvpSettlements, st.dvp_id, st);
    }
    const cause = 'NOTICE:' + body.kind + ':' + body.notice_id;
    if (decision.to === 'SETTLED') st = this.settleDvp(tx, st, body.external_ref, now, actor.user_id, cause);
    else if (decision.to === 'FAILED') st = this.releaseDvp(tx, st, now, 'FAILED', actor.user_id, cause);
    else if (decision.to === 'RECONCILIATION_REQUIRED') {
      st = transition(this, tx, st, 'RECONCILIATION_REQUIRED', now, actor.user_id, cause + ':' + decision.reasons.join('+'));
      escalate(decision.reasons.includes('AMOUNT_MISMATCH') ? 'AMOUNT_MISMATCH' : decision.reasons.includes('QUANTITY_MISMATCH') ? 'QUANTITY_MISMATCH'
        : decision.reasons.some(r => r.startsWith('EXTERNAL_REF_ALREADY_POSTED')) ? 'DOUBLE_POSTING' : 'UNCONFIRMED_SETTLEMENT', decision.reasons, st);
    } else if (decision.to === 'CONFIRMING') st = transition(this, tx, st, 'CONFIRMING', now, actor.user_id, cause);
    else if (decision.effect === 'CONTRADICTION_REVIEW') {
      escalate(body.kind === 'REORGED_OUT' ? 'CHAIN_REORG' : 'JOURNAL_EXTERNAL_MISMATCH', decision.reasons, st);
      this.alert(tx, now, {kind: 'DVP_NOTICE_CONTRADICTION', severity: 'HIGH', dvp_id: st.dvp_id, reasons: decision.reasons,
        message: 'A provider notice contradicts the recorded outcome. Nothing was changed; a two-person decision is required.'});
    }
    return record(decision.effect, decision.reasons, st);
  },
  /** Maintenance (execution version 3): expire unexecuted settlements; time out in-flight ones to RECONCILIATION_REQUIRED. */
  sweepDvp(tx, actor, now) {
    const expired = [], timedOut = [];
    for (const id of this.dvpDeadlines.takeDue(tx, now).sort()) {
      const st = this.s.dvpSettlements.get(id);
      if (PRE_EXECUTION.includes(st.status)) { this.releaseDvp(tx, st, now, 'EXPIRED', actor.user_id, 'DEADLINE_PASSED'); expired.push(id); }
      else if (st.status === 'EXECUTING' || st.status === 'CONFIRMING') {
        const next = this.requireReconciliation(tx, st, now, actor.user_id, 'CONFIRMATION_TIMEOUT');
        this.openDvpException(tx, actor, now, {finding_id: 'T-' + hashObject([id, st.instruction.instruction_id, 'timeout']).slice(0, 24), kind: 'UNCONFIRMED_SETTLEMENT', dvp_id: id,
          external_ref: next.instruction.external_ref, provider_id: st.provider_id, detail: {reason: 'CONFIRMATION_TIMEOUT', confirm_by_ms: st.confirm_by_ms}}, 'TIMEOUT');
        timedOut.push(id);
      }
    }
    return {expired_settlements: expired, timed_out_settlements: timedOut};
  },
  /** Payment-leg SETTLEMENT entries per settlement (a later reversal does not remove the entry; it is a correction record). */
  dvpInternalForReconciliation() {
    const postings = new Map();
    for (const e of this.s.ledger.entries) {
      if (e.kind !== 'SETTLEMENT' || !this.s.dvpSettlements.has(e.ref)) continue;
      const st = this.s.dvpSettlements.get(e.ref);
      if (e.postings.some(p => p.instrument === st.currency)) postings.set(e.ref, (postings.get(e.ref) || 0) + 1);
    }
    return [...this.s.dvpSettlements.values()].map(st => ({dvp_id: st.dvp_id, status: st.status, method: st.method, provider_id: st.provider_id, buyer_pays: st.buyer_pays, quantity: st.quantity,
      conflict: !!(st.instruction && st.instruction.conflict), external_refs: st.external_refs, settlement_entries: postings.get(st.dvp_id) || 0, corrected: st.corrections.length > 0}));
  },

  // ---------------------------------------------------------------- views (read-only)
  dvpView(st) {
    const asset = this.s.assets.get(st.asset_id), d = asset.quantity_decimals;
    return {dvp_id: st.dvp_id, trade_id: st.trade_id, trade_kind: st.trade_kind, status: st.status, method: st.method, provider_id: st.provider_id,
      asset_id: st.asset_id, asset_title: asset.title, quantity: formatScaled(st.quantity, d), currency: st.currency, price: formatAmount(st.price, st.currency),
      amount: formatAmount(st.amount, st.currency), buyer_pays: formatAmount(st.buyer_pays, st.currency), seller_receives: formatAmount(st.seller_receives, st.currency), fees: formatAmount(st.fees, st.currency),
      minor: {amount: st.amount.toString(), buyer_pays: st.buyer_pays.toString(), seller_receives: st.seller_receives.toString(), fees: st.fees.toString(), quantity_atoms: st.quantity.toString()},
      seller_tenant: st.seller_tenant, buyer_tenant: st.buyer_tenant, deadline: iso(st.deadline_ms), confirm_by: st.confirm_by_ms ? iso(st.confirm_by_ms) : null,
      created_at: iso(st.created_at_ms), settled_at: st.settled_at_ms ? iso(st.settled_at_ms) : null, blocked_reasons: st.blocked_reasons.slice(),
      context_hash: st.context_hash, policy_version: st.context ? st.context.compliance_policy?.version ?? null : st.policy_at_proposal.version,
      evidence_references: st.evidence_references.slice(), external_refs: st.external_refs.map(r => ({...r})),
      instruction: st.instruction ? {...st.instruction} : null, outcome: st.outcome ? {...st.outcome} : null, corrections: st.corrections.map(c => ({...c})),
      history: st.history.map(h => ({...h, at: iso(h.at_ms)})), terminal: isTerminal(st.status), boundary: DVP_BOUNDARY};
  },
  dvpList(actor) {
    const all = actor.roles.some(r => ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'].includes(r));
    return [...this.s.dvpSettlements.values()].filter(st => all || st.buyer_tenant === actor.tenant_id || st.seller_tenant === actor.tenant_id).reverse().map(st => this.dvpView(st));
  },
  dvpOverview(actor) {
    const list = this.dvpList(actor), byStatus = {}, byMethod = {}, inFlight = {};
    for (const v of list) {
      byStatus[v.status] = (byStatus[v.status] || 0) + 1;
      byMethod[v.method] = (byMethod[v.method] || 0) + 1;
    }
    for (const st of this.s.dvpSettlements.values()) if (IN_FLIGHT.includes(st.status) && (list.some(v => v.dvp_id === st.dvp_id))) inFlight[st.currency] = ((inFlight[st.currency] ? BigInt(inFlight[st.currency]) : 0n) + st.buyer_pays).toString();
    const exceptions = [...this.s.dvpExceptions.values()].filter(x => x.status !== 'RESOLVED' && list.some(v => v.dvp_id === x.dvp_id || (!x.dvp_id && actor.roles.some(r => ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'].includes(r))))).length;
    return {by_status: byStatus, by_method: byMethod, in_flight_minor: inFlight, open_exceptions: exceptions, total: list.length, boundary: DVP_BOUNDARY, ledger_boundary: LEDGER_BOUNDARY};
  },
  /**
   * Layered balances per tenant and instrument (read-only, computed from ledger balances and posted entries on every call).
   * The buyer owns the funds leg of a settlement and the seller its units. Parties see their own tenant; staff and auditors
   * see every tenant that has a DvP settlement.
   */
  dvpWallet(actor) {
    const all = actor.roles.some(r => ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'].includes(r));
    const tenants = all ? [...new Set([...this.s.dvpSettlements.values()].flatMap(st => [st.buyer_tenant, st.seller_tenant]))].sort() : [actor.tenant_id];
    const L = this.s.ledger, fmt = (instrument, v) => instrument.startsWith('ASSET:') ? formatScaled(v, this.s.assets.get(instrument.slice(6))?.quantity_decimals ?? 0) : formatAmount(v, instrument);
    const LAYERS = ['available', 'order_reserved', 'dvp_reserved', 'dvp_in_flight', 'settled_received', 'settled_delivered', 'fees_paid', 'correction_net'];
    const walletOf = t => {
      const rows = new Map(), available = ACCOUNTS.available(t);
      const row = i => { if (!rows.has(i)) rows.set(i, Object.fromEntries(LAYERS.map(k => [k, 0n]))); return rows.get(i); };
      for (const [k, v] of L.balances) {
        const [account, instrument] = k.split('|');
        if (v !== 0n && account === available) row(instrument).available = v;
        if (v !== 0n && account === ACCOUNTS.reserved(t)) row(instrument).order_reserved = v;
      }
      let settlements = 0, externalRefs = 0;
      for (const st of this.s.dvpSettlements.values()) {
        const units = assetInstrument(st), legs = [...(st.buyer_tenant === t ? [st.currency] : []), ...(st.seller_tenant === t ? [units] : [])];
        if (!legs.length) continue;
        settlements++;
        externalRefs += st.external_refs.length;
        for (const i of legs) {
          row(i).dvp_reserved += L.balance(ACCOUNTS.dvpReserved(st.dvp_id), i);
          row(i).dvp_in_flight += L.balance(inFlightAccount(st), i);
        }
        if (st.status !== 'SETTLED') continue;
        if (st.buyer_tenant === t) { row(st.currency).settled_delivered += st.buyer_pays; row(units).settled_received += st.quantity; row(st.currency).fees_paid += st.buyer_pays - st.amount; }
        if (st.seller_tenant === t) { row(units).settled_delivered += st.quantity; row(st.currency).settled_received += st.seller_receives; row(st.currency).fees_paid += st.amount - st.seller_receives; }
        // A correction posts new reversal and return entries; their effect on this tenant's available account is shown on its own.
        for (const c of st.corrections) for (const id of [...c.reversal_entries, ...c.return_entries]) {
          for (const p of L.entries[id - 1].postings) if (p.account === available) row(p.instrument).correction_net += BigInt(p.amount);
        }
      }
      return {tenant_id: t, dvp_settlements: settlements, external_refs: externalRefs,
        instruments: [...rows.keys()].sort().map(i => ({instrument: i, ...Object.fromEntries(LAYERS.map(k => [k, fmt(i, rows.get(i)[k])])),
          minor: Object.fromEntries(LAYERS.map(k => [k, rows.get(i)[k].toString()]))}))};
    };
    return {layers: LAYERS, tenants: tenants.map(walletOf), boundary: LEDGER_BOUNDARY,
      note: 'settled_received, settled_delivered and fees_paid are the amounts of SETTLED settlements as posted; correction_net is what later reversal and return entries changed. Nothing posted earlier is altered.'};
  },
  reconciliationView() {
    return {runs: [...this.s.dvpReconciliations.values()].reverse().map(r => structuredClone(r)), exceptions: [...this.s.dvpExceptions.values()].reverse().map(x => structuredClone(x)),
      notices: [...this.s.dvpNotices.values()].slice(-200).reverse().map(n => ({...n})), boundary: DVP_BOUNDARY};
  },
  /**
   * Version-aware re-verification of one settlement (read-only). Historical validity: the recorded context still hashes to the
   * recorded value and every condition held when it was recorded. Current conformity: the same conditions evaluated now, and the
   * recorded trade facts evaluated under the current compliance policy. A settled trade is never changed by this.
   */
  dvpReverification(id, actor, now = Math.max(this.clock(), this.lastInstitutionalTime)) {
    const st = this.dvpOr404(id, actor);
    const historical = st.context ? {validity: hashObject(st.context) === st.context_hash ? 'VALID_WHEN_PREPARED' : 'CONTEXT_HASH_MISMATCH', context_hash: st.context_hash,
      recomputed_hash: hashObject(st.context), recorded_at: iso(st.context.recorded_at_ms), recorded_failures: []} : {validity: 'NOT_PREPARED', context_hash: null};
    const snap = this.dvpConditionSnapshot(st, now);
    const failures = settlementConditionFailures(Object.assign({}, snap, {deadline_ms: Number.MAX_SAFE_INTEGER})).filter(f => f !== 'DEADLINE_PASSED');
    const changes = [];
    if (st.context) {
      const c = st.context, cmp = (field, then, nowValue) => { if (JSON.stringify(then) !== JSON.stringify(nowValue)) changes.push({field, at_preparation: then, now: nowValue}); };
      cmp('compliance_policy', c.compliance_policy, snap.policy);
      cmp('evidence_status', c.mrv.evidence_status, snap.evidence ? snap.evidence.status : null);
      cmp('evidence_superseded_by', null, snap.evidence ? snap.evidence.superseded_by : null);
      cmp('asset_epoch', c.mrv.asset_epoch, snap.asset.epoch);
      const successor = snap.evidence && snap.evidence.superseded_by ? this.s.evidence.get(snap.evidence.superseded_by) : null;
      if (successor) cmp('methodology_key', c.mrv.methodology_key, successor.methodology_key ?? null);
      for (const p of c.participants) {
        const q = snap.parties.find(x => x.side === p.side);
        if (q) cmp('participant_' + p.side.toLowerCase(), {status: p.status, revision: p.revision, eligible: p.eligible}, {status: q.status, revision: q.revision, eligible: q.eligible});
      }
    }
    const recordedPolicy = st.context && st.context.compliance_policy ? [...this.s.institutionalPolicyLog.values()].find(p => p.policy_hash === st.context.compliance_policy.policy_hash) : null;
    const currentPolicy = this.activeInstitutionalPolicy(now);
    const rules = policy => policy ? this.dvpPolicyRuleFailures(st, policy) : ['POLICY_MISSING'];
    return {dvp_id: st.dvp_id, status: st.status, terminal: isTerminal(st.status), historical,
      current: {conformity: failures.length ? 'NONCONFORMING' : 'CONFORMING', failures, evaluated_at: iso(now), changes_since_preparation: changes},
      rules: {recorded_policy: recordedPolicy ? {version: recordedPolicy.version, policy_hash: recordedPolicy.policy_hash, failures: rules(recordedPolicy)} : null,
        current_policy: currentPolicy ? {version: currentPolicy.version, policy_hash: currentPolicy.policy_hash, failures: rules(currentPolicy)} : null},
      finalized_trade_unchanged: true,
      note: 'Historical validity and current conformity are reported separately. A settled trade is not modified by a later revision; any follow-up is a new record.'};
  },
  /** The recorded trade facts against one compliance policy (risk class, quantity and notional limits). */
  dvpPolicyRuleFailures(st, policy) {
    const out = [];
    for (const p of st.context ? st.context.participants : []) if (p.risk_class && !policy.risk_classes.includes(p.risk_class)) out.push('RISK_CLASS_NOT_ALLOWED:' + p.side);
    if (st.quantity > BigInt(policy.max_quantity_atoms)) out.push('QUANTITY_ABOVE_MAX');
    const max = policy.max_notional_minor[st.currency];
    if (max !== undefined && st.amount > BigInt(max)) out.push('NOTIONAL_ABOVE_MAX');
    return out;
  },
  /** Body of the settlement evidence bundle (signed by the API layer). Deterministic for a given state and journal. */
  dvpEvidenceBody(id, actor) {
    const st = this.dvpOr404(id, actor), asset = this.s.assets.get(st.asset_id);
    const seqs = new Set(st.history.map(h => h.journal_seq).filter(Number.isSafeInteger));
    const notices = [...this.s.dvpNotices.values()].filter(n => n.dvp_id === id);
    for (const n of notices) if (Number.isSafeInteger(n.journal_seq)) seqs.add(n.journal_seq);
    const exceptions = [...this.s.dvpExceptions.values()].filter(x => x.dvp_id === id);
    for (const x of exceptions) for (const h of x.history) if (Number.isSafeInteger(h.journal_seq)) seqs.add(h.journal_seq);
    const runs = [...this.s.dvpReconciliations.values()].filter(r => r.dvp_ids.includes(id));
    for (const r of runs) if (Number.isSafeInteger(r.journal_seq)) seqs.add(r.journal_seq);
    const records = this.journal.read(), journalRefs = [...seqs].sort((a, b) => a - b).map(seq => {
      const r = records[seq - 1];
      return r && r.seq === seq ? {seq, line_hash: r.line_hash, previous_hash: r.previous_hash, type: r.command.type} : {seq, line_hash: null, missing: true};
    });
    const entries = this.s.ledger.entries.filter(e => e.ref === id || (e.kind === 'REVERSAL' && this.s.ledger.entries[e.reverses - 1]?.ref === id)).map(e => structuredClone(e));
    return {schema: 'nftm-settlement-evidence/1', boundary: DVP_BOUNDARY, ledger_boundary: LEDGER_BOUNDARY,
      trade: {trade_id: st.trade_id, trade_kind: st.trade_kind, buyer_tenant: st.buyer_tenant, seller_tenant: st.seller_tenant},
      settlement: {dvp_id: st.dvp_id, status: st.status, method: st.method, provider_id: st.provider_id, currency: st.currency, quantity_atoms: st.quantity.toString(),
        quantity_decimals: asset.quantity_decimals, price_minor: st.price.toString(), buyer_pays_minor: st.buyer_pays.toString(), seller_receives_minor: st.seller_receives.toString(),
        fees_minor: st.fees.toString(), deadline_ms: st.deadline_ms, settled_at_ms: st.settled_at_ms, history: structuredClone(st.history), corrections: structuredClone(st.corrections)},
      asset: {asset_id: asset.asset_id, registry: {...asset.registry}, project_id: asset.project_id, vintage: asset.vintage, methodology_key: asset.methodology_key ?? null,
        note: 'Synthetic registry reference only. Holding an internal unit or a token is not a right on an external registry.'},
      payment: {currency: st.currency, external_refs: st.external_refs.map(r => ({...r})), instruction: st.instruction ? {...st.instruction} : null},
      verification: {context: st.context ? structuredClone(st.context) : null, context_hash: st.context_hash, policy_hash: st.context?.compliance_policy?.policy_hash ?? null,
        evidence_hash: asset.evidence.package_hash},
      contract: {method: st.method, contract_version: DVP_CONTRACT_VERSIONS[st.method], finality: st.finality},
      transaction_receipts: notices.map(n => ({notice_id: n.notice_id, kind: n.kind, sequence: n.sequence, external_ref: n.external_ref, effect: n.effect, content_hash: n.content_hash})),
      ledger_entries: entries, journal: {refs: journalRefs, head_at_export: this.journal.head},
      reconciliation: {runs: runs.map(r => ({run_id: r.run_id, summary: r.summary})), exceptions: exceptions.map(x => ({exception_id: x.exception_id, kind: x.kind, status: x.status, resolution: x.resolution}))}};
  },
  dvpInvariants(problems) {
    const L = this.s.ledger, seen = new Set();
    for (const st of this.s.dvpSettlements.values()) {
      const reserved = ACCOUNTS.dvpReserved(st.dvp_id), flight = inFlightAccount(st), units = assetInstrument(st);
      for (const a of [reserved, ACCOUNTS.dvpPending(st.dvp_id), ACCOUNTS.dvpEscrow(st.dvp_id)]) seen.add(a);
      const expect = (account, instrument, value, label) => { if (L.balance(account, instrument) !== value) problems.push('DVP_' + label + ':' + st.dvp_id); };
      const pre = PRE_EXECUTION.includes(st.status), flying = IN_FLIGHT.includes(st.status);
      expect(reserved, units, pre ? st.quantity : 0n, 'RESERVED_UNITS');
      expect(reserved, st.currency, pre && st.status !== 'PENDING' ? st.buyer_pays : 0n, 'RESERVED_FUNDS');
      expect(flight, units, flying ? st.quantity : 0n, 'IN_FLIGHT_UNITS');
      expect(flight, st.currency, flying ? st.buyer_pays : 0n, 'IN_FLIGHT_FUNDS');
      if (st.buyer_pays !== st.seller_receives + st.fees) problems.push('DVP_AMOUNTS:' + st.dvp_id);
      if (st.status === 'SETTLED' && (!st.settled_at_ms || !st.external_refs.length)) problems.push('DVP_SETTLED_WITHOUT_REFERENCE:' + st.dvp_id);
      if (IN_FLIGHT.includes(st.status) || isTerminal(st.status) && st.history.some(h => h.to === 'EXECUTING')) {
        if (!st.instruction) problems.push('DVP_EXECUTED_WITHOUT_INSTRUCTION:' + st.dvp_id);
        if (st.history.filter(h => h.to === 'EXECUTING').length !== 1) problems.push('DVP_EXECUTED_MORE_THAN_ONCE:' + st.dvp_id);
      }
      const posted = L.entries.filter(e => e.kind === 'SETTLEMENT' && e.ref === st.dvp_id && e.postings.some(p => p.instrument === st.currency)).length;
      if (posted !== (st.status === 'SETTLED' ? 1 : 0)) problems.push('DVP_SETTLEMENT_POSTINGS:' + st.dvp_id + ':' + posted);
    }
    // A settlement under review has an exception that two people can resolve.
    const open = new Set([...this.s.dvpExceptions.values()].filter(x => x.status !== 'RESOLVED' && x.dvp_id).map(x => x.dvp_id));
    for (const st of this.s.dvpSettlements.values()) if (st.status === 'RECONCILIATION_REQUIRED' && !open.has(st.dvp_id)) problems.push('DVP_REVIEW_WITHOUT_OPEN_EXCEPTION:' + st.dvp_id);
    for (const [k, v] of L.balances) { const account = k.split('|')[0]; if (/^DVP-(RESERVED|PENDING|ESCROW):/.test(account) && v !== 0n && !seen.has(account)) problems.push('DVP_ORPHAN_ACCOUNT:' + k); }
    const refs = new Map();
    for (const r of this.s.dvpExternalRefs.values()) refs.set(r.dvp_id, (refs.get(r.dvp_id) || 0) + 1);
    for (const [id, n] of refs) if (n > 1) problems.push('DVP_MULTIPLE_EXTERNAL_REFS:' + id);
    return {dvp_settlements: this.s.dvpSettlements.size, open_exceptions: [...this.s.dvpExceptions.values()].filter(x => x.status !== 'RESOLVED').length};
  },
  /** Fees of settled DvP settlements per currency (for the shared fee-account invariant). */
  dvpSettledFees() {
    const fees = new Map();
    for (const st of this.s.dvpSettlements.values()) if (st.status === 'SETTLED') fees.set(st.currency, (fees.get(st.currency) || 0n) + st.fees);
    for (const st of this.s.dvpSettlements.values()) for (const c of st.corrections) if (c.reversed_fees_minor) fees.set(st.currency, fees.get(st.currency) - BigInt(c.reversed_fees_minor));
    return fees;
  }
};

const dvpRef = {dvp_id: S.id('DVP')};
export const DVP_COMMANDS = {
  PROPOSE_DVP_SETTLEMENT: {roles: ['TRADER'], schema: schema({asset_id: S.id('AST'), quantity: S.decimal(3), buyer_tenant: {type: 'string', pattern: '^T-[A-Z0-9-]{1,40}$'},
    currency: choice(...SETTLEMENT_CURRENCIES), price: S.decimal(18), method: choice(...DVP_METHODS), deadline_ms: integer()}),
  run(tx, actor, p, now) {
    const asset = this.getAssetOr404(p.asset_id);
    this.assertCanTrade(asset, p.currency, now);
    ensure(this.tenants.has(p.buyer_tenant), 'DVP_BUYER_UNKNOWN', 404);
    ensure(p.buyer_tenant !== actor.tenant_id, 'DVP_SELF_SETTLEMENT', 409);
    ensure(p.deadline_ms >= now + DVP_LIMITS.min_deadline_ms && p.deadline_ms <= now + DVP_LIMITS.max_deadline_ms, 'DVP_DEADLINE_OUT_OF_RANGE', 400);
    const quantity = parseScaled(p.quantity, asset.quantity_decimals, 'INVALID_QUANTITY'), price = parseAmount(p.price, p.currency);
    ensure(quantity > 0n && price > 0n, 'DVP_AMOUNT_INVALID', 400);
    const amounts = dvpAmounts(notional(price, quantity, asset.quantity_decimals), this.config.buyer_fee_bps, this.config.seller_fee_bps);
    const id = makeId('dvp_id', this.next(tx, 'dvp')), policy = this.activeInstitutionalPolicy(now);
    try { this.s.ledger.transfer(tx, {at: iso(now), ref: id, memo: 'dvp reservation: seller units', from: ACCOUNTS.available(actor.tenant_id), to: ACCOUNTS.dvpReserved(id), instrument: 'ASSET:' + asset.asset_id, amount: quantity, kind: 'RESERVATION'}); }
    catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_UNITS', 409); throw e; }
    const st = {dvp_id: id, trade_id: id, trade_kind: 'BILATERAL_DVP', seller_tenant: actor.tenant_id, seller_user: actor.user_id, buyer_tenant: p.buyer_tenant, buyer_user: null,
      asset_id: asset.asset_id, quantity, currency: p.currency, price, ...amounts, method: p.method, provider_id: DVP_PROVIDERS[p.method], finality: DEFAULT_FINALITY[p.method],
      deadline_ms: p.deadline_ms, confirm_by_ms: null, created_at_ms: now, settled_at_ms: null, status: 'PENDING',
      history: [{from: null, to: 'PENDING', at_ms: now, by: actor.user_id, cause: 'PROPOSED', journal_seq: this.commandSeq ?? null}], blocked_reasons: [], context: null, context_hash: null,
      instruction: null, external_refs: [], outcome: null, evidence_references: [asset.evidence.package_hash], policy_at_proposal: policy ? {version: policy.version, policy_hash: policy.policy_hash} : {version: null, policy_hash: null},
      corrections: []};
    tx.put(this.s.dvpSettlements, id, st);
    this.dvpDeadlines.update(tx, id, deadlineOf(st));
    return {subject: id, settlement: this.dvpView(this.s.dvpSettlements.get(id)), audit_summary: {method: p.method, asset_id: asset.asset_id, buyer_tenant: p.buyer_tenant, currency: p.currency}};
  }},
  ACCEPT_DVP_SETTLEMENT: {roles: ['TRADER'], schema: schema(dvpRef),
    run(tx, actor, p, now) {
      const st = this.dvpOr404(p.dvp_id, actor);
      ensure(st.buyer_tenant === actor.tenant_id, 'DVP_NOT_FOUND', 404);
      ensure(st.status === 'PENDING', 'DVP_NOT_PENDING', 409);
      ensure(now < st.deadline_ms, 'DVP_DEADLINE_PASSED', 409);
      const asset = this.s.assets.get(st.asset_id);
      this.assertCanTrade(asset, st.currency, now);
      // Both participants, organisation limits and the transaction risk of both sides (self-trade, wash and circular patterns).
      const purchase = this.assertParticipant(actor, 'TRADE', now), sale = this.assertParticipant({user_id: st.seller_user, tenant_id: st.seller_tenant}, 'TRADE', now);
      const binding = hashObject(['dvp', st.dvp_id, actor.tenant_id, actor.user_id]);
      for (const [self, other] of [[purchase, sale], [sale, purchase]]) {
        this.checkInstitutionalRisk(tx, self, self, now, {quantity: st.quantity, asset, counterparty: other, trade: st.dvp_id, currency: st.currency, price: st.price,
          buyer: purchase.organization_id, seller: sale.organization_id}, binding);
      }
      for (const party of [purchase, sale]) ensure(st.quantity <= BigInt(this.s.organizations.get(party.organization_id).quantity_limit_atoms), 'ORGANIZATION_TRADING_LIMIT', 403);
      // The same activity record as an order-book fill, so wash and circular patterns see DvP trades too.
      const activity = {at_ms: now, trade_id: st.dvp_id, buyer: purchase.organization_id, seller: sale.organization_id, price: st.price.toString(), currency: st.currency};
      for (const key of ['trades:' + purchase.participant_id, 'trades:' + sale.participant_id, 'asset:' + asset.asset_id]) {
        const recent = (this.s.institutionalActivity.get(key) ?? []).filter(item => item.at_ms > now - 3600000).slice(-1000);
        tx.put(this.s.institutionalActivity, key, recent.concat({...activity}));
      }
      try { this.s.ledger.transfer(tx, {at: iso(now), ref: st.dvp_id, memo: 'dvp reservation: buyer funds', from: ACCOUNTS.available(actor.tenant_id), to: ACCOUNTS.dvpReserved(st.dvp_id), instrument: st.currency, amount: st.buyer_pays, kind: 'RESERVATION'}); }
      catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_FUNDS', 409); throw e; }
      const reserved = transition(this, tx, st, 'RESERVED', now, actor.user_id, 'ACCEPTED', {buyer_user: actor.user_id});
      const prepared = this.prepareDvp(tx, reserved, actor, now);
      return {subject: st.dvp_id, settlement: this.dvpView(prepared), audit_summary: {status: prepared.status, blocked: prepared.blocked_reasons}};
    }},
  PREPARE_DVP_SETTLEMENT: {roles: ['MARKET_ADMIN'], schema: schema(dvpRef),
    run(tx, actor, p, now) {
      const st = this.dvpOr404(p.dvp_id, actor);
      ensure(st.status === 'RESERVED' || st.status === 'PREPARED', 'DVP_NOT_PREPARABLE', 409);
      const next = this.prepareDvp(tx, st, actor, now);
      return {subject: st.dvp_id, settlement: this.dvpView(next), audit_summary: {status: next.status, blocked: next.blocked_reasons, context_hash: next.context_hash}};
    }},
  EXECUTE_DVP_SETTLEMENT: {roles: ['MARKET_ADMIN'], schema: schema({...dvpRef, expected_context_hash: S.hex64}),
    run(tx, actor, p, now) {
      const st = this.dvpOr404(p.dvp_id, actor);
      ensure(st.status === 'PREPARED' && !st.instruction, 'DVP_NOT_EXECUTABLE', 409);
      ensure(p.expected_context_hash === st.context_hash, 'DVP_CONTEXT_MISMATCH', 409);
      const snap = this.dvpConditionSnapshot(st, now), failures = settlementConditionFailures(snap);
      if (failures.length) fail('DVP_CONDITIONS_NOT_MET', 409, failures);
      ensure(this.dvpContextCore(this.dvpVerificationContext(st, snap)) === this.dvpContextCore(st.context), 'DVP_CONTEXT_STALE', 409);
      const at = iso(now), from = ACCOUNTS.dvpReserved(st.dvp_id), to = inFlightAccount(st);
      this.s.ledger.post(tx, {at, ref: st.dvp_id, memo: 'dvp execution: both legs to ' + (st.method === 'ESCROW' ? 'escrow' : 'pending settlement'), kind: 'PENDING_SETTLEMENT', postings: [
        {account: from, instrument: 'ASSET:' + st.asset_id, amount: -st.quantity}, {account: to, instrument: 'ASSET:' + st.asset_id, amount: st.quantity},
        {account: from, instrument: st.currency, amount: -st.buyer_pays}, {account: to, instrument: st.currency, amount: st.buyer_pays}]});
      const instruction = {instruction_id: makeId('dvp_instruction_id', this.next(tx, 'dvp_instruction')), provider_id: st.provider_id, created_at_ms: now, context_hash: st.context_hash,
        last_sequence: null, included: false, confirmations: 0, conflict: false, external_ref: null, notices: 0, reorgs: 0};
      let next = transition(this, tx, st, 'EXECUTING', now, actor.user_id, 'EXECUTION_INSTRUCTED', {instruction, confirm_by_ms: Math.max(st.deadline_ms, now + DVP_LIMITS.confirmation_timeout_ms)});
      // Method A: both legs are inside this ledger, so the settlement completes in this transaction.
      if (st.method === 'INTERNAL_ATOMIC') next = this.settleDvp(tx, next, 'internal:' + instruction.instruction_id, now, actor.user_id, 'INTERNAL_ATOMIC_FINALITY');
      return {subject: st.dvp_id, settlement: this.dvpView(next), instruction: {...instruction}, audit_summary: {method: st.method, instruction_id: instruction.instruction_id, status: next.status}};
    }},
  CANCEL_DVP_SETTLEMENT: {roles: ['TRADER', 'MARKET_ADMIN'], schema: schema({...dvpRef, reason: choice('PARTY_WITHDREW', 'CONDITIONS_NOT_MET', 'OPERATOR_DECISION', 'SYNTHETIC_SCENARIO')}),
    run(tx, actor, p, now) {
      const st = this.dvpOr404(p.dvp_id, actor);
      ensure(PRE_EXECUTION.includes(st.status), 'DVP_NOT_CANCELLABLE', 409);
      const next = this.releaseDvp(tx, st, now, 'CANCELLED', actor.user_id, 'CANCELLED:' + p.reason);
      return {subject: st.dvp_id, settlement: this.dvpView(next)};
    }},
  INGEST_SETTLEMENT_NOTICE: {roles: ['INTERNAL_EVENT_SOURCE'], schema: schema({body: NOTICE_SCHEMA}),
    run(tx, actor, {body}, now) {
      ensure(actor.user_id === SETTLEMENT_NOTICE_SOURCE && actor.tenant_id === 'INTERNAL' && actor.roles.length === 1, 'SETTLEMENT_SOURCE_BLOCKED', 403);
      return this.applyNotice(tx, actor, body, now);
    }},
  RUN_SETTLEMENT_RECONCILIATION: {roles: ['MARKET_ADMIN', 'RISK_OFFICER'], schema: schema({payment_statement: statementSchema, registry_statement: statementSchema}),
    run(tx, actor, p, now) {
      // Notices that already opened an exception when they arrived are not reported a second time.
      const notices = [...this.s.dvpNotices.values()].filter(n => !n.exception_id);
      // Execution version 4 uses reconciliation rule set 2; lines of version 3 replay with rule set 1.
      const v4 = this.executionVersion >= 4;
      const result = reconcile({internal: this.dvpInternalForReconciliation(), notices, payment: p.payment_statement, registry: p.registry_statement, rules: v4 ? 2 : 1});
      const runId = makeId('reconciliation_run_id', this.next(tx, 'reconciliation_run'));
      const applied = [], opened = [], decided = [];
      for (const f of result.findings) {
        const st = f.dvp_id ? this.s.dvpSettlements.get(f.dvp_id) : null;
        if (f.resolution === 'AUTO' && st && IN_FLIGHT.includes(st.status)) {
          const owner = f.external_ref ? this.s.dvpExternalRefs.get(st.provider_id + '|' + f.external_ref) : null;
          if (f.action === 'APPLY_FINAL_EVIDENCE' && (!owner || owner.dvp_id === st.dvp_id)) { this.settleDvp(tx, st, f.external_ref, now, actor.user_id, 'RECONCILIATION_FINAL_EVIDENCE:' + runId); applied.push(f.finding_id); }
          else if (f.action === 'APPLY_DEFINITIVE_FAILURE') { this.releaseDvp(tx, st, now, 'FAILED', actor.user_id, 'RECONCILIATION_DEFINITIVE_FAILURE:' + runId); applied.push(f.finding_id); }
        } else if (f.resolution === 'HUMAN_APPROVAL') {
          // Version 4: a finding that two people already decided is not raised again. The decision stands, and the settlement
          // is not moved to RECONCILIATION_REQUIRED without an open exception to resolve it. (Found by the Phase IV TLA+ work.)
          const known = this.s.dvpExceptionByFinding.get(f.finding_id);
          if (v4 && known && this.s.dvpExceptions.get(known).status === 'RESOLVED') { decided.push(known); continue; }
          if (st) this.requireReconciliation(tx, st, now, actor.user_id, 'RECONCILIATION_EXCEPTION:' + runId);
          opened.push(this.openDvpException(tx, actor, now, f, 'RECONCILIATION'));
        }
      }
      const dvpIds = [...new Set(result.findings.map(f => f.dvp_id).filter(Boolean))].sort();
      tx.put(this.s.dvpReconciliations, runId, {run_id: runId, at_ms: now, by: actor.user_id, engine: result.engine, payment_statement_hash: hashObject(p.payment_statement),
        registry_statement_hash: hashObject(p.registry_statement), summary: result.summary, auto: result.auto, human: result.human, settlements_checked: result.settlements_checked,
        findings: result.findings.map(f => ({finding_id: f.finding_id, kind: f.kind, resolution: f.resolution, action: f.action, dvp_id: f.dvp_id, external_ref: f.external_ref, detail: f.detail})),
        auto_applied: applied, exceptions: [...new Set(opened)], ...(v4 ? {already_decided: [...new Set(decided)]} : {}), dvp_ids: dvpIds, journal_seq: this.commandSeq ?? null});
      return {subject: runId, run: structuredClone(this.s.dvpReconciliations.get(runId)), audit_summary: {auto: result.auto, human: result.human, applied: applied.length}};
    }},
  PROPOSE_SETTLEMENT_RESOLUTION: {roles: ['RISK_OFFICER'], schema: schema({exception_id: S.id('RCX'), outcome: choice('CONFIRM_SETTLED', 'CONFIRM_FAILED', 'REVERSE_SETTLEMENT', 'ACKNOWLEDGE'),
    evidence_reference: S.hex64, external_ref: externalRef, reason: choice(...RESOLUTION_REASONS)}, ['exception_id', 'outcome', 'evidence_reference', 'reason']),
    run(tx, actor, p, now) {
      const x = this.s.dvpExceptions.get(p.exception_id);
      ensure(x, 'RECONCILIATION_EXCEPTION_NOT_FOUND', 404);
      ensure(x.status === 'OPEN', 'RECONCILIATION_EXCEPTION_NOT_OPEN', 409);
      const st = x.dvp_id ? this.s.dvpSettlements.get(x.dvp_id) : null;
      if (p.outcome === 'CONFIRM_SETTLED') ensure(st && st.status === 'RECONCILIATION_REQUIRED' && p.external_ref, 'RESOLUTION_NOT_APPLICABLE', 409);
      if (p.outcome === 'CONFIRM_FAILED') ensure(st && st.status === 'RECONCILIATION_REQUIRED', 'RESOLUTION_NOT_APPLICABLE', 409);
      if (p.outcome === 'REVERSE_SETTLEMENT') ensure(st && st.status === 'SETTLED' && !st.corrections.length, 'RESOLUTION_NOT_APPLICABLE', 409);
      if (p.outcome === 'ACKNOWLEDGE') ensure(this.acknowledgeApplicable(x, st), 'RESOLUTION_NOT_APPLICABLE', 409);
      const proposal = {by: actor.user_id, at_ms: now, outcome: p.outcome, evidence_reference: p.evidence_reference, external_ref: p.external_ref ?? null, reason: p.reason};
      tx.update(this.s.dvpExceptions, x.exception_id, {status: 'PROPOSED', proposal, history: x.history.concat({action: 'PROPOSE', outcome: p.outcome, at_ms: now, by: actor.user_id, journal_seq: this.commandSeq ?? null})});
      return {subject: x.exception_id, exception: structuredClone(this.s.dvpExceptions.get(x.exception_id))};
    }},
  APPROVE_SETTLEMENT_RESOLUTION: {roles: ['RISK_OFFICER'], schema: schema({exception_id: S.id('RCX'), decision: choice('APPROVE', 'REJECT')}),
    run(tx, actor, p, now) {
      const x = this.s.dvpExceptions.get(p.exception_id);
      ensure(x, 'RECONCILIATION_EXCEPTION_NOT_FOUND', 404);
      ensure(x.status === 'PROPOSED' && x.proposal, 'RECONCILIATION_EXCEPTION_NOT_PROPOSED', 409);
      ensure(x.proposal.by !== actor.user_id, 'SECOND_PERSON_REQUIRED', 403);
      if (p.decision === 'REJECT') {
        tx.update(this.s.dvpExceptions, x.exception_id, {status: 'OPEN', proposal: null, history: x.history.concat({action: 'REJECT', at_ms: now, by: actor.user_id, journal_seq: this.commandSeq ?? null})});
        return {subject: x.exception_id, exception: structuredClone(this.s.dvpExceptions.get(x.exception_id))};
      }
      let st = x.dvp_id ? this.s.dvpSettlements.get(x.dvp_id) : null;
      const cause = 'TWO_PERSON_RESOLUTION:' + x.exception_id, o = x.proposal.outcome;
      // Execution version 4: an acknowledgement is checked again when it is approved, as the other outcomes are. Between the
      // proposal and the approval the other open exception of a settlement under review may have been resolved; approving the
      // acknowledgement then would leave the settlement under review with no open exception. Version 3 lines replay without
      // this check. (Found while writing formal/tla/DvPSettlement.tla.)
      if (o === 'ACKNOWLEDGE' && this.executionVersion >= 4) ensure(this.acknowledgeApplicable(x, st), 'RESOLUTION_NOT_APPLICABLE', 409);
      if (o === 'CONFIRM_SETTLED') { ensure(st.status === 'RECONCILIATION_REQUIRED', 'RESOLUTION_NOT_APPLICABLE', 409); st = this.settleDvp(tx, st, x.proposal.external_ref, now, actor.user_id, cause); }
      else if (o === 'CONFIRM_FAILED') { ensure(st.status === 'RECONCILIATION_REQUIRED', 'RESOLUTION_NOT_APPLICABLE', 409); st = this.releaseDvp(tx, st, now, 'FAILED', actor.user_id, cause); }
      else if (o === 'REVERSE_SETTLEMENT') {
        ensure(st.status === 'SETTLED' && !st.corrections.length, 'RESOLUTION_NOT_APPLICABLE', 409);
        const targets = this.s.ledger.entries.filter(e => e.kind === 'SETTLEMENT' && e.ref === st.dvp_id);
        const reversals = [];
        try { for (const e of targets) reversals.push(this.s.ledger.reverse(tx, e.id, {at: iso(now), ref: st.dvp_id, memo: 'dvp correction: reversal of entry ' + e.id + ' (' + x.exception_id + ')'}).id); }
        catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('REVERSAL_BLOCKED_BALANCE_MOVED_ON', 409); throw e; }
        // The reversal puts both legs back where the settlement took them from (the in-flight account); a release entry then returns
        // the payment to the buyer and the units to the seller. Nothing posted earlier is changed.
        const flight = inFlightAccount(st), at = iso(now), returns = [];
        for (const [instrument, owner] of [[st.currency, ACCOUNTS.available(st.buyer_tenant)], [assetInstrument(st), ACCOUNTS.available(st.seller_tenant)]]) {
          const amount = this.s.ledger.balance(flight, instrument);
          const entry = this.s.ledger.transfer(tx, {at, ref: st.dvp_id, memo: 'dvp correction: return after reversal (' + x.exception_id + ')', from: flight, to: owner, instrument, amount, kind: 'RELEASE'});
          if (entry) returns.push(entry.id);
        }
        // The settled record stays SETTLED (terminal); the correction is a new record that points at it.
        st = Object.assign({}, st, {corrections: st.corrections.concat({kind: 'REVERSAL', exception_id: x.exception_id, reversed_entries: targets.map(e => e.id), reversal_entries: reversals, return_entries: returns,
          reversed_fees_minor: st.fees.toString(), at_ms: now, approved_by: actor.user_id, proposed_by: x.proposal.by, evidence_reference: x.proposal.evidence_reference, journal_seq: this.commandSeq ?? null})});
        tx.put(this.s.dvpSettlements, st.dvp_id, st);
      }
      tx.update(this.s.dvpExceptions, x.exception_id, {status: 'RESOLVED', resolution: {outcome: o, approved_by: actor.user_id, proposed_by: x.proposal.by, at_ms: now, evidence_reference: x.proposal.evidence_reference},
        history: x.history.concat({action: 'APPROVE', outcome: o, at_ms: now, by: actor.user_id, journal_seq: this.commandSeq ?? null})});
      return {subject: x.exception_id, exception: structuredClone(this.s.dvpExceptions.get(x.exception_id)), settlement: st ? this.dvpView(st) : null};
    }}
};
export const DVP_COMMAND_NAMES = Object.freeze(Object.keys(DVP_COMMANDS));
