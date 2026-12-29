/**
 * NaFT Market — market service (composition root of the market engines).
 *
 * Every state change is a command executed inside one transaction: validation, ledger
 * postings, order-book changes, settlement, risk actions, audit entry, idempotency record
 * and journal line commit together or not at all. Commands are synchronous and executed
 * one at a time, so concurrent HTTP requests cannot interleave inside a command.
 *
 * Research sandbox: only synthetic assets, only simulated settlement units (SIM-USDC,
 * SIM-JPYC, SIM-JPY), no real value, no chain transaction, no certification.
 * P82 adds producer distribution and simulated payouts (distribution-service.mjs).
 * P83 adds node-level evidence control and evidence epochs (evidence-control-service.mjs).
 */
import {buildOrderIndexes, indexOrder, unindexClosedOrder, orderedIds} from './order-index.mjs';
import {Tx} from './transaction.mjs';
import {MemoryJournal, JOURNAL_GENESIS} from './journal.mjs';
import {encodeState, decodeState, stateHash, snapshotRefusal, SNAPSHOT_SCHEMA} from './snapshot.mjs';
import {MarketError, fail, ensure} from '../shared/errors.mjs';
import {hashObject, assertJsonSafe, sha256Hex} from '../shared/canonical.mjs';
import {makeId, isId} from '../shared/ids.mjs';
import {validate, S} from '../shared/schema.mjs';
import {CURRENCIES, SETTLEMENT_CURRENCIES, settlementCurrency, parseAmount, parseScaled, formatAmount, formatScaled, feeBps, notional} from '../shared/money.mjs';
import {AuditLog} from '../audit-engine/audit-log.mjs';
import {Ledger, ACCOUNTS} from '../ledger-engine/ledger.mjs';
import {newPricingState, prepareFx, preparePeg, pricingHealth, displayValues, feedView, PRICING_DEFAULTS} from '../pricing-engine/pricing.mjs';
import {tradability, CATEGORIES} from '../market-domain/asset-model.mjs';
import {REGISTER_ASSET_SCHEMA, buildAsset} from '../registry-engine/registry.mjs';
import {confirmMockRights, SYNTHETIC_REGISTRY} from '../../adapters/registry/synthetic-registry.mjs';
import {preparePin, verifyCompilerEnvelope, verifyBlueCarbonReceipt, graphReaches, redactedView} from '../evidence-gateway/gateway.mjs';
import {bookKey, newBook, sideList, insertionIndex, planMatch} from '../matching-engine/order-book.mjs';
import {createSettlementAdapter, assertMarketCanSettleWith, fillAmounts, buyReservation} from '../settlement-engine/settlement.mjs';
import {validateEventBody, sequenceDecision, resolveImpact} from '../risk-engine/risk.mjs';
import {distributionState, DISTRIBUTION_COUNTERS, distributionMethods, DISTRIBUTION_COMMANDS} from './distribution-service.mjs';
import {evidenceControlState, EVIDENCE_CONTROL_COUNTERS, evidenceControlMethods, EVIDENCE_CONTROL_COMMANDS} from './evidence-control-service.mjs';
import {institutionalState, institutionalMethods, institutionalCommands, institutionalCommandNames, commandSecurity} from './institutional-service.mjs';
import {exchangeState, EXCHANGE_COUNTERS, exchangeMethods, EXCHANGE_COMMANDS} from './exchange-service.mjs';
import {dvpState, DVP_COUNTERS, settlementMethods, DVP_COMMANDS, DVP_COMMAND_NAMES} from './settlement-service.mjs';
import {rightsState, RIGHTS_COUNTERS, rightsMethods, RIGHTS_COMMANDS, RIGHTS_COMMAND_NAMES, RIGHTS_V5_COMMANDS} from './rights-service.mjs';
import {trustState, trustMethods, TRUST_COMMANDS, TRUST_V5_COMMANDS} from './trust-service.mjs';
import {freeTextPersonalData} from '../shared/personal-data.mjs';

// AUDITOR (Phase IV) is read-only: no command lists it, so it can never change state; the API grants it read routes only.
export const ROLES = Object.freeze(['TRADER', 'SELLER', 'RISK_OFFICER', 'MARKET_ADMIN', 'INTERNAL_EVENT_SOURCE', 'COOP_ADMIN', 'PRODUCER', 'SYSTEM_CHECKPOINT', 'SYSTEM_MAINTENANCE', 'AUDITOR']);
/** The process itself, recording a checkpoint. No persona, session or HTTP route carries this role. */
export const CHECKPOINT_ACTOR = Object.freeze({user_id: 'system:checkpoint', tenant_id: 'SYSTEM', roles: Object.freeze(['SYSTEM_CHECKPOINT'])});
const MAINTENANCE_ACTOR = Object.freeze({user_id: 'system:maintenance', tenant_id: 'SYSTEM', roles: Object.freeze(['SYSTEM_MAINTENANCE'])});
/**
 * Execution rules recorded on each journal line. Replay applies the rules of the recorded version.
 *   1  original market (no line field).
 *   2  Phase III institutional rules (participants, policy, approvals, redacted rejections).
 *   3  Phase IV: version 2 plus the free-text personal-data guard, journal sequence numbers in settlement history
 *      and the DvP deadline sweep in maintenance.
 *   4  Phase IV: version 3 plus reconciliation rule set 2 (more than one external transfer for a settlement is never
 *      applied automatically) and no re-raising of a finding that two people already resolved. Every new institutional
 *      or DvP command is recorded as version 4.
 */
const JOURNAL_EXECUTION_VERSION = 4;
/**
 * Version 5 (PROJECT VERITAS, docs/adr/0005-fenced-execution-version.md): the fences on human decisions are required
 * (expected_epoch, expected_revision), a two-person approval is bound to the revision it was proposed on, and a held
 * settlement is not released while a linked credit is disputed. A market runs version 5 when its config says
 * fencing: 'REQUIRED' or its journal already has a version 5 line of an existing command; it never goes back to 4.
 * RECONCILE_CREDIT_REGISTRY_V2 always runs as version 5.
 */
const FENCED_EXECUTION_VERSION = 5;
/** Commands whose fence is optional under version 4 and required under version 5 (tests/integration/fenced-execution.test.mjs scans the schemas). */
export const V5_REQUIRED_FENCES = Object.freeze({DECIDE_REVERIFICATION: 'expected_epoch', RESOLVE_HELD_SETTLEMENT: 'expected_epoch',
  UPDATE_CREDIT_EVIDENCE: 'expected_revision', REQUEST_CREDIT_TRANSITION: 'expected_revision', DECIDE_CREDIT_TRANSITION: 'expected_revision'});
const EXECUTION_VERSIONS = Object.freeze([1, 2, 3, 4, 5]);
export const MARKET_DEFAULTS = Object.freeze({buyer_fee_bps: 30, seller_fee_bps: 30, quote_ttl_ms: PRICING_DEFAULTS.quote_ttl_ms, field_ref_key: 'nftm-sandbox-field-pseudonymisation', source_max_silence_ms: null,
  // The order book is an add-on: false refuses new BUY limit orders; listings, fixed-price purchase and RFQ continue.
  order_book_enabled: true});
const SANDBOX = 'Research sandbox. Synthetic assets and simulated settlement units only; no real value, no certified credit, no chain transaction.';

const ORDER_SCHEMA = {type: 'object', required: ['asset_id', 'side', 'currency', 'price', 'quantity'], properties: {
  asset_id: S.id('AST'), side: {type: 'string', enum: ['BUY', 'SELL']}, currency: {type: 'string', enum: SETTLEMENT_CURRENCIES},
  price: S.decimal(18), quantity: S.decimal(3), quote_id: S.id('QTE')}};
const QUOTE_SCHEMA = {type: 'object', required: ['asset_id', 'side', 'currency', 'quantity'], properties: {
  asset_id: S.id('AST'), side: {type: 'string', enum: ['BUY', 'SELL']}, currency: {type: 'string', enum: SETTLEMENT_CURRENCIES}, quantity: S.decimal(3), limit_price: S.decimal(18)}};

/**
 * State parts added after journaled checkpoints and snapshots existed (Carbon Exchange, Phase II).
 * A journal or snapshot written before them cannot hold data in them, so:
 *   - an empty later part (and a later counter still at 0) is left out of the checkpoint state hash,
 *     which keeps checkpoints recorded by the earlier version verifiable on replay;
 *   - a later part absent from a snapshot decodes as empty, which is exactly what it was.
 * A part that holds data is hashed like every other part. Any other missing part refuses the snapshot.
 */
const LATER_PARTS = Object.freeze(Object.keys({...exchangeState(), ...institutionalState(), ...dvpState(), ...rightsState(), ...trustState()}));
/** Commands that always run as execution version 5 and do not by themselves make the market fenced. */
const ALWAYS_V5_COMMANDS = Object.freeze([...RIGHTS_V5_COMMANDS, ...TRUST_V5_COMMANDS]);
const LATER_COUNTERS = Object.freeze(Object.keys({...EXCHANGE_COUNTERS, ...DVP_COUNTERS, ...RIGHTS_COUNTERS}));
function hashableState(s) {
  const out = Object.assign({}, s), counters = Object.assign({}, s.counters);
  for (const k of LATER_PARTS) if (out[k] instanceof Map && out[k].size === 0) delete out[k];
  for (const k of LATER_COUNTERS) if (counters[k] === 0) delete counters[k];
  out.counters = counters;
  return out;
}
/** Refusal code when an encoded snapshot lacks a state part or counter that is not a later one, else null. */
function stateShapeRefusal(encoded, fresh) {
  if (!encoded || typeof encoded !== 'object' || !encoded.counters || typeof encoded.counters !== 'object') return 'SNAPSHOT_STATE_SHAPE_MISMATCH';
  const missing = Object.keys(fresh).filter(k => !(k in encoded) && !LATER_PARTS.includes(k))
    .concat(Object.keys(fresh.counters).filter(k => !(k in encoded.counters) && !LATER_COUNTERS.includes(k)));
  return missing.length ? 'SNAPSHOT_STATE_SHAPE_MISMATCH' : null;
}
function withLaterParts(state, fresh) {
  for (const k of LATER_PARTS) if (!(k in state)) state[k] = fresh[k];
  for (const k of LATER_COUNTERS) if (!(k in state.counters)) state.counters[k] = fresh.counters[k];
  return state;
}
function plain(x) { return JSON.parse(JSON.stringify(x, (k, v) => typeof v === 'bigint' ? v.toString() : v)); }
function iso(ms) { return new Date(ms).toISOString(); }

export class MarketService {
  /**
   * @param options.clock        () => epoch ms (injected; replay uses recorded times)
   * @param options.journal      FileJournal | MemoryJournal
   * @param options.tenants      [{tenant_id, display_name}]
   * @param options.settlementMode only 'SIMULATED' can settle
   * @param options.methodologies methodology registry for credit quantification (default: config/methodologies); a replay needs the same packs
   */
  constructor({clock = () => Date.now(), journal = new MemoryJournal(), tenants = [], config = {}, settlementMode = 'SIMULATED', snapshots = null, methodologies = null} = {}) {
    this.clock = clock;
    this.methodologies = methodologies;
    this.config = Object.freeze(Object.assign({}, MARKET_DEFAULTS, config));
    this.settlement = assertMarketCanSettleWith(createSettlementAdapter(settlementMode));
    this.tenants = new Map(tenants.map(t => [t.tenant_id, Object.freeze(Object.assign({}, t))]));
    this.journal = journal;
    this.snapshots = snapshots;
    this.s = this.initialState();
    this.rebuildIndexes();
    this.replaying = false;
    this.executionVersion = 1;
    this.recovery = {mode: 'EMPTY', snapshot: null, replayed: 0, refused: []};
    const records = journal.read();
    this.fencingRequired = this.config.fencing === 'REQUIRED' || records.some(r => (r.execution_version ?? 1) >= FENCED_EXECUTION_VERSION && !ALWAYS_V5_COMMANDS.includes(r.command && r.command.type));
    if (records.length) this.recover(records);
    this.lastInstitutionalTime = records.findLast(r => (r.execution_version ?? 1) >= 2)?.at ?? 0;
  }
  rebuildIndexes() {
    this.orderIndexes = buildOrderIndexes(this.s.orders);
    this.rebuildRfqExpiryIndex();
    this.rebuildParticipantExpiryIndex();
    this.rebuildDvpIndex();
  }
  addOrder(tx, order) {
    if (this.executionVersion >= 2) {
      const p = this.participantFor({user_id: order.user_id, tenant_id: order.tenant});
      order.authority_revision = p.membership.revision;
    }
    tx.put(this.s.orders, order.order_id, order);
    indexOrder(this.orderIndexes, order, tx);
  }
  initialState() {
    return {
      counters: Object.assign({asset: 0, listing: 0, order: 0, trade: 0, settlement: 0, retirement: 0, quote: 0, reverification: 0, alert: 0, orderSeq: 0}, DISTRIBUTION_COUNTERS, EVIDENCE_CONTROL_COUNTERS, EXCHANGE_COUNTERS, DVP_COUNTERS, RIGHTS_COUNTERS),
      assets: new Map(), orders: new Map(), books: new Map(), trades: new Map(), settlements: new Map(), retirements: new Map(), quotes: new Map(),
      serialIndex: new Map(), claimIndex: new Map(),   // registry indexes: serial -> asset, claim key -> latest asset
      evidence: new Map(), pins: new Map(), alerts: new Map(), reverifications: new Map(), sources: new Map(), events: new Map(), idempotency: new Map(),
      market: {halted: false, halt_reason: null, halted_at_ms: null}, failure: Object.fromEntries(SETTLEMENT_CURRENCIES.map(c => [c, 0])),
      ledger: new Ledger(), audit: new AuditLog(), pricing: newPricingState(),
      ...distributionState(),
      ...evidenceControlState(),
      ...exchangeState(),
      ...institutionalState(),
      ...dvpState(),
      ...rightsState(),
      ...trustState()
    };
  }
  /**
   * Start from the newest snapshot that passes every check (see snapshot.mjs), then replay the
   * journal after it. A refused snapshot, or a tail that does not replay to the recorded results,
   * falls back to the next older snapshot and finally to a full replay from the first line.
   */
  recover(records) {
    const refused = [];
    for (const name of this.snapshots ? this.snapshots.list() : []) {
      let snap;
      try { snap = this.snapshots.read(name); } catch { refused.push({snapshot: name, code: 'SNAPSHOT_UNREADABLE'}); continue; }
      const code = snapshotRefusal(snap, records, JOURNAL_GENESIS);
      if (code) { refused.push({snapshot: name, code}); continue; }
      const fresh = this.initialState(), shape = stateShapeRefusal(snap.state, fresh);
      if (shape) { refused.push({snapshot: name, code: shape}); continue; }
      try {
        this.s = withLaterParts(decodeState(snap.state), fresh);
        this.rebuildIndexes();
        this.replay(records.slice(snap.journal_seq));
        this.recovery = {mode: 'SNAPSHOT', snapshot: name, snapshot_seq: snap.journal_seq, replayed: records.length - snap.journal_seq, refused};
        return;
      } catch (error) {
        if (!(error instanceof MarketError)) throw error;
        refused.push({snapshot: name, code: 'SNAPSHOT_TAIL_' + error.code.split(':')[0]});
        this.s = this.initialState();
        this.rebuildIndexes();
      }
    }
    this.replay(records);
    this.recovery = {mode: 'FULL_REPLAY', snapshot: null, replayed: records.length, refused};
  }
  /**
   * Record a checkpoint: the hash of the current state goes into the journal (RECORD_CHECKPOINT, which
   * re-checks the hash whenever it is replayed), and the encoded state is written to the snapshot store.
   * Returns the snapshot's metadata. Not available while replaying.
   */
  checkpoint() {
    ensure(!this.replaying, 'CHECKPOINT_DURING_REPLAY', 409);
    this.runMaintenance();
    const state = encodeState(hashableState(this.s)), hash = hashObject(state), seq = this.journal.count, head = this.journal.head;
    this.execute(CHECKPOINT_ACTOR, {type: 'RECORD_CHECKPOINT', payload: {state_hash: hash, after_seq: seq}, idempotency_key: 'checkpoint-' + String(seq + 1).padStart(10, '0')});
    const snap = {schema: SNAPSHOT_SCHEMA, journal_seq: seq, journal_head: head, state_hash: hash, state};
    const name = this.snapshots ? this.snapshots.write(snap) : null;
    return {snapshot: name, journal_seq: seq, journal_head: head, state_hash: hash, snapshot_value: this.snapshots ? undefined : snap};
  }

  // ---------------------------------------------------------------- command execution
  get institutionalEnabled() {
    return this.config.institutional === true || this.s.institutionalPolicyLog.size > 0 || this.s.organizations.size > 0;
  }
  runMaintenance(now = this.clock()) {
    if (this.replaying || (!this.institutionalEnabled && !this.s.dvpSettlements.size)) return null;
    const at = Math.max(now, this.lastInstitutionalTime);
    const due = this.hasExpiredRfqs(at) || this.participantExpiry.due(at) || this.dvpDeadlines.due(at);
    if (!due) return null;
    return this.execute(MAINTENANCE_ACTOR, {type: 'MAINTAIN_MARKET', payload: {},
      idempotency_key: 'market-maintenance-' + (this.journal.count + 1)}, {at});
  }
  execute(actor, command, {at, replayVersion, replaySeq} = {}) {
    this.assertActor(actor);
    if (!command || typeof command.type !== 'string' || !Object.hasOwn(COMMANDS, command.type)) fail('UNKNOWN_COMMAND', 400);
    const {type, idempotency_key: key, approval_id: approvalId} = command;
    if (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(key)) fail('IDEMPOTENCY_KEY_REQUIRED', 400);
    ensure(approvalId === undefined || (typeof approvalId === 'string' && /^SYN-APP-[A-Z0-9][A-Z0-9-]{0,63}$/.test(approvalId)), 'APPROVAL_ID_INVALID', 400);
    const version = this.replaying ? replayVersion
      : this.fencingRequired || ALWAYS_V5_COMMANDS.includes(type) ? FENCED_EXECUTION_VERSION
      : (this.institutionalEnabled || institutionalCommandNames.includes(type) || DVP_COMMAND_NAMES.includes(type) || RIGHTS_COMMAND_NAMES.includes(type) ? JOURNAL_EXECUTION_VERSION : 1);
    ensure(EXECUTION_VERSIONS.includes(version), 'JOURNAL_EXECUTION_VERSION_UNSUPPORTED', 500);
    // DvP commands exist only under version 3; a line that claims otherwise was not written by this market.
    if (this.replaying && DVP_COMMAND_NAMES.includes(type)) ensure(version >= 3, 'JOURNAL_EXECUTION_VERSION_UNSUPPORTED', 500);
    // Credit rights commands were added with version 4 (no new execution rule; see docs/adr/0003-credit-rights-execution-version.md).
    if (this.replaying && RIGHTS_COMMAND_NAMES.includes(type)) ensure(version >= 4, 'JOURNAL_EXECUTION_VERSION_UNSUPPORTED', 500);
    if (this.replaying && ALWAYS_V5_COMMANDS.includes(type)) ensure(version >= FENCED_EXECUTION_VERSION, 'JOURNAL_EXECUTION_VERSION_UNSUPPORTED', 500);
    const requestedAt = at === undefined ? this.clock() : at;
    ensure(Number.isSafeInteger(requestedAt) && requestedAt >= 0 && requestedAt <= 8640000000000000, 'COMMAND_TIME_INVALID', 400);
    const now = !this.replaying && version >= 2 ? Math.max(requestedAt, this.lastInstitutionalTime) : requestedAt;
    if (!this.replaying && type !== 'MAINTAIN_MARKET' && type !== 'RECORD_CHECKPOINT') this.runMaintenance(now);
    assertJsonSafe(command.payload === undefined ? {} : command.payload);
    const payload = command.payload === undefined ? {} : structuredClone(command.payload);
    const recorded = {type, payload, idempotency_key: key, ...(approvalId === undefined ? {} : {approval_id: approvalId})};
    const requestHash = hashObject(approvalId === undefined ? {type, payload} : {type, payload, approval_id: approvalId});
    const cacheKey = version === 1 ? actor.user_id + '|' + key : JSON.stringify([actor.tenant_id, actor.user_id, actor.roles.slice().sort(), key]);
    const spec = COMMANDS[type];
    const tx = new Tx(), previousVersion = this.executionVersion, previousSeq = this.commandSeq;
    let validated = false;
    this.executionVersion = version;
    // The journal line this command will occupy (accepted or rejected). Recorded in settlement history as a reference.
    this.commandSeq = version >= 3 ? (this.replaying ? replaySeq : this.journal.count + 1) : null;
    try {
      if (version >= 2 && !spec.roles.some(r => actor.roles.includes(r))) fail('ROLE_BLOCKED', 403);
      const cached = this.s.idempotency.get(cacheKey);
      if (cached) {
        if (cached.request_hash !== requestHash) fail('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST', 409);
        return {...structuredClone(cached.result), idempotent_replay: true};
      }
      if (!spec.roles.some(r => actor.roles.includes(r))) fail('ROLE_BLOCKED', 403);
      if (spec.schema) validate(spec.schema, payload, 'payload');
      if (spec.validate) spec.validate.call(this, payload);
      // Version 3: free text that looks like an e-mail address, a long number or a postal code is refused (and redacted).
      if (version >= 3 && spec.schema) {
        const draft = type === 'PROPOSE_INSTITUTIONAL_APPROVAL' && payload.command_payload !== undefined && COMMANDS[payload.command_type];
        if (freeTextPersonalData(spec.schema, payload) || (draft && freeTextPersonalData(draft.schema, payload.command_payload, 'payload.command_payload'))) fail('PERSONAL_DATA_REFUSED', 400);
      }
      validated = true;
      if (version >= 2) this.checkInstitutionalCommand(tx, actor, type, payload, key, approvalId, now);
      const result = plain(spec.run.call(this, tx, actor, payload, now));
      this.s.audit.append(tx, {at: iso(now), actor: actor.user_id, action: type, subject: result && result.subject || null,
        payload: {tenant: actor.tenant_id, request_hash: requestHash, result_hash: hashObject(result), summary: result && result.audit_summary || null}});
      tx.put(this.s.idempotency, cacheKey, {request_hash: requestHash, result});
      if (!this.replaying) this.appendCommand(version, now, actor, {command: recorded, result_hash: hashObject(result)});
      tx.commit();
      return structuredClone(result);
    } catch (error) {
      tx.rollback();
      if (!(error instanceof MarketError) || /^JOURNAL_/.test(error.code) || error.code === 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST') throw error;
      // A failed validation or role check must not retain unknown fields or their names.
      const redacted = version >= 2 && !validated;
      const publicError = redacted && error.code.startsWith('INVALID_INPUT:') ? new MarketError('INSTITUTIONAL_INPUT_INVALID', 400) : error;
      this.recordRejection(actor, recorded, requestHash, publicError, now, version, redacted);
      if (['TRANSACTION_RISK_HUMAN_REVIEW', 'TRANSACTION_RISK_BLOCK'].includes(error.code)) throw new MarketError(error.code, error.status);
      throw publicError;
    } finally {
      this.executionVersion = previousVersion;
      this.commandSeq = previousSeq;
    }
  }
  validateApprovalPayload(type, payload) {
    validate(COMMANDS[type].schema, payload, 'payload.command_payload');
  }
  appendCommand(version, now, actor, fields) {
    this.journal.append({at: now, actor: this.journalActor(actor), ...(version >= 2 ? {execution_version: version} : {}), ...fields});
    if (version >= 2) this.lastInstitutionalTime = now;
  }
  recordRejection(actor, command, requestHash, error, now, version, redacted) {
    const tx = new Tx();
    try {
      this.s.audit.append(tx, {at: iso(now), actor: actor.user_id, action: 'REJECTED:' + command.type, subject: null,
        payload: {tenant: actor.tenant_id, request_hash: requestHash, code: error.code}});
      if (version >= 2) this.recordInstitutionalRiskRejection(tx, actor, error, now);
      if (!this.replaying) {
        const fields = redacted ? {command: {type: command.type}, request_hash: requestHash, redacted: true} : {command};
        this.appendCommand(version, now, actor, {...fields, rejected: error.code});
      }
      tx.commit();
    } catch (e) { tx.rollback(); throw e; }
  }
  journalActor(actor) { return {user_id: actor.user_id, tenant_id: actor.tenant_id, roles: actor.roles.slice().sort()}; }
  /** Version 5: a fence that version 4 allowed to be omitted must be present (428 Precondition Required). */
  requireFence(name, value) { if (this.executionVersion >= FENCED_EXECUTION_VERSION) ensure(value !== undefined, 'FENCE_REQUIRED:' + name, 428); }
  /** Whether new commands of this market run as version 5 (config fencing: 'REQUIRED', or a version 5 line in the journal). */
  fencingStatus() { return {required: this.fencingRequired, version: this.fencingRequired ? FENCED_EXECUTION_VERSION : JOURNAL_EXECUTION_VERSION, source: this.config.fencing === 'REQUIRED' ? 'CONFIG' : this.fencingRequired ? 'JOURNAL' : 'NOT_REQUIRED'}; }
  assertActor(actor) {
    ensure(actor && typeof actor.user_id === 'string' && typeof actor.tenant_id === 'string' && Array.isArray(actor.roles) && actor.roles.every(r => ROLES.includes(r)), 'UNAUTHENTICATED', 401);
    if (actor.roles.includes('SYSTEM_CHECKPOINT')) ensure(actor.user_id === CHECKPOINT_ACTOR.user_id && actor.tenant_id === 'SYSTEM' && actor.roles.length === 1, 'UNAUTHENTICATED', 401);
    else if (actor.roles.includes('SYSTEM_MAINTENANCE')) ensure(actor.user_id === MAINTENANCE_ACTOR.user_id && actor.tenant_id === 'SYSTEM' && actor.roles.length === 1, 'UNAUTHENTICATED', 401);
    else if (!actor.roles.includes('INTERNAL_EVENT_SOURCE')) ensure(this.tenants.has(actor.tenant_id), 'UNKNOWN_TENANT', 403);
  }
  /** Replay the execution rules recorded on each line, including the Phase II prefix. */
  replay(records) {
    this.replaying = true;
    try {
      for (const r of records) {
        const version = r.execution_version ?? 1;
        if (r.redacted) {
          ensure(version >= 2 && Object.hasOwn(COMMANDS, r.command.type)
            && (['ROLE_BLOCKED', 'INSTITUTIONAL_INPUT_INVALID'].includes(r.rejected) || (version >= 3 && r.rejected === 'PERSONAL_DATA_REFUSED'))
            && /^[0-9a-f]{64}$/.test(r.request_hash), 'JOURNAL_REJECTION_INVALID', 500);
          this.assertActor(r.actor);
          this.recordRejection(r.actor, r.command, r.request_hash, new MarketError(r.rejected), r.at, version, true);
          continue;
        }
        let outcome;
        try { outcome = {result_hash: hashObject(this.execute(r.actor, r.command, {at: r.at, replayVersion: version, replaySeq: r.seq}))}; }
        catch (error) { if (!(error instanceof MarketError) || /^JOURNAL_/.test(error.code)) throw error; outcome = {rejected: error.code}; }
        if (r.rejected ? outcome.rejected !== r.rejected : outcome.result_hash !== r.result_hash) fail('JOURNAL_REPLAY_DIVERGED:' + r.seq, 500);
      }
    } finally { this.replaying = false; }
  }
  next(tx, counter) { tx.setVar(this.s.counters, counter, this.s.counters[counter] + 1); return this.s.counters[counter]; }

  // ---------------------------------------------------------------- helpers
  evidenceFor(asset) {
    const r = this.s.evidence.get(asset.evidence.package_hash);
    if (!r) return null;
    const eligible = r.kind === 'NAFT_BLUECARBON_RECEIPT' ? r.eligible_claims.includes(asset.evidence.research_claim_id) : r.eligible;
    return {status: r.status, eligible};
  }
  sourceSilent(asset, now) {
    if (!this.config.source_max_silence_ms) return false;
    const record = this.s.evidence.get(asset.evidence.package_hash), src = record && this.s.sources.get('naft-core:' + record.source_repository);
    return !src || now - src.last_contact_ms > this.config.source_max_silence_ms;
  }
  tradabilityOf(asset, now) {
    const t = tradability(asset, {nowMs: now, marketHalted: this.s.market.halted, evidence: this.evidenceFor(asset)});
    if (this.sourceSilent(asset, now)) { t.tradable = false; t.reasons.push('EVIDENCE_SOURCE_SILENT'); }
    return t;
  }
  getAssetOr404(id) { const a = isId('asset_id', id) && this.s.assets.get(id); if (!a) fail('ASSET_NOT_FOUND', 404); return a; }
  book(tx, assetId, code) {
    const k = bookKey(assetId, code);
    if (!this.s.books.has(k)) tx.put(this.s.books, k, newBook(assetId, code));
    return this.s.books.get(k);
  }
  instrumentOf(asset) { return 'ASSET:' + asset.asset_id; }
  alert(tx, now, fields) {
    const id = makeId('alert_id', this.next(tx, 'alert'));
    tx.put(this.s.alerts, id, Object.assign({alert_id: id, created_at: iso(now), status: 'OPEN'}, fields));
    return id;
  }

  // ---------------------------------------------------------------- ordering and matching
  placeOrder(tx, actor, p, now) {
    ensure(!this.s.market.halted, 'MARKET_HALTED', 409);
    if (p.side === 'BUY') ensure(this.config.order_book_enabled, 'ORDER_BOOK_DISABLED', 409);
    const asset = this.getAssetOr404(p.asset_id), cur = settlementCurrency(p.currency);
    const t = this.tradabilityOf(asset, now);
    if (!t.tradable) fail('ASSET_NOT_TRADABLE', 409, t.reasons);
    const health = pricingHealth(this.s.pricing, p.currency, now, PRICING_DEFAULTS);
    if (health.status !== 'OK') fail('PRICING_HALTED', 409, health.reasons);
    const price = parseAmount(p.price, p.currency), qty = parseScaled(p.quantity, asset.quantity_decimals, 'INVALID_QUANTITY');
    ensure(price > 0n && qty > 0n, 'INVALID_PRICE_OR_QUANTITY', 400);
    if (!asset.divisible) ensure(qty === BigInt(asset.quantity_total) - BigInt(asset.retired_quantity), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY', 409);
    if (p.quote_id) {
      const q = this.s.quotes.get(p.quote_id);
      ensure(q && q.user_id === actor.user_id, 'QUOTE_NOT_FOUND', 404);
      ensure(now <= q.expires_at_ms, 'QUOTE_EXPIRED', 409);
      ensure(q.asset_id === p.asset_id && q.side === p.side && q.currency === p.currency && q.quantity === p.quantity, 'QUOTE_MISMATCH', 409);
      // Fence: a quote taken before the asset's eligibility basis changed is not honoured, even if still unexpired.
      ensure(q.asset_epoch === undefined || q.asset_epoch === this.epochOf(asset.asset_id), 'QUOTE_STALE_EPOCH', 409);
    }
    const id = makeId('order_id', this.next(tx, 'order')), seq = this.next(tx, 'orderSeq'), tenant = actor.tenant_id;
    let reserved;
    if (p.side === 'SELL') {
      reserved = qty;
      try { this.s.ledger.transfer(tx, {at: iso(now), ref: id, memo: 'reserve asset for sell order', from: ACCOUNTS.available(tenant), to: ACCOUNTS.reserved(tenant), instrument: this.instrumentOf(asset), amount: qty}); }
      catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_ASSET_BALANCE', 409); throw e; }
    } else {
      reserved = buyReservation(price, qty, asset.quantity_decimals, this.config.buyer_fee_bps);
      try { this.s.ledger.transfer(tx, {at: iso(now), ref: id, memo: 'reserve funds for buy order', from: ACCOUNTS.available(tenant), to: ACCOUNTS.reserved(tenant), instrument: p.currency, amount: reserved}); }
      catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_FUNDS', 409); throw e; }
    }
    const listing = p.side === 'SELL' ? makeId('listing_id', this.next(tx, 'listing')) : null;
    const order = {order_id: id, listing_id: listing, asset_id: asset.asset_id, currency: p.currency, side: p.side, price, quantity: qty, remaining: qty, tenant, user_id: actor.user_id,
      seq, status: 'OPEN', cancel_reason: null, created_at_ms: now, reserved, spent: 0n, cum_notional: 0n, fees_charged: 0n, trade_ids: [], asset_epoch: this.epochOf(asset.asset_id)};
    this.addOrder(tx, order);
    const book = this.book(tx, asset.asset_id, p.currency);
    if (this.executionVersion >= 2) {
      const opposite = sideList(book, p.side === 'BUY' ? 'SELL' : 'BUY');
      for (const entry of opposite.slice()) {
        if (p.side === 'BUY' ? entry.price > price : entry.price < price) break;
        if (!this.institutionalOrderAllowed(this.s.orders.get(entry.order_id), now)) {
          this.closeOrder(tx, entry.order_id, 'CANCELLED', 'PARTICIPANT_AUTHORITY_CHANGED', now);
        }
      }
    }
    const plan = planMatch({side: p.side, price, remaining: qty, tenant}, book, oid => this.s.orders.get(oid), asset.divisible);
    const trades = [];
    for (const fill of plan.fills) trades.push(this.applyFill(tx, asset, id, fill, now));
    let current = this.s.orders.get(id);
    if (plan.self_trade_prevented && current.remaining > 0n) { this.closeOrder(tx, id, 'CANCELLED', 'SELF_TRADE_PREVENTED', now); }
    else if (current.remaining > 0n) {
      const list = sideList(book, p.side), entry = {order_id: id, price, seq};
      tx.insertAt(list, insertionIndex(list, p.side, entry), entry);
    }
    current = this.s.orders.get(id);
    return {subject: id, order: this.orderView(current), trades, self_trade_prevented: plan.self_trade_prevented, sandbox: SANDBOX,
      audit_summary: {asset_id: asset.asset_id, side: p.side, currency: p.currency, fills: trades.length}};
  }
  applyFill(tx, asset, takerId, fill, now) {
    const taker = this.s.orders.get(takerId), maker = this.s.orders.get(fill.maker_order_id);
    const buy = taker.side === 'BUY' ? taker : maker, sell = taker.side === 'SELL' ? taker : maker;
    if (this.executionVersion >= 2) this.assertInstitutionalFill(tx, buy, sell, asset, fill, now);
    const amounts = fillAmounts({price: fill.price, quantity: fill.quantity, quantityDecimals: asset.quantity_decimals, buyerFeeBps: this.config.buyer_fee_bps, sellerFeeBps: this.config.seller_fee_bps,
      buyerCumNotional: buy.cum_notional, buyerFeesCharged: buy.fees_charged, sellerCumNotional: sell.cum_notional, sellerFeesCharged: sell.fees_charged});
    if (buy.spent + amounts.buyer_pays > buy.reserved) fail('INTERNAL_RESERVATION_SHORTFALL', 500);
    const tradeId = makeId('trade_id', this.next(tx, 'trade')), stlId = makeId('settlement_id', this.next(tx, 'settlement')), at = iso(now);
    // Move both legs into a per-settlement clearing account (delivery versus payment).
    this.s.ledger.transfer(tx, {at, ref: stlId, memo: 'buyer funds to clearing', from: ACCOUNTS.reserved(buy.tenant), to: ACCOUNTS.clearing(stlId), instrument: buy.currency, amount: amounts.buyer_pays});
    this.s.ledger.transfer(tx, {at, ref: stlId, memo: 'seller asset to clearing', from: ACCOUNTS.reserved(sell.tenant), to: ACCOUNTS.clearing(stlId), instrument: this.instrumentOf(asset), amount: fill.quantity});
    for (const [o, n, f] of [[buy, amounts.notional, amounts.buyer_fee], [sell, amounts.notional, amounts.seller_fee]]) {
      const remaining = o.remaining - fill.quantity;
      tx.update(this.s.orders, o.order_id, {remaining, cum_notional: o.cum_notional + n, fees_charged: o.fees_charged + f,
        spent: o.side === 'BUY' ? o.spent + amounts.buyer_pays : o.spent + fill.quantity, status: remaining === 0n ? o.status : 'PARTIALLY_FILLED', trade_ids: o.trade_ids.concat([tradeId])});
    }
    const trade = {trade_id: tradeId, settlement_id: stlId, asset_id: asset.asset_id, currency: buy.currency, price: fill.price, quantity: fill.quantity, notional: amounts.notional,
      buy_order_id: buy.order_id, sell_order_id: sell.order_id, buyer_tenant: buy.tenant, seller_tenant: sell.tenant, aggressor: taker.side, executed_at_ms: now,
      evidence_package_hash: asset.evidence.package_hash, price_kind: 'MARKET_TRADE_SANDBOX'};
    tx.put(this.s.trades, tradeId, trade);
    tx.put(this.s.settlements, stlId, {settlement_id: stlId, trade_id: tradeId, asset_id: asset.asset_id, currency: buy.currency, mode: this.settlement.mode,
      buyer_tenant: buy.tenant, seller_tenant: sell.tenant, buyer_pays: amounts.buyer_pays, seller_receives: amounts.seller_receives, fees: amounts.buyer_fee + amounts.seller_fee, quantity: fill.quantity,
      status: 'PENDING', attempts: [], created_at_ms: now, settled_at_ms: null, asset_epoch: this.epochOf(asset.asset_id)});
    // Maker fully filled: leave the book and release unused reservation.
    for (const o of [this.s.orders.get(buy.order_id), this.s.orders.get(sell.order_id)]) if (o.remaining === 0n) this.closeOrder(tx, o.order_id, 'FILLED', null, now);
    this.attemptSettlement(tx, stlId, now);
    return this.tradeView(this.s.trades.get(tradeId), true);
  }
  /** Close an order (FILLED or CANCELLED): remove from the book and release what it still reserves. */
  closeOrder(tx, orderId, status, reason, now) {
    const o = this.s.orders.get(orderId), book = this.s.books.get(bookKey(o.asset_id, o.currency));
    if (book) { const list = sideList(book, o.side), i = list.findIndex(e => e.order_id === orderId); if (i >= 0) tx.removeAt(list, i); }
    const unused = o.reserved - o.spent;
    if (unused > 0n) this.s.ledger.transfer(tx, {at: iso(now), ref: orderId, memo: 'release unused reservation', from: ACCOUNTS.reserved(o.tenant), to: ACCOUNTS.available(o.tenant),
      instrument: o.side === 'BUY' ? o.currency : 'ASSET:' + o.asset_id, amount: unused});
    unindexClosedOrder(this.orderIndexes, o, tx);
    tx.update(this.s.orders, orderId, {status, cancel_reason: reason, spent: o.reserved, closed_at_ms: now});
  }
  attemptSettlement(tx, stlId, now) {
    const st = this.s.settlements.get(stlId), asset = this.s.assets.get(st.asset_id);
    const health = pricingHealth(this.s.pricing, st.currency, now, PRICING_DEFAULTS);
    // Delivery completes only while every asset-level condition still holds (evidence current and
    // eligible, rights confirmed and unexpired, registry issued, no risk flag, source not silent).
    const blocking = this.tradabilityOf(asset, now).reasons.filter(r => r !== 'MARKET_HALTED');
    let outcome;
    if (asset.market_status === 'SUSPENDED' || asset.market_status === 'DELISTED') outcome = {status: 'ON_HOLD', reason: 'ASSET_SUSPENDED'};
    else if (st.asset_epoch !== undefined && st.asset_epoch !== this.epochOf(st.asset_id)) {
      // Fence: matched under an earlier eligibility basis; only a recorded risk decision re-stamps it.
      outcome = {status: 'ON_HOLD', reason: 'EVIDENCE_EPOCH_CHANGED'};
      this.alert(tx, now, {kind: 'SETTLEMENT_HELD', severity: 'MEDIUM', settlement_id: stlId, trade_id: st.trade_id, asset_id: st.asset_id, reasons: ['EVIDENCE_EPOCH_CHANGED'],
        message: 'Settlement held: the asset eligibility basis changed after the match. Release after review, or unwind.'});
    }
    else if (blocking.length) {
      outcome = {status: 'ON_HOLD', reason: 'ASSET_NOT_SETTLEABLE:' + blocking.join('+')};
      this.alert(tx, now, {kind: 'SETTLEMENT_HELD', severity: 'MEDIUM', settlement_id: stlId, trade_id: st.trade_id, asset_id: st.asset_id, reasons: blocking,
        message: 'Settlement held: asset conditions no longer hold. Release after they are restored, or unwind.'});
    }
    else if (this.executionVersion >= 2 && !this.institutionalSettlementAllowed(st, now)) outcome = {status: 'ON_HOLD', reason: 'PARTICIPANT_NOT_SETTLEABLE'};
    else if (this.s.market.halted) outcome = {status: 'FAILED_RETRYABLE', reason: 'MARKET_HALTED'};
    else if (health.status !== 'OK') outcome = {status: 'FAILED_RETRYABLE', reason: 'PRICING_HALTED:' + health.reasons.join('+')};
    else {
      outcome = this.settlement.attempt({failureInjection: this.s.failure[st.currency]});
      if (outcome.status === 'FAILED_RETRYABLE') tx.setVar(this.s.failure, st.currency, this.s.failure[st.currency] - 1);
    }
    const attempts = st.attempts.concat([{at: iso(now), status: outcome.status, reason: outcome.reason || null}]);
    if (outcome.status === 'SETTLED') {
      const at = iso(now), clearing = ACCOUNTS.clearing(stlId);
      this.s.ledger.post(tx, {at, ref: stlId, memo: 'simulated settlement: payment leg', postings: [
        {account: clearing, instrument: st.currency, amount: -st.buyer_pays},
        {account: ACCOUNTS.available(st.seller_tenant), instrument: st.currency, amount: st.seller_receives},
        ...(st.fees > 0n ? [{account: ACCOUNTS.fees, instrument: st.currency, amount: st.fees}] : [])]});
      this.s.ledger.transfer(tx, {at, ref: stlId, memo: 'simulated settlement: delivery leg', from: clearing, to: ACCOUNTS.available(st.buyer_tenant), instrument: 'ASSET:' + st.asset_id, amount: st.quantity});
      tx.update(this.s.settlements, stlId, {status: 'SETTLED', attempts, settled_at_ms: now});
      this.autoDistribute(tx, stlId, now);              // P82: same transaction, only for the policy's cooperative as seller
    } else tx.update(this.s.settlements, stlId, {status: outcome.status, attempts});
    return this.s.settlements.get(stlId);
  }
  unwindSettlement(tx, stlId, now, reason) {
    const st = this.s.settlements.get(stlId), at = iso(now), clearing = ACCOUNTS.clearing(stlId);
    this.s.ledger.transfer(tx, {at, ref: stlId, memo: 'unwind: return buyer funds', from: clearing, to: ACCOUNTS.available(st.buyer_tenant), instrument: st.currency, amount: st.buyer_pays});
    this.s.ledger.transfer(tx, {at, ref: stlId, memo: 'unwind: return seller asset', from: clearing, to: ACCOUNTS.available(st.seller_tenant), instrument: 'ASSET:' + st.asset_id, amount: st.quantity});
    tx.update(this.s.settlements, stlId, {status: 'UNWOUND', attempts: st.attempts.concat([{at, status: 'UNWOUND', reason}])});
  }

  // ---------------------------------------------------------------- evidence
  importEvidence(tx, actor, p, now) {
    let report;
    if (p.kind === 'NAFT_COMPILER_PACKAGE') {
      ensure(p.envelope && typeof p.envelope === 'object', 'ENVELOPE_REQUIRED', 400);
      const pin = this.s.pins.get(p.envelope.package_hash);
      report = verifyCompilerEnvelope(p.envelope, {pin, source_repository: p.source_repository, source_commit: p.source_commit});
    } else if (p.kind === 'NAFT_BLUECARBON_RECEIPT') {
      ensure(p.receipt && typeof p.receipt === 'object', 'RECEIPT_REQUIRED', 400);
      report = verifyBlueCarbonReceipt(p.receipt, this.s.pins.get(p.receipt.receipt_hash));
    } else fail('UNKNOWN_EVIDENCE_KIND', 400);
    if (!report.ok) fail('EVIDENCE_VERIFICATION_FAILED', 422, report.failures);
    const r = report.record;
    ensure(!this.s.evidence.has(r.package_hash), 'EVIDENCE_ALREADY_IMPORTED', 409);
    let lineageRoot = r.package_hash;
    if (r.supersedes) {
      const prev = this.s.evidence.get(r.supersedes);
      ensure(prev, 'PREDECESSOR_PACKAGE_NOT_IMPORTED', 409);
      ensure(prev.claim_ids[0] === r.claim_ids[0], 'SUCCESSOR_CLAIM_MISMATCH', 409);
      ensure(!prev.superseded_by, 'PREDECESSOR_ALREADY_SUPERSEDED', 409);
      lineageRoot = prev.lineage_root;
      tx.update(this.s.evidence, prev.package_hash, {superseded_by: r.package_hash, status: prev.status === 'REVOKED' ? 'REVOKED' : 'SUPERSEDED'});
    }
    const fieldId = p.kind === 'NAFT_COMPILER_PACKAGE' && p.envelope.document.field_identity ? p.envelope.document.field_identity.id : null;
    const record = Object.assign({}, r, {status: 'CURRENT', superseded_by: null, lineage_root: lineageRoot, imported_by: actor.tenant_id, imported_at: iso(now),
      field_ref: typeof fieldId === 'string' ? 'FLDREF-' + sha256Hex(this.config.field_ref_key + ':' + fieldId).slice(0, 16) : null});
    tx.put(this.s.evidence, r.package_hash, record);
    const progressed = r.supersedes ? this.progressAllReverifications(tx, now) : [];
    return {subject: r.package_hash, evidence: redactedView(record, this.config.field_ref_key), checks: report.checks, progressed_reverifications: progressed,
      audit_summary: {kind: r.kind, package_hash: r.package_hash, supersedes: r.supersedes}};
  }

  // ---------------------------------------------------------------- risk
  ingestImpactEvent(tx, actor, p, now) {
    const body = validateEventBody(p.body);
    const known = this.s.events.get(body.event_id);
    if (known) return {subject: body.event_id, status: 'DUPLICATE_EVENT_IGNORED', original: known.summary, audit_summary: {duplicate: true}};
    const sourceState = this.s.sources.get(body.source), decision = sequenceDecision(sourceState, body.sequence);
    if (decision.kind === 'REPLAYED_SEQUENCE') fail('EVENT_SEQUENCE_CONFLICT', 409);
    tx.put(this.s.sources, body.source, Object.assign({}, decision.next_state, {last_contact_ms: now, last_event_id: body.event_id}));
    const repo = body.source.replace(/^naft-core:/, ''), fromSource = r => r.source_repository === repo;
    const activeAssets = () => [...this.s.assets.values()].filter(a => a.market_status !== 'DELISTED');
    const lookups = {
      assetsByClaim: (claim, packageHash) => activeAssets().filter(a => a.evidence.research_claim_id === claim && (!packageHash || this.packageInLineage(a.evidence.package_hash, packageHash))),
      assetsByPackage: hash => activeAssets().filter(a => this.packageInLineage(a.evidence.package_hash, hash)),
      currentPackages: () => [...this.s.evidence.values()].filter(r => r.status !== 'SUPERSEDED' && fromSource(r)),
      graphReaches, asset: id => this.s.assets.get(id) || null, assetBySerial: serial => activeAssets().find(a => a.registry.registry_serial === serial) || null
    };
    const impact = resolveImpact(body, lookups), affected = new Map(impact.affected.map(a => [a.asset_id, a]));
    let safeMode = null;
    if (decision.kind === 'AHEAD_GAP') safeMode = 'EVENT_SEQUENCE_GAP';
    else if (impact.unknown_scope) safeMode = 'UNKNOWN_IMPACT_SCOPE';
    if (safeMode) {
      for (const a of activeAssets()) {
        const rec = this.s.evidence.get(a.evidence.package_hash);
        if (rec && fromSource(rec) && !affected.has(a.asset_id)) affected.set(a.asset_id, {asset_id: a.asset_id, classification: 'SEMANTIC_CHANGE', requires_human: true, successor_package_hash: null, target_methodology_key: null, safe_mode: safeMode});
      }
    }
    for (const m of impact.packages_to_mark) {
      const rec = this.s.evidence.get(m.package_hash);
      if (!rec) continue;
      if (m.status === 'REVOKED') tx.update(this.s.evidence, m.package_hash, {status: 'REVOKED', revocation: {event_id: body.event_id, at: iso(now)}});
      else if (rec.status === 'CURRENT') tx.update(this.s.evidence, m.package_hash, {status: 'STALE', stale_by_event: body.event_id});
    }
    const summary = {event_id: body.event_id, type: body.type, sequence_delivery: decision.kind, safe_mode: safeMode, affected_assets: [], cancelled_orders: [], held_settlements: [], risk_notices: [], reverification_requests: [], frozen_distributions: [], notes: impact.notes};
    for (const a of [...affected.values()].sort((x, y) => x.asset_id < y.asset_id ? -1 : 1)) this.suspendAsset(tx, a, body, now, summary, decision);
    const alertId = this.alert(tx, now, {kind: 'IMPACT_EVENT', severity: safeMode ? 'HIGH' : summary.affected_assets.length ? 'MEDIUM' : 'INFO', event_id: body.event_id, event_type: body.type,
      message: body.reason, affected_assets: summary.affected_assets.slice(), safe_mode: safeMode});
    summary.alert_id = alertId;
    tx.put(this.s.events, body.event_id, {event_id: body.event_id, source: body.source, sequence: body.sequence, type: body.type, received_at: iso(now), summary});
    summary.progressed_reverifications = this.progressAllReverifications(tx, now);
    return Object.assign({subject: body.event_id, status: 'APPLIED'}, summary, {audit_summary: {type: body.type, affected: summary.affected_assets.length, safe_mode: safeMode}});
  }
  packageInLineage(currentHash, hash) {
    // True when `hash` is the current package or one of its predecessors.
    let cursor = this.s.evidence.get(currentHash), guard = 0;
    while (cursor && guard++ < 1000) { if (cursor.package_hash === hash) return true; cursor = cursor.supersedes ? this.s.evidence.get(cursor.supersedes) : null; }
    return currentHash === hash;
  }
  suspendAsset(tx, entry, body, now, summary, decision) {
    const asset = this.s.assets.get(entry.asset_id);
    const reason = Object.assign({event_id: body.event_id, event_type: body.type, classification: entry.classification, safe_mode: entry.safe_mode || null, at: iso(now)}, entry.control_reasons ? {control_reasons: entry.control_reasons} : {});
    const patch = {market_status: asset.market_status === 'DELISTED' ? 'DELISTED' : 'SUSPENDED', suspension: {since: asset.suspension ? asset.suspension.since : iso(now), reasons: (asset.suspension ? asset.suspension.reasons : []).concat([reason])}};
    if (body.type === 'REGISTRY_STATUS_CHANGED' && body.subject.new_registry_status) patch.registry_issuance_status = body.subject.new_registry_status;
    if (body.type === 'OWNERSHIP_VERIFICATION_EXPIRED') patch.legal_rights_status = 'RIGHTS_EXPIRED';
    tx.update(this.s.assets, asset.asset_id, patch);
    summary.affected_assets.push(asset.asset_id);
    for (const id of orderedIds(this.orderIndexes.byAsset.get(asset.asset_id))) {
      this.closeOrder(tx, id, 'CANCELLED', 'ASSET_SUSPENDED:' + body.event_id, now);
      summary.cancelled_orders.push(id);
    }
    // Firm RFQ quotes on the asset lapse with their (just cancelled) reservations; the RFQ itself stays open.
    this.lapseRfqResponsesForAsset(tx, asset.asset_id, 'ASSET_SUSPENDED:' + body.event_id, now);
    for (const st of [...this.s.settlements.values()]) {
      if (st.asset_id !== asset.asset_id) continue;
      if (st.status === 'PENDING' || st.status === 'FAILED_RETRYABLE') { tx.update(this.s.settlements, st.settlement_id, {status: 'ON_HOLD', attempts: st.attempts.concat([{at: iso(now), status: 'ON_HOLD', reason: 'ASSET_SUSPENDED:' + body.event_id}])}); summary.held_settlements.push(st.settlement_id); }
      else if (st.status === 'SETTLED') {
        // Settled history is never changed: attach a risk notice instead.
        summary.risk_notices.push(this.alert(tx, now, {kind: 'SETTLED_TRADE_RISK_NOTICE', severity: 'MEDIUM', event_id: body.event_id, trade_id: st.trade_id, settlement_id: st.settlement_id,
          asset_id: asset.asset_id, message: 'Evidence behind a settled sandbox trade changed. The trade record is unchanged; investigation and correction history only.'}));
      }
    }
    // P82: unpaid producer allocations of this asset are frozen; other assets' distributions continue.
    const frozen = this.freezeAssetDistributions(tx, asset.asset_id, {event_id: body.event_id, event_type: body.type}, now);
    if (frozen.allocations || frozen.runs || frozen.payouts_in_flight.length) summary.frozen_distributions.push(frozen);
    const preconditions = [];
    if (entry.successor_package_hash || ['METHODOLOGY_CHANGED', 'EVIDENCE_REVOKED', 'EVIDENCE_UPDATED', 'PACKAGE_SUPERSEDED'].includes(body.type) && !entry.safe_mode) preconditions.push('SUCCESSOR_PACKAGE_LINKABLE');
    if (body.type === 'OWNERSHIP_VERIFICATION_EXPIRED') preconditions.push('RIGHTS_RECONFIRMED');
    if (body.type === 'REGISTRY_STATUS_CHANGED') preconditions.push('REGISTRY_ISSUED');
    if (body.type === 'CREDIT_RIGHTS_DISPUTED') preconditions.push('CREDIT_RIGHTS_RESTORED');
    if (entry.safe_mode === 'EVENT_SEQUENCE_GAP' || decision.kind === 'AHEAD_GAP') preconditions.push('SOURCE_SEQUENCE_CONTIGUOUS');
    preconditions.push('ASSET_EVIDENCE_ELIGIBLE');
    const id = makeId('reverification_id', this.next(tx, 'reverification'));
    tx.put(this.s.reverifications, id, {request_id: id, asset_id: asset.asset_id, event_id: body.event_id, event_type: body.type, source: body.source, classification: entry.classification,
      requires_human: entry.requires_human, expected_successor: entry.successor_package_hash || null, target_methodology_key: entry.target_methodology_key || null, status_after_hint: entry.status_after || null,
      preconditions, status: 'OPEN', created_at: iso(now), history: [{at: iso(now), status: 'OPEN', note: body.reason}]});
    summary.reverification_requests.push(id);
    this.bumpEpoch(tx, asset.asset_id, 'ELIGIBILITY', 'SUSPENDED:' + body.event_id, now);
  }
  /** Successor that can replace the asset's package for this request, or null. */
  linkableSuccessor(asset, request) {
    const current = this.s.evidence.get(asset.evidence.package_hash);
    if (!current || !current.superseded_by) return null;
    let cursor = this.s.evidence.get(current.superseded_by), guard = 0;
    while (cursor && cursor.superseded_by && guard++ < 1000) cursor = this.s.evidence.get(cursor.superseded_by);
    if (!cursor || cursor.status !== 'CURRENT') return null;
    if (request.expected_successor && !this.packageInLineage(cursor.package_hash, request.expected_successor)) return null;
    if (request.target_methodology_key && cursor.methodology_key !== request.target_methodology_key) return null;
    return cursor;
  }
  unmetPreconditions(request, asset, now) {
    const unmet = [];
    const succ = this.linkableSuccessor(asset, request);
    for (const p of request.preconditions) {
      if (p === 'SUCCESSOR_PACKAGE_LINKABLE' && !succ) unmet.push(p);
      if (p === 'RIGHTS_RECONFIRMED' && !(asset.legal_rights_status === 'MOCK_RIGHTS_CONFIRMED' && asset.rights_expires_at_ms > now)) unmet.push(p);
      if (p === 'REGISTRY_ISSUED' && asset.registry_issuance_status !== 'MOCK_ISSUED') unmet.push(p);
      if (p === 'CREDIT_RIGHTS_RESTORED' && this.creditBlocksAsset(asset.asset_id)) unmet.push(p);
      if (p === 'SOURCE_SEQUENCE_CONTIGUOUS') { const s = this.s.sources.get(request.source); if (!s || s.gap_open) unmet.push(p); }
      if (p === 'ASSET_EVIDENCE_ELIGIBLE') {
        const rec = succ || this.s.evidence.get(asset.evidence.package_hash);
        const ok = rec && rec.status === 'CURRENT' && (rec.kind === 'NAFT_BLUECARBON_RECEIPT' ? rec.eligible_claims.includes(asset.evidence.research_claim_id) : rec.eligible);
        if (!ok) unmet.push(p);
      }
    }
    return {unmet, successor: succ};
  }
  relinkSuccessor(tx, asset, successor, now, reason) {
    if (!successor || successor.package_hash === asset.evidence.package_hash) return;
    tx.update(this.s.assets, asset.asset_id, {evidence: Object.assign({}, asset.evidence, {package_hash: successor.package_hash}), methodology_key: successor.methodology_key,
      evidence_history: asset.evidence_history.concat([{package_hash: successor.package_hash, linked_at_ms: now, reason}])});
    this.bumpEpoch(tx, asset.asset_id, 'PROVENANCE', 'RELINKED:' + reason, now);
  }
  closeRequest(tx, request, status, now, note, actorId) {
    tx.update(this.s.reverifications, request.request_id, {status, closed_at: iso(now), decided_by: actorId || null, history: request.history.concat([{at: iso(now), status, note}])});
  }
  /** Resume an asset when it has no open request left and all base checks pass. */
  maybeResume(tx, assetId, now) {
    // A provenance follow-up never suspended the asset, so it never blocks a resumption either.
    const open = this.hasSuspendingRequest(assetId);
    const asset = this.s.assets.get(assetId);
    if (open || asset.market_status !== 'SUSPENDED') return false;
    tx.update(this.s.assets, assetId, {market_status: 'LISTABLE', suspension: null, last_reverified_at_ms: now});
    this.bumpEpoch(tx, assetId, 'ELIGIBILITY', 'RESUMED', now);
    this.unfreezeAssetDistributions(tx, assetId, now, 'ASSET_RESUMED');
    return true;
  }
  /** Provenance-only requests resume automatically once a verified, eligible successor is linkable. */
  progressAllReverifications(tx, now) {
    const progressed = [];
    for (const r of [...this.s.reverifications.values()]) {
      if (r.status !== 'OPEN' || r.requires_human) continue;
      const asset = this.s.assets.get(r.asset_id), {unmet, successor} = this.unmetPreconditions(r, asset, now);
      if (unmet.length) continue;
      this.relinkSuccessor(tx, asset, successor, now, 'AUTO_PROVENANCE_ONLY:' + r.request_id);
      this.closeRequest(tx, this.s.reverifications.get(r.request_id), 'AUTO_ELIGIBILITY_RECONFIRMED', now, 'Provenance-only change; verified successor package linked automatically.', null);
      progressed.push({request_id: r.request_id, asset_id: r.asset_id, resumed: this.maybeResume(tx, r.asset_id, now)});
    }
    return progressed;
  }
  decideReverification(tx, actor, p, now) {
    const r = this.s.reverifications.get(p.request_id);
    ensure(r, 'REVERIFICATION_NOT_FOUND', 404);
    ensure(r.status === 'OPEN', 'REVERIFICATION_ALREADY_CLOSED', 409);
    this.requireFence('expected_epoch', p.expected_epoch);
    this.assertEpoch(r.asset_id, p.expected_epoch);
    const asset = this.s.assets.get(r.asset_id);
    if (p.decision === 'REQUEST_MORE_EVIDENCE') {
      tx.update(this.s.reverifications, r.request_id, {history: r.history.concat([{at: iso(now), status: 'OPEN', note: 'MORE_EVIDENCE_REQUESTED: ' + p.reason, by: actor.user_id}])});
      return {subject: r.request_id, status: 'OPEN', decision: p.decision, audit_summary: {asset_id: r.asset_id, decision: p.decision}};
    }
    if (p.decision === 'DELIST') {
      this.closeRequest(tx, r, 'DELISTED', now, p.reason, actor.user_id);
      tx.update(this.s.assets, asset.asset_id, {market_status: 'DELISTED'});
      const runs = (this.s.runIdsByAsset.get(asset.asset_id) || []).filter(id => this.s.runs.get(id).status === 'FROZEN');
      if (runs.length) this.alert(tx, now, {kind: 'DISTRIBUTION_ADJUSTMENT_REQUIRED', severity: 'MEDIUM', asset_id: asset.asset_id, runs,
        message: 'Asset delisted with frozen producer allocations. The cooperative records a delisting adjustment; frozen amounts stay frozen until then.'});
      return {subject: r.request_id, status: 'DELISTED', audit_summary: {asset_id: r.asset_id, decision: p.decision}};
    }
    const {unmet, successor} = this.unmetPreconditions(r, asset, now);
    if (unmet.length) fail('REVERIFICATION_PRECONDITIONS_UNMET', 409, unmet);
    this.relinkSuccessor(tx, asset, successor, now, 'HUMAN_DECISION:' + r.request_id);
    this.closeRequest(tx, r, 'RESOLVED_RESUME', now, p.reason, actor.user_id);
    const resumed = this.maybeResume(tx, asset.asset_id, now);
    return {subject: r.request_id, status: 'RESOLVED_RESUME', asset_resumed: resumed, linked_package: successor ? successor.package_hash : asset.evidence.package_hash,
      audit_summary: {asset_id: r.asset_id, decision: p.decision, resumed}};
  }

  // ---------------------------------------------------------------- views (read-only)
  orderView(o, viewerTenant) {
    const asset = this.s.assets.get(o.asset_id), own = viewerTenant === undefined || viewerTenant === o.tenant;
    const v = {order_id: o.order_id, listing_id: o.listing_id, asset_id: o.asset_id, side: o.side, currency: o.currency, price: formatAmount(o.price, o.currency),
      quantity: formatScaled(o.quantity, asset.quantity_decimals), remaining: formatScaled(o.remaining, asset.quantity_decimals), status: o.status, cancel_reason: o.cancel_reason, created_at: iso(o.created_at_ms)};
    if (own) Object.assign(v, {reserved: o.side === 'BUY' ? formatAmount(o.reserved, o.currency) : formatScaled(o.reserved, asset.quantity_decimals), trade_ids: o.trade_ids});
    if (o.venue) v.venue = o.venue;                         // LISTING or RFQ; order-book orders carry no venue field
    return v;
  }
  tradeView(t, includeParties = false) {
    const asset = this.s.assets.get(t.asset_id), st = this.s.settlements.get(t.settlement_id);
    const v = {trade_id: t.trade_id, asset_id: t.asset_id, currency: t.currency, price: formatAmount(t.price, t.currency), quantity: formatScaled(t.quantity, asset.quantity_decimals),
      notional: formatAmount(t.notional, t.currency), aggressor: t.aggressor, executed_at: iso(t.executed_at_ms), settlement_id: t.settlement_id, settlement_status: st.status,
      price_kind: t.price_kind, evidence_package_hash: t.evidence_package_hash};
    if (includeParties) Object.assign(v, {buy_order_id: t.buy_order_id, sell_order_id: t.sell_order_id});
    return v;
  }
  assetView(a, now) {
    const t = this.tradabilityOf(a, now), books = {}, last = this.lastTrade(a.asset_id), rec = this.s.evidence.get(a.evidence.package_hash);
    for (const code of SETTLEMENT_CURRENCIES) {
      const b = this.s.books.get(bookKey(a.asset_id, code));
      books[code] = {best_bid: b && b.bids[0] ? formatAmount(b.bids[0].price, code) : null, best_ask: b && b.asks[0] ? formatAmount(b.asks[0].price, code) : null,
        bid_orders: b ? b.bids.length : 0, ask_orders: b ? b.asks.length : 0,
        best_ask_display: b && b.asks[0] ? displayValues(this.s.pricing, b.asks[0].price, code) : null, best_bid_display: b && b.bids[0] ? displayValues(this.s.pricing, b.bids[0].price, code) : null};
    }
    const seller = this.tenants.get(a.owner_tenant);
    return {asset_id: a.asset_id, title: a.title, category: a.category, category_ja: CATEGORIES[a.category].ja, unit: a.unit, market_representation: a.market_representation, synthetic: true,
      quantity_total: formatScaled(BigInt(a.quantity_total), a.quantity_decimals), retired_quantity: formatScaled(BigInt(a.retired_quantity), a.quantity_decimals), quantity_decimals: a.quantity_decimals, divisible: a.divisible,
      country: a.country, region: a.region, vintage: a.vintage, methodology_key: a.methodology_key, project_id: a.project_id, permanent_field_ref: a.permanent_field_ref,
      registry: a.registry, evidence: {kind: a.evidence.kind, package_hash: a.evidence.package_hash, research_claim_id: a.evidence.research_claim_id, status: rec ? rec.status : 'MISSING',
        eligible: !!(rec && (rec.kind === 'NAFT_BLUECARBON_RECEIPT' ? rec.eligible_claims.includes(a.evidence.research_claim_id) : rec.eligible)), evaluation_status: rec ? rec.evaluation_status : null, history: a.evidence_history.map(h => ({package_hash: h.package_hash, linked_at: iso(h.linked_at_ms), reason: h.reason}))},
      research_estimate: a.research_estimate, certification_status: a.certification_status, registry_issuance_status: a.registry_issuance_status,
      legal_rights_status: a.legal_rights_status, rights_expires_at: iso(a.rights_expires_at_ms), retirement_status: a.retirement_status, market_status: a.market_status, suspension: a.suspension,
      double_counting_risk: a.double_counting_risk, risk_flags: a.risk_flags, last_reverified_at: iso(a.last_reverified_at_ms), tradability: t,
      reference_price: a.reference_price, books, last_trade: last ? {price: formatAmount(last.price, last.currency), currency: last.currency, executed_at: iso(last.executed_at_ms), price_kind: last.price_kind, display: displayValues(this.s.pricing, last.price, last.currency)} : null,
      display_note: 'Display values are estimates through FEED_USER_ASSUMPTION_NOT_MARKET_DATA; they are not offers or market data.',
      evidence_epoch: this.epochOf(a.asset_id), provenance_epoch: this.provenanceEpochOf(a.asset_id),
      seller_display_name: seller ? seller.display_name : null, open_reverifications: [...this.s.reverifications.values()].filter(r => r.asset_id === a.asset_id && r.status === 'OPEN').map(r => r.request_id)};
  }
  lastTrade(assetId) { let last = null; for (const t of this.s.trades.values()) if (t.asset_id === assetId) last = t; return last; }

  listAssets({category, status, q} = {}, now = this.clock()) {
    return [...this.s.assets.values()].filter(a => (!category || a.category === category) && (!status || a.market_status === status) &&
      (!q || (a.title + ' ' + a.region + ' ' + a.asset_id + ' ' + a.methodology_key).toLowerCase().includes(String(q).toLowerCase()))).map(a => this.assetView(a, now));
  }
  getAsset(id, now = this.clock()) { return this.assetView(this.getAssetOr404(id), now); }
  orderBook(assetId, code, viewerTenant) {
    const asset = this.getAssetOr404(assetId); settlementCurrency(code);
    const b = this.s.books.get(bookKey(assetId, code)) || newBook(assetId, code);
    const row = e => { const o = this.s.orders.get(e.order_id); return {price: formatAmount(o.price, code), remaining: formatScaled(o.remaining, asset.quantity_decimals), own: o.tenant === viewerTenant, order_id: o.tenant === viewerTenant ? o.order_id : null}; };
    return {asset_id: assetId, currency: code, bids: b.bids.map(row), asks: b.asks.map(row), divisible: asset.divisible, sandbox: SANDBOX};
  }
  tradesList({asset_id, limit = 100} = {}) {
    const out = [];
    for (const t of this.s.trades.values()) if (!asset_id || t.asset_id === asset_id) out.push(this.tradeView(t));
    return out.slice(-Math.min(Math.max(1, limit), 1000)).reverse();
  }
  wallet(actor) {
    const out = {};
    for (const code of SETTLEMENT_CURRENCIES) out[code] = {available: formatAmount(this.s.ledger.balance(ACCOUNTS.available(actor.tenant_id), code), code),
      reserved: formatAmount(this.s.ledger.balance(ACCOUNTS.reserved(actor.tenant_id), code), code), label: CURRENCIES[code].label, decimals: CURRENCIES[code].decimals};
    return {tenant_id: actor.tenant_id, balances: out, simulated: true, real_stablecoin: false, sandbox: SANDBOX};
  }
  portfolio(actor) {
    const holdings = [];
    for (const a of this.s.assets.values()) {
      const inst = 'ASSET:' + a.asset_id, av = this.s.ledger.balance(ACCOUNTS.available(actor.tenant_id), inst), rs = this.s.ledger.balance(ACCOUNTS.reserved(actor.tenant_id), inst);
      if (av || rs) holdings.push({asset_id: a.asset_id, title: a.title, available: formatScaled(av, a.quantity_decimals), reserved: formatScaled(rs, a.quantity_decimals), unit: a.unit, market_status: a.market_status});
    }
    const orders = orderedIds(this.orderIndexes.byTenant.get(actor.tenant_id)).map(id => this.s.orders.get(id)).map(o => this.orderView(o, actor.tenant_id)).reverse();
    const trades = [...this.s.trades.values()].filter(t => t.buyer_tenant === actor.tenant_id || t.seller_tenant === actor.tenant_id)
      .map(t => Object.assign(this.tradeView(t, true), {my_side: t.buyer_tenant === actor.tenant_id ? 'BUY' : 'SELL'})).reverse();
    const retirements = [...this.s.retirements.values()].filter(r => r.tenant === actor.tenant_id).map(r => this.retirementView(r)).reverse();
    const settlements = [...this.s.settlements.values()].filter(s => s.buyer_tenant === actor.tenant_id || s.seller_tenant === actor.tenant_id).map(s => this.settlementView(s)).reverse();
    const retirement_requests = [...this.s.retirementRequests.values()].filter(r => r.tenant === actor.tenant_id).map(r => this.retirementRequestView(r)).reverse();
    return {tenant_id: actor.tenant_id, holdings, orders, trades, settlements, retirements, retirement_requests, wallet: this.wallet(actor).balances, sandbox: SANDBOX};
  }
  settlementView(s) {
    return {settlement_id: s.settlement_id, trade_id: s.trade_id, asset_id: s.asset_id, currency: s.currency, mode: s.mode, status: s.status, buyer_pays: formatAmount(s.buyer_pays, s.currency),
      seller_receives: formatAmount(s.seller_receives, s.currency), fees: formatAmount(s.fees, s.currency), attempts: s.attempts, created_at: iso(s.created_at_ms),
      settled_at: s.settled_at_ms ? iso(s.settled_at_ms) : null, real_value_transfer: false, onchain_transaction: null};
  }
  getSettlement(id, actor) {
    const s = this.s.settlements.get(id);
    const staff = actor.roles.includes('MARKET_ADMIN') || actor.roles.includes('RISK_OFFICER');
    if (!s || !(staff || s.buyer_tenant === actor.tenant_id || s.seller_tenant === actor.tenant_id)) fail('SETTLEMENT_NOT_FOUND', 404);
    return this.settlementView(s);
  }
  retirementView(r) {
    const a = this.s.assets.get(r.asset_id), v = {retirement_id: r.retirement_id, asset_id: r.asset_id, quantity: formatScaled(r.quantity, a.quantity_decimals), beneficiary_note: r.beneficiary_note, at: iso(r.at_ms),
      status: r.request_id ? 'MOCK_REGISTRY_CONFIRMED_NOT_REAL_RETIREMENT' : 'SIMULATED_RETIREMENT_NOT_REGISTRY_RETIREMENT'};
    if (r.request_id) Object.assign(v, {request_id: r.request_id, registry_reference: r.registry_reference});
    return v;
  }
  /** Assets whose evidence lineage contains `hash` (the package itself or one of its predecessors). */
  linkedAssets(hash) { return [...this.s.assets.values()].filter(a => this.packageInLineage(a.evidence.package_hash, hash) || a.evidence.package_hash === hash).map(a => a.asset_id); }
  /**
   * Evidence visibility: staff see every package. Others see packages their own tenant imported and
   * packages behind a registered asset (those are already referenced from the public asset view).
   * A seller's imported-but-unlisted packages stay private to that seller.
   */
  evidenceVisible(record, actor, isLinked) {
    if (!actor) return false;
    if (actor.roles.includes('MARKET_ADMIN') || actor.roles.includes('RISK_OFFICER')) return true;
    return record.imported_by === actor.tenant_id || (isLinked === undefined ? this.linkedAssets(record.package_hash).length > 0 : isLinked);
  }
  getEvidence(hash, actor) {
    const r = this.s.evidence.get(hash), linked = r ? this.linkedAssets(hash) : [];
    if (!r || !this.evidenceVisible(r, actor, linked.length > 0)) fail('EVIDENCE_NOT_FOUND', 404);
    return Object.assign(redactedView(r, this.config.field_ref_key), {linked_assets: linked});
  }
  listEvidence(actor) {
    const linked = new Set();
    for (const a of this.s.assets.values()) for (let c = this.s.evidence.get(a.evidence.package_hash), g = 0; c && g < 1000; c = c.supersedes ? this.s.evidence.get(c.supersedes) : null, g++) linked.add(c.package_hash);
    return [...this.s.evidence.values()].filter(r => this.evidenceVisible(r, actor, linked.has(r.package_hash)))
      .map(r => ({package_hash: r.package_hash, kind: r.kind, claim_ids: r.claim_ids, methodology_key: r.methodology_key, status: r.status, eligible: r.eligible, supersedes: r.supersedes, superseded_by: r.superseded_by, evaluation_status: r.evaluation_status, imported_at: r.imported_at}));
  }
  /** Settlements waiting for a risk decision (staff view). */
  heldSettlements() {
    return [...this.s.settlements.values()].filter(s => s.status === 'ON_HOLD').map(s => {
      const a = this.s.assets.get(s.asset_id), last = s.attempts[s.attempts.length - 1];
      return Object.assign(this.settlementView(s), {quantity: formatScaled(s.quantity, a.quantity_decimals), asset_title: a.title, asset_market_status: a.market_status,
        hold_reason: last ? last.reason : null, release_allowed: a.market_status === 'LISTABLE', current_epoch: this.epochOf(s.asset_id)});
    }).reverse();
  }
  riskAlerts() { return [...this.s.alerts.values()].reverse(); }
  reverifications() {
    const now = this.clock();
    return [...this.s.reverifications.values()].map(r => {
      const out = Object.assign({}, r);
      if (r.status === 'OPEN') { const u = this.unmetPreconditions(r, this.s.assets.get(r.asset_id), now); out.unmet_preconditions = u.unmet; out.linkable_successor = u.successor ? u.successor.package_hash : null; out.current_epoch = this.epochOf(r.asset_id); }
      return out;
    }).reverse();
  }
  marketStatus(now = this.clock()) {
    const health = {};
    for (const code of SETTLEMENT_CURRENCIES) health[code] = pricingHealth(this.s.pricing, code, now, PRICING_DEFAULTS);
    return {market_id: 'NFTM-SIMULATION-ONLY', halted: this.s.market.halted, halt_reason: this.s.market.halt_reason, settlement_mode: this.settlement.mode, real_value_transfer: false,
      order_book_enabled: this.config.order_book_enabled, trading_forms: ['FIXED_PRICE_LISTING', 'RFQ', 'BILATERAL_RFQ'].concat(this.config.order_book_enabled ? ['ORDER_BOOK'] : []),
      pricing_health: health, feeds: {fx: feedView(this.s.pricing.fx.get('USD/JPY')), pegs: SETTLEMENT_CURRENCIES.map(c => feedView(this.s.pricing.pegs.get(c)))},
      fees: {buyer_bps: this.config.buyer_fee_bps, seller_bps: this.config.seller_fee_bps}, sources: [...this.s.sources].map(([id, s]) => ({source: id, next_expected: s.next_expected, gap_open: s.gap_open, missing: s.missing || [], last_contact: iso(s.last_contact_ms)})),
      sandbox: SANDBOX};
  }
  invariants() {
    const tb = this.s.ledger.trialBalance(), audit = this.s.audit.verify(), problems = [];
    for (const o of this.s.orders.values()) if (o.remaining < 0n || o.spent > o.reserved) problems.push('ORDER:' + o.order_id);
    const held = new Map();                                   // one pass over balances: units held outside the issuer, per asset
    for (const [k, v] of this.s.ledger.balances) {
      const [account, instrument] = k.split('|');
      if (instrument.startsWith('ASSET:') && !account.startsWith('REGISTRY-ISSUER')) held.set(instrument, (held.get(instrument) || 0n) + v);
    }
    for (const a of this.s.assets.values()) if ((held.get('ASSET:' + a.asset_id) || 0n) !== BigInt(a.quantity_total)) problems.push('ASSET_SUPPLY:' + a.asset_id);
    const checks = this.stateInvariants(problems);
    checks.distribution = this.distributionInvariants(problems);
    checks.epochs = this.epochInvariants(problems);
    checks.exchange = this.exchangeInvariants(problems);
    checks.dvp = this.dvpInvariants(problems);
    checks.rights = this.rightsInvariants(problems);
    return {ledger: tb, audit, problems, checks, ok: tb.balanced && audit.status === 'VALID' && problems.length === 0};
  }
  /**
   * Cross-checks between the ledger and the market records. Each check recomputes an expected
   * balance from the records and compares it with the ledger, so a command that updated one side
   * without the other is detected.
   */
  stateInvariants(problems) {
    const L = this.s.ledger, live = o => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED';
    const instrumentOf = o => o.side === 'BUY' ? o.currency : 'ASSET:' + o.asset_id;
    // 1. Reservations: every RESERVED balance equals what open orders still reserve; closed orders reserve nothing.
    const expected = new Map();
    for (const o of this.s.orders.values()) {
      if (o.remaining < 0n || o.spent > o.reserved) problems.push('ORDER_AMOUNTS:' + o.order_id);
      if (live(o)) { const k = ACCOUNTS.reserved(o.tenant) + '|' + instrumentOf(o); expected.set(k, (expected.get(k) || 0n) + o.reserved - o.spent); }
      else if (o.reserved !== o.spent) problems.push('CLOSED_ORDER_STILL_RESERVES:' + o.order_id);
      if (live(o) && o.remaining === 0n) problems.push('LIVE_ORDER_WITHOUT_REMAINING:' + o.order_id);
    }
    for (const [k, v] of L.balances) if (/:RESERVED\|/.test(k) && v !== (expected.get(k) || 0n)) problems.push('RESERVATION_MISMATCH:' + k);
    for (const [k, v] of expected) if (L.balances.get(k) === undefined && v !== 0n) problems.push('RESERVATION_MISSING:' + k);
    // 2. Clearing (DvP): an unsettled settlement holds exactly both legs; a settled or unwound one holds nothing.
    const open = new Set(['PENDING', 'FAILED_RETRYABLE', 'ON_HOLD']), clearingSeen = new Set();
    for (const st of this.s.settlements.values()) {
      const c = ACCOUNTS.clearing(st.settlement_id), isOpen = open.has(st.status);
      clearingSeen.add(c);
      if (L.balance(c, st.currency) !== (isOpen ? st.buyer_pays : 0n) || L.balance(c, 'ASSET:' + st.asset_id) !== (isOpen ? st.quantity : 0n)) problems.push('CLEARING_MISMATCH:' + st.settlement_id);
      if (st.status === 'SETTLED' && !st.settled_at_ms) problems.push('SETTLED_WITHOUT_TIME:' + st.settlement_id);
      if (st.buyer_pays !== st.seller_receives + st.fees) problems.push('SETTLEMENT_AMOUNTS:' + st.settlement_id);
      if (!this.s.trades.has(st.trade_id)) problems.push('SETTLEMENT_WITHOUT_TRADE:' + st.settlement_id);
    }
    for (const [k, v] of L.balances) { const account = k.split('|')[0]; if (account.startsWith('CLEARING:') && v !== 0n && !clearingSeen.has(account)) problems.push('ORPHAN_CLEARING:' + k); }
    // 3. Fees and retirements equal the records that produced them.
    const fees = new Map();
    for (const st of this.s.settlements.values()) if (st.status === 'SETTLED') fees.set(st.currency, (fees.get(st.currency) || 0n) + st.fees);
    for (const [code, v] of this.dvpSettledFees()) fees.set(code, (fees.get(code) || 0n) + v);
    for (const code of SETTLEMENT_CURRENCIES) if (L.balance(ACCOUNTS.fees, code) !== (fees.get(code) || 0n)) problems.push('FEES_MISMATCH:' + code);
    const retired = new Map();
    for (const r of this.s.retirements.values()) retired.set(r.asset_id, (retired.get(r.asset_id) || 0n) + r.quantity);
    for (const a of this.s.assets.values()) {
      const q = retired.get(a.asset_id) || 0n;
      if (L.balance(ACCOUNTS.retired, 'ASSET:' + a.asset_id) !== q || BigInt(a.retired_quantity) !== q) problems.push('RETIREMENT_MISMATCH:' + a.asset_id);
    }
    // 4. Books: exactly the live orders, in price-time priority, never crossed; no live order on a stopped asset.
    const inBook = new Set();
    for (const b of this.s.books.values()) {
      for (const [side, list] of [['BUY', b.bids], ['SELL', b.asks]]) {
        for (let i = 0; i < list.length; i++) {
          const e = list[i], o = this.s.orders.get(e.order_id);
          if (!o || !live(o) || o.venue || o.side !== side || o.asset_id !== b.asset_id || o.currency !== b.currency || o.price !== e.price || o.seq !== e.seq) problems.push('BOOK_ENTRY_INVALID:' + e.order_id);
          if (inBook.has(e.order_id)) problems.push('BOOK_ENTRY_DUPLICATE:' + e.order_id);
          inBook.add(e.order_id);
          const prev = list[i - 1];
          if (prev && !(side === 'BUY' ? prev.price > e.price || (prev.price === e.price && prev.seq < e.seq) : prev.price < e.price || (prev.price === e.price && prev.seq < e.seq))) problems.push('BOOK_PRIORITY:' + e.order_id);
        }
      }
      if (b.bids[0] && b.asks[0] && b.bids[0].price >= b.asks[0].price) problems.push('BOOK_CROSSED:' + b.asset_id + '|' + b.currency);
    }
    for (const o of this.s.orders.values()) {
      // Off-book orders: an RFQ response's reservation (checked in exchangeInvariants); fixed-price takers close in their command.
      if (live(o) && !o.venue && !inBook.has(o.order_id)) problems.push('LIVE_ORDER_NOT_IN_BOOK:' + o.order_id);
      if (live(o) && o.venue && o.venue !== 'RFQ') problems.push('OFF_BOOK_ORDER_LEFT_OPEN:' + o.order_id);
      if (live(o) && this.s.assets.get(o.asset_id).market_status !== 'LISTABLE') problems.push('LIVE_ORDER_ON_STOPPED_ASSET:' + o.order_id);
    }
    // 5. Every executed or rejected command left exactly one audit entry and one journal line.
    const journalCount = this.journal.count, aligned = journalCount === this.s.audit.entries.length;
    if (!aligned) problems.push('JOURNAL_AUDIT_MISALIGNED:' + journalCount + '/' + this.s.audit.entries.length);
    return {reservations: expected.size, settlements: this.s.settlements.size, books: this.s.books.size, journal_records: journalCount, journal_audit_aligned: aligned};
  }
}

const decisionSchema = {type: 'object', required: ['request_id', 'decision', 'reason'], properties: {request_id: S.id('RVR'), decision: {type: 'string', enum: ['RESUME', 'REQUEST_MORE_EVIDENCE', 'DELIST']}, reason: {type: 'string', minLength: 20, maxLength: 2000},
  expected_epoch: {type: 'integer', minimum: 0, maximum: 1e12}}};

/** Command table: roles and payload schema per command. */
const COMMANDS = {
  PIN_EVIDENCE: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['pins'], properties: {pins: {type: 'array', minItems: 1, maxItems: 20000, items: {type: 'object', additionalProperties: true}}}},
    run(tx, actor, p) {
      const added = [];
      for (const raw of p.pins) {
        const pin = preparePin(raw), existing = this.s.pins.get(pin.package_hash);
        if (existing) { ensure(hashObject(existing) === hashObject(pin), 'PIN_CONFLICT', 409); continue; }
        tx.put(this.s.pins, pin.package_hash, pin); added.push(pin.package_hash);
      }
      return {subject: 'pins', added: added.length, total: this.s.pins.size, audit_summary: {added: added.length}};
    }},
  SET_FX: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['rate', 'source', 'ttl_ms', 'confidence'], properties: {rate: S.decimal(8), source: {type: 'string', maxLength: 60}, ttl_ms: {type: 'integer'}, confidence: {type: 'string', maxLength: 10}}},
    run(tx, actor, p, now) { const f = prepareFx(this.s.pricing, p, now); tx.put(this.s.pricing.fx, 'USD/JPY', f); return {subject: 'fx:USD/JPY', feed: feedView(f), audit_summary: {rate: p.rate, anomaly: f.anomaly}}; }},
  SET_PEG: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['currency', 'value', 'source', 'ttl_ms', 'confidence'], properties: {currency: {type: 'string', enum: SETTLEMENT_CURRENCIES}, value: S.decimal(8), source: {type: 'string', maxLength: 60}, ttl_ms: {type: 'integer'}, confidence: {type: 'string', maxLength: 10}}},
    run(tx, actor, p, now) { const f = preparePeg(this.s.pricing, p, now); tx.put(this.s.pricing.pegs, p.currency, f); return {subject: 'peg:' + p.currency, feed: feedView(f), audit_summary: {value: p.value, deviation_bps: f.deviation_bps}}; }},
  CONFIRM_FX_ANOMALY: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['reason'], properties: {reason: {type: 'string', minLength: 20, maxLength: 500}}},
    run(tx) { const f = this.s.pricing.fx.get('USD/JPY'); ensure(f && f.anomaly && !f.anomaly_confirmed, 'NO_UNCONFIRMED_FX_ANOMALY', 409); tx.update(this.s.pricing.fx, 'USD/JPY', {anomaly_confirmed: true}); return {subject: 'fx:USD/JPY', confirmed: true}; }},
  MINT_SIM_FUNDS: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['tenant_id', 'currency', 'amount'], properties: {tenant_id: {type: 'string', maxLength: 40}, currency: {type: 'string', enum: SETTLEMENT_CURRENCIES}, amount: S.decimal(18)}},
    run(tx, actor, p, now) {
      ensure(this.tenants.has(p.tenant_id), 'UNKNOWN_TENANT', 404);
      const amount = parseAmount(p.amount, p.currency);
      ensure(amount > 0n, 'INVALID_AMOUNT', 400);
      this.s.ledger.transfer(tx, {at: iso(now), ref: 'faucet', memo: 'simulated sandbox funds (not real stablecoin)', from: ACCOUNTS.simIssuer(p.currency), to: ACCOUNTS.available(p.tenant_id), instrument: p.currency, amount});
      return {subject: 'tenant:' + p.tenant_id, minted: formatAmount(amount, p.currency), currency: p.currency, simulated: true, audit_summary: {tenant: p.tenant_id, currency: p.currency, amount: p.amount}};
    }},
  HALT_MARKET: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['reason'], properties: {reason: {type: 'string', minLength: 10, maxLength: 500}}},
    run(tx, actor, p, now) { tx.setVar(this.s.market, 'halted', true); tx.setVar(this.s.market, 'halt_reason', p.reason); tx.setVar(this.s.market, 'halted_at_ms', now); this.alert(tx, now, {kind: 'MARKET_HALT', severity: 'HIGH', message: p.reason}); return {subject: 'market', halted: true}; }},
  RESUME_MARKET: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['reason'], properties: {reason: {type: 'string', minLength: 10, maxLength: 500}}},
    run(tx, actor, p, now) { ensure(this.s.market.halted, 'MARKET_NOT_HALTED', 409); tx.setVar(this.s.market, 'halted', false); tx.setVar(this.s.market, 'halt_reason', null); this.alert(tx, now, {kind: 'MARKET_RESUMED', severity: 'INFO', message: p.reason}); return {subject: 'market', halted: false}; }},
  SET_SETTLEMENT_FAILURE: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['currency', 'count'], properties: {currency: {type: 'string', enum: SETTLEMENT_CURRENCIES}, count: {type: 'integer', minimum: 0, maximum: 100}}},
    run(tx, actor, p) { tx.setVar(this.s.failure, p.currency, p.count); return {subject: 'settlement-failure:' + p.currency, count: p.count}; }},
  IMPORT_EVIDENCE: {roles: ['SELLER'], schema: {type: 'object', required: ['kind'], properties: {kind: {type: 'string', enum: ['NAFT_COMPILER_PACKAGE', 'NAFT_BLUECARBON_RECEIPT']},
    envelope: {type: 'object', additionalProperties: true}, receipt: {type: 'object', additionalProperties: true}, source_repository: {type: 'string', maxLength: 120}, source_commit: {type: 'string', maxLength: 40}}},
    run(tx, actor, p, now) { return this.importEvidence(tx, actor, p, now); }},
  REGISTER_ASSET: {roles: ['SELLER'], schema: REGISTER_ASSET_SCHEMA,
    run(tx, actor, p, now) {
      const evidence = this.s.evidence.get(p.evidence.package_hash);
      // Indexed lookups (O(1)); an asset that is delisted or fully retired no longer blocks its claim key.
      const existingSerials = {has: serial => this.s.serialIndex.has(serial)};
      const activeClaimKeys = {has: claimKey => { const id = this.s.claimIndex.get(claimKey), a = id && this.s.assets.get(id); return !!a && a.market_status !== 'DELISTED' && a.retirement_status !== 'RETIRED'; }};
      const assetId = makeId('asset_id', this.s.counters.asset + 1);
      const asset = buildAsset(p, {assetId, ownerTenant: actor.tenant_id, nowMs: now, evidence, existingSerials, activeClaimKeys, rightsTtlMs: SYNTHETIC_REGISTRY.rights_ttl_ms, fieldRef: evidence ? evidence.field_ref : null});
      this.next(tx, 'asset');
      tx.put(this.s.assets, assetId, asset);
      tx.put(this.s.serialIndex, asset.registry.registry_serial, assetId);
      tx.put(this.s.claimIndex, asset.claim_key, assetId);
      this.s.ledger.transfer(tx, {at: iso(now), ref: assetId, memo: 'synthetic registry mock issuance', from: ACCOUNTS.registryIssuer, to: ACCOUNTS.available(actor.tenant_id), instrument: 'ASSET:' + assetId, amount: BigInt(asset.quantity_total)});
      return {subject: assetId, asset: this.assetView(this.s.assets.get(assetId), now), audit_summary: {serial: p.registry_serial, package_hash: p.evidence.package_hash, claim: p.evidence.research_claim_id}};
    }},
  RECONFIRM_RIGHTS: {roles: ['SELLER'], schema: {type: 'object', required: ['asset_id'], properties: {asset_id: S.id('AST')}},
    run(tx, actor, p, now) {
      const a = this.getAssetOr404(p.asset_id);
      if (a.owner_tenant !== actor.tenant_id) fail('ASSET_NOT_FOUND', 404);
      ensure(a.legal_rights_status !== 'RIGHTS_DISPUTED', 'RIGHTS_DISPUTED_REQUIRES_REVIEW', 409);
      tx.update(this.s.assets, a.asset_id, confirmMockRights(now));
      return {subject: a.asset_id, legal_rights_status: 'MOCK_RIGHTS_CONFIRMED', note: 'Mock confirmation by the synthetic registry adapter; not a legal title check.'};
    }},
  PLACE_ORDER: {roles: ['TRADER'], schema: ORDER_SCHEMA, run(tx, actor, p, now) { return this.placeOrder(tx, actor, p, now); }},
  CANCEL_ORDER: {roles: ['TRADER'], schema: {type: 'object', required: ['order_id'], properties: {order_id: S.id('ORD')}},
    run(tx, actor, p, now) {
      const o = this.s.orders.get(p.order_id);
      if (!o || o.tenant !== actor.tenant_id) fail('ORDER_NOT_FOUND', 404);         // no existence leak across tenants (IDOR)
      ensure(o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED', 'ORDER_NOT_CANCELLABLE', 409);
      ensure(!o.venue, 'RFQ_RESPONSE_USE_WITHDRAW', 409);                                // keeps the response and its reservation in step
      this.closeOrder(tx, o.order_id, 'CANCELLED', 'USER', now);
      return {subject: o.order_id, order: this.orderView(this.s.orders.get(o.order_id))};
    }},
  REQUEST_QUOTE: {roles: ['TRADER'], schema: QUOTE_SCHEMA,
    run(tx, actor, p, now) {
      const asset = this.getAssetOr404(p.asset_id), code = p.currency, qty = parseScaled(p.quantity, asset.quantity_decimals, 'INVALID_QUANTITY');
      ensure(qty > 0n, 'INVALID_QUANTITY', 400);
      const book = this.s.books.get(bookKey(asset.asset_id, code)) || newBook(asset.asset_id, code), opposite = p.side === 'BUY' ? book.asks : book.bids;
      let remaining = qty, estNotional = 0n;
      const levels = [];
      for (const e of opposite) {
        if (remaining === 0n) break;
        const o = this.s.orders.get(e.order_id);
        if (o.tenant === actor.tenant_id) continue;
        if (p.limit_price) { const lim = parseAmount(p.limit_price, code); if (p.side === 'BUY' ? e.price > lim : e.price < lim) break; }
        if (!asset.divisible && o.remaining !== remaining) continue;
        const q = remaining < o.remaining ? remaining : o.remaining;
        estNotional += notional(e.price, q, asset.quantity_decimals); remaining -= q; levels.push({price: formatAmount(e.price, code), quantity: formatScaled(q, asset.quantity_decimals)});
      }
      const filled = qty - remaining, bps = p.side === 'BUY' ? this.config.buyer_fee_bps : this.config.seller_fee_bps, fee = feeBps(estNotional, bps);
      const total = p.side === 'BUY' ? estNotional + fee : estNotional - fee;
      const health = pricingHealth(this.s.pricing, code, now, PRICING_DEFAULTS), fx = this.s.pricing.fx.get('USD/JPY'), peg = this.s.pricing.pegs.get(code);
      const confidences = [fx && fx.confidence, peg && peg.confidence].filter(Boolean), last = this.lastTrade(asset.asset_id);
      const id = makeId('quote_id', this.next(tx, 'quote')), expires = now + this.config.quote_ttl_ms;
      const quote = {quote_id: id, user_id: actor.user_id, asset_id: asset.asset_id, side: p.side, currency: code, quantity: p.quantity, expires_at_ms: expires, asset_epoch: this.epochOf(asset.asset_id)};
      tx.put(this.s.quotes, id, quote);
      return {subject: id, quote_id: id, asset_id: asset.asset_id, side: p.side, currency: code, quantity: p.quantity,
        executable_quantity_estimate: formatScaled(filled, asset.quantity_decimals), liquidity: remaining === 0n ? 'SUFFICIENT_AT_QUOTE_TIME' : filled > 0n ? 'PARTIAL' : 'NONE', levels,
        prices: {best_bid: book.bids[0] ? formatAmount(book.bids[0].price, code) : null, best_ask: book.asks[0] ? formatAmount(book.asks[0].price, code) : null,
          last_trade: last && last.currency === code ? formatAmount(last.price, code) : null, reference: asset.reference_price},
        estimated_notional: formatAmount(estNotional, code), fee: formatAmount(fee, code), fee_bps: bps, estimated_total: formatAmount(total, code),
        display_values: displayValues(this.s.pricing, total, code), fx: feedView(fx), peg: feedView(peg), peg_deviation_bps: peg ? peg.deviation_bps : null,
        price_source: 'SANDBOX_ORDER_BOOK + FEED_USER_ASSUMPTION_NOT_MARKET_DATA', quote_timestamp: iso(now), quote_expires_at: iso(expires),
        quote_confidence: health.status !== 'OK' || remaining > 0n ? 'LOW' : confidences.includes('LOW') ? 'LOW' : confidences.includes('MEDIUM') ? 'MEDIUM' : 'HIGH',
        settlement_allowed_now: health.status === 'OK' && !this.s.market.halted && this.tradabilityOf(asset, now).tradable, pricing_health: health,
        rounding: {notional: 'DOWN', fee: 'UP', display: 'HALF_EVEN'}, evidence_epoch: quote.asset_epoch, not_an_offer: true, sandbox: SANDBOX};
    }},
  RETIRE: {roles: ['TRADER'], schema: {type: 'object', required: ['asset_id', 'quantity', 'beneficiary_note'], properties: {asset_id: S.id('AST'), quantity: S.decimal(3), beneficiary_note: {type: 'string', minLength: 3, maxLength: 200}}},
    run(tx, actor, p, now) {
      const a = this.getAssetOr404(p.asset_id), t = this.tradabilityOf(a, now), blocking = t.reasons.filter(r => r !== 'MARKET_HALTED');
      if (blocking.length) fail('RETIREMENT_BLOCKED', 409, blocking);
      const qty = parseScaled(p.quantity, a.quantity_decimals, 'INVALID_QUANTITY');
      ensure(qty > 0n, 'INVALID_QUANTITY', 400);
      if (!a.divisible) ensure(qty === BigInt(a.quantity_total), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY', 409);
      try { this.s.ledger.transfer(tx, {at: iso(now), ref: 'retire:' + a.asset_id, memo: 'simulated retirement', from: ACCOUNTS.available(actor.tenant_id), to: ACCOUNTS.retired, instrument: 'ASSET:' + a.asset_id, amount: qty}); }
      catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_ASSET_BALANCE', 409); throw e; }
      const retired = BigInt(a.retired_quantity) + qty, id = makeId('retirement_id', this.next(tx, 'retirement'));
      tx.update(this.s.assets, a.asset_id, {retired_quantity: retired.toString(), retirement_status: retired === BigInt(a.quantity_total) ? 'RETIRED' : 'PARTIALLY_RETIRED'});
      tx.put(this.s.retirements, id, {retirement_id: id, asset_id: a.asset_id, tenant: actor.tenant_id, quantity: qty, beneficiary_note: p.beneficiary_note, at_ms: now});
      return {subject: id, retirement: this.retirementView(this.s.retirements.get(id))};
    }},
  RETRY_SETTLEMENT: {roles: ['TRADER', 'MARKET_ADMIN'], schema: {type: 'object', required: ['settlement_id'], properties: {settlement_id: S.id('STL')}},
    run(tx, actor, p, now) {
      const st = this.s.settlements.get(p.settlement_id);
      if (!st || !(actor.roles.includes('MARKET_ADMIN') || st.buyer_tenant === actor.tenant_id || st.seller_tenant === actor.tenant_id)) fail('SETTLEMENT_NOT_FOUND', 404);
      ensure(st.status === 'FAILED_RETRYABLE', 'SETTLEMENT_NOT_RETRYABLE', 409);
      return {subject: st.settlement_id, settlement: this.settlementView(this.attemptSettlement(tx, st.settlement_id, now))};
    }},
  RESOLVE_HELD_SETTLEMENT: {roles: ['RISK_OFFICER'], schema: {type: 'object', required: ['settlement_id', 'action', 'reason'], properties: {settlement_id: S.id('STL'), action: {type: 'string', enum: ['RELEASE', 'UNWIND']}, reason: {type: 'string', minLength: 20, maxLength: 2000},
    expected_epoch: {type: 'integer', minimum: 0, maximum: 1e12}}},
    run(tx, actor, p, now) {
      const st = this.s.settlements.get(p.settlement_id);
      ensure(st, 'SETTLEMENT_NOT_FOUND', 404);
      ensure(st.status === 'ON_HOLD', 'SETTLEMENT_NOT_ON_HOLD', 409);
      this.requireFence('expected_epoch', p.expected_epoch);
      this.assertEpoch(st.asset_id, p.expected_epoch);
      if (p.action === 'UNWIND') this.unwindSettlement(tx, st.settlement_id, now, p.reason);
      else {
        ensure(this.s.assets.get(st.asset_id).market_status === 'LISTABLE', 'ASSET_STILL_SUSPENDED', 409);
        // Version 5: a release is refused while a credit linked to the asset is disputed or invalidated.
        if (this.executionVersion >= FENCED_EXECUTION_VERSION) ensure(!this.creditBlocksAsset(st.asset_id), 'CREDIT_RIGHTS_NOT_RESTORED', 409);
        // The recorded risk decision re-stamps the settlement with the asset's current eligibility epoch.
        tx.update(this.s.settlements, st.settlement_id, {status: 'FAILED_RETRYABLE', asset_epoch: this.epochOf(st.asset_id), epoch_restamped_by: actor.user_id});
        this.attemptSettlement(tx, st.settlement_id, now);
      }
      return {subject: st.settlement_id, settlement: this.settlementView(this.s.settlements.get(st.settlement_id))};
    }},
  DECIDE_REVERIFICATION: {roles: ['RISK_OFFICER'], schema: decisionSchema, run(tx, actor, p, now) { return this.decideReverification(tx, actor, p, now); }},
  ACK_ALERT: {roles: ['RISK_OFFICER', 'MARKET_ADMIN'], schema: {type: 'object', required: ['alert_id', 'note'], properties: {alert_id: S.id('ALR'), note: {type: 'string', minLength: 5, maxLength: 1000}}},
    run(tx, actor, p, now) { const a = this.s.alerts.get(p.alert_id); ensure(a, 'ALERT_NOT_FOUND', 404); tx.update(this.s.alerts, a.alert_id, {status: 'ACKNOWLEDGED', acknowledged_by: actor.user_id, acknowledged_at: iso(now), note: p.note}); return {subject: a.alert_id, status: 'ACKNOWLEDGED'}; }},
  RECORD_CHECKPOINT: {roles: ['SYSTEM_CHECKPOINT'], schema: {type: 'object', required: ['state_hash', 'after_seq'], additionalProperties: false,
    properties: {state_hash: {type: 'string', pattern: '^[0-9a-f]{64}$'}, after_seq: {type: 'integer', minimum: 0, maximum: 1e12}}},
    // Runs before this command changes anything, so it sees exactly the state that was hashed. On replay
    // it checks the hash again: every full replay re-verifies every checkpoint on the way.
    run(tx, actor, p) { ensure(stateHash(hashableState(this.s)) === p.state_hash, 'CHECKPOINT_STATE_MISMATCH', 500); return {subject: 'checkpoint', state_hash: p.state_hash, after_seq: p.after_seq}; }},
  INGEST_IMPACT_EVENT: {roles: ['INTERNAL_EVENT_SOURCE'], schema: {type: 'object', required: ['body'], properties: {body: {type: 'object', additionalProperties: true}}},
    run(tx, actor, p, now) { return this.ingestImpactEvent(tx, actor, p, now); }},
  SOURCE_HEARTBEAT: {roles: ['INTERNAL_EVENT_SOURCE'], schema: {type: 'object', required: ['source'], properties: {source: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,80}$'}}},
    run(tx, actor, p, now) { const s = this.s.sources.get(p.source) || {next_expected: 1, received: [], gap_open: false, missing: []}; tx.put(this.s.sources, p.source, Object.assign({}, s, {last_contact_ms: now})); return {subject: p.source, last_contact: iso(now)}; }},
  ...DISTRIBUTION_COMMANDS,
  ...EVIDENCE_CONTROL_COMMANDS,
  ...EXCHANGE_COMMANDS,
  ...institutionalCommands,
  ...DVP_COMMANDS,
  ...RIGHTS_COMMANDS,
  ...TRUST_COMMANDS
};
Object.assign(MarketService.prototype, distributionMethods, evidenceControlMethods, exchangeMethods, institutionalMethods, settlementMethods, rightsMethods, trustMethods);
for (const name of Object.keys(COMMANDS)) ensure(Object.hasOwn(commandSecurity, name), 'COMMAND_SECURITY_CLASSIFICATION_REQUIRED:' + name, 500);
export const COMMAND_NAMES = Object.freeze(Object.keys(COMMANDS));
export function commandRoles(name) { return COMMANDS[name].roles.slice(); }
export function commandSchema(name) { return COMMANDS[name].schema; }
