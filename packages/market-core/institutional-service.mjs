import {DeadlineIndex} from './deadline-index.mjs';
import {Tx} from './transaction.mjs';
import {ensure, fail, MarketError} from '../shared/errors.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {S} from '../shared/schema.mjs';
import {parseAmount, parseScaled, notional, SETTLEMENT_CURRENCIES} from '../shared/money.mjs';
import {CHECKS, participantKey, effectiveStatus, transition, assertParticipantEligible} from '../participant-trust-engine/trust.mjs';
import {evaluateRisk, policyRecord} from '../participant-trust-engine/policy.mjs';
import {MOCK_PROVIDER_ID} from '../../adapters/verification/mock-providers.mjs';
import {DVP_EXPOSURE, DVP_REDUCTIONS, DVP_PRIVILEGED, DVP_INFRASTRUCTURE} from './settlement-service.mjs';
import {RIGHTS_EXPOSURE, RIGHTS_PRIVILEGED, RIGHTS_INFRASTRUCTURE} from './rights-service.mjs';
import {TRUST_PRIVILEGED} from './trust-service.mjs';

const choice = (...values) => ({type: 'string', enum: values});
const integer = (minimum = 1, maximum = Number.MAX_SAFE_INTEGER) => ({type: 'integer', minimum, maximum});
const synthetic = prefix => ({type: 'string', pattern: '^SYN-' + prefix + '-[A-Z0-9][A-Z0-9-]{0,63}$'});
const actorId = {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9-]{0,79}$'};
const atoms = {type: 'string', pattern: '^[1-9][0-9]{0,23}$'};
const list = (items, maxItems) => ({type: 'array', items, minItems: 1, maxItems});
const schema = (properties, required = Object.keys(properties)) => ({type: 'object', properties, required, additionalProperties: false});
const spec = (roles, properties, run, required) => ({roles, schema: schema(properties, required), run});
const admin = ['MARKET_ADMIN'], risk = ['RISK_OFFICER'], trader = ['TRADER'];
const participant_id = synthetic('P'), organization_id = synthetic('ORG'), approval_id = synthetic('APP'), case_id = synthetic('CASE');
const reason = choice('ONBOARDING', 'REVIEW_COMPLETE', 'SIGNAL_REVIEW', 'PERIODIC_REVIEW', 'POLICY_BREACH', 'DOCUMENT_EXPIRY', 'APPEAL', 'AUTHORITY_WITHDRAWN', 'SYNTHETIC_SCENARIO');
const expirable = new Set(['VERIFIED', 'PENDING', 'REVIEW_REQUIRED', 'RESTRICTED']);
const participantPermissions = ['TRADE', 'RETIRE', 'ISSUE', 'PAYOUT'];
const caseStates = {OPEN: ['ASSIGN', 'ESCALATE', 'RESTRICT'], ASSIGNED: ['ESCALATE', 'RESTRICT', 'CLEAR', 'UPHOLD'],
  ESCALATED: ['ASSIGN', 'RESTRICT'], RESTRICTED: ['ASSIGN', 'ESCALATE', 'CLEAR', 'UPHOLD'],
  RESOLVED: ['APPEAL', 'ESCALATE'], APPEALED: ['ASSIGN', 'ESCALATE']};
const exposure = Object.freeze({
  PLACE_ORDER: 'TRADE', BUY_LISTING: 'TRADE', CREATE_RFQ: 'TRADE', RESPOND_RFQ: 'TRADE', ACCEPT_RFQ_RESPONSE: 'TRADE',
  REQUEST_QUOTE: 'TRADE', RETRY_SETTLEMENT: 'TRADE', RETIRE: 'RETIRE', REQUEST_RETIREMENT: 'RETIRE',
  REGISTER_ASSET: 'ISSUE', RECONFIRM_RIGHTS: 'ISSUE', IMPORT_EVIDENCE: 'ISSUE',
  CREATE_DISTRIBUTION_POLICY: 'PAYOUT', APPROVE_DISTRIBUTION_POLICY: 'PAYOUT', DISTRIBUTE_SETTLEMENT: 'PAYOUT',
  PREPARE_PAYOUTS: 'PAYOUT', EXECUTE_DUE_PAYOUTS: 'PAYOUT', CONFIRM_PAYOUT_ARRIVAL: 'PAYOUT',
  RELEASE_HOLDBACK: 'PAYOUT', ADJUST_DISTRIBUTION: 'PAYOUT', REGISTER_PRODUCER: 'PAYOUT',
  ...DVP_EXPOSURE,
  ...RIGHTS_EXPOSURE
});
const reductions = [
  'CANCEL_ORDER', 'CANCEL_RFQ', 'WITHDRAW_RFQ_RESPONSE', 'CANCEL_RETIREMENT_REQUEST', 'RETURN_PAYOUT', ...DVP_REDUCTIONS
];
const privileged = [
  'PIN_EVIDENCE', 'SET_FX', 'SET_PEG', 'CONFIRM_FX_ANOMALY', 'MINT_SIM_FUNDS', 'HALT_MARKET', 'RESUME_MARKET',
  'SET_SETTLEMENT_FAILURE', 'SET_PAYOUT_FAILURE', 'RESOLVE_HELD_SETTLEMENT', 'DECIDE_REVERIFICATION', 'ACK_ALERT',
  'REGISTER_SIGNING_KEY', 'RETIRE_SIGNING_KEY', 'REVOKE_SIGNING_KEY', 'SWEEP_EXPIRED_RFQS', ...DVP_PRIVILEGED, ...RIGHTS_PRIVILEGED, ...TRUST_PRIVILEGED
];
const infrastructure = ['RECORD_CHECKPOINT', 'INGEST_IMPACT_EVENT', 'SOURCE_HEARTBEAT', 'INGEST_NODE_DELTA_EVENT', 'INGEST_REGISTRY_EVENT', ...DVP_INFRASTRUCTURE, ...RIGHTS_INFRASTRUCTURE];
const currencyLimits = schema(Object.fromEntries(SETTLEMENT_CURRENCIES.map(currency => [currency, {type: 'string', pattern: '^[1-9][0-9]{0,30}$'}])));
const policySchema = schema({
  version: synthetic('POLICY'), risk_classes: list(choice('LOW', 'MEDIUM', 'HIGH'), 3),
  max_quantity_atoms: atoms, review_quantity_atoms: atoms, max_frequency: integer(1, 1000),
  max_notional_minor: currencyLimits, review_notional_minor: currencyLimits,
  reference_deviation_bps: integer(1, 10000), review_score: integer(1, 100),
  recent_authority_ms: integer(0, 7 * 86400000)
});
const eventSchema = schema({
  event_id: synthetic('VER'), provider_id: choice(MOCK_PROVIDER_ID), participant_id, generation: integer(),
  sequence: integer(), kind: choice(...CHECKS), outcome: choice('CLEAR', 'REVIEW', 'ADVERSE'),
  evidence_reference: S.hex64, expires_at_ms: integer()
});
const approvalExecutionKey = id => 'institutional-execute-' + id;
const approvalCommands = ['PLACE_ORDER', 'BUY_LISTING', 'CREATE_RFQ', 'RESPOND_RFQ', 'ACCEPT_RFQ_RESPONSE', 'RETIRE', 'REQUEST_RETIREMENT', ...Object.keys(DVP_EXPOSURE)];

export function institutionalState() {
  return {
    organizations: new Map(), participants: new Map(), participantSubjects: new Map(), verificationEvents: new Map(),
    institutionalPolicies: new Map(), institutionalPolicyLog: new Map(), institutionalApprovals: new Map(),
    complianceCases: new Map(), institutionalDecisions: new Map(), institutionalActivity: new Map()
  };
}

function subject(service, id) {
  const p = service.s.participants.get(id);
  ensure(p, 'PARTICIPANT_NOT_FOUND', 404);
  return p;
}

function organization(service, id) {
  const org = service.s.organizations.get(id);
  ensure(org, 'ORGANIZATION_NOT_FOUND', 404);
  return org;
}

function updateStatus(service, tx, p, next, actor, now, why, evidence) {
  const result = transition(p, next, {now, by: actor.user_id, reason: why, evidence, policy: service.activeInstitutionalPolicy(now)});
  service.storeParticipant(tx, result);
  return result;
}

function syncExpiry(service, tx, p, actor, now) {
  return effectiveStatus(p, now) === 'EXPIRED' && p.status !== 'EXPIRED'
    ? updateStatus(service, tx, p, 'EXPIRED', actor, now, 'DOCUMENT_EXPIRY') : p;
}

function caseTransition(service, tx, actor, p, now) {
  const record = service.s.complianceCases.get(p.case_id);
  ensure(record, 'CASE_NOT_FOUND', 404);
  const owner = subject(service, record.participant_id), ownsCase = owner.tenant_id === actor.tenant_id && owner.user_id === actor.user_id;
  const reviewing = actor.roles.includes('RISK_OFFICER') && actor.tenant_id !== owner.tenant_id;
  if (p.action === 'APPEAL') ensure(ownsCase, 'CASE_NOT_FOUND', 404);
  else if (p.action === 'ADD_EVIDENCE') ensure(ownsCase || (reviewing && record.reviewer === actor.user_id), 'CASE_NOT_FOUND', 404);
  else ensure(reviewing, 'CASE_REVIEWER_REQUIRED', 403);
  ensure(p.action === 'ADD_EVIDENCE' || caseStates[record.status].includes(p.action), 'CASE_TRANSITION_BLOCKED', 409);
  let status, patch = {};
  switch (p.action) {
    case 'ADD_EVIDENCE':
      status = record.status; break;
    case 'ASSIGN':
      ensure(actor.user_id !== record.prior_reviewer, 'CASE_INDEPENDENT_APPEAL_REVIEW_REQUIRED', 403);
      ensure(!record.reviewer || record.reviewer === actor.user_id, 'CASE_ALREADY_ASSIGNED', 409);
      status = 'ASSIGNED'; patch = {reviewer: actor.user_id}; break;
    case 'ESCALATE':
      ensure(!record.reviewer || record.reviewer === actor.user_id, 'CASE_REVIEWER_REQUIRED', 403);
      status = 'ESCALATED'; patch = {reviewer: null}; break;
    case 'RESTRICT':
      ensure(record.reviewer === actor.user_id && p.restriction_expires_at_ms > now && p.restriction_expires_at_ms - now <= 7 * 86400000,
        'CASE_RESTRICTION_NOT_AUTHORIZED', 403);
      status = 'RESTRICTED'; patch = {restriction_expires_at_ms: p.restriction_expires_at_ms}; break;
    case 'CLEAR':
    case 'UPHOLD':
      ensure(record.reviewer === actor.user_id, 'CASE_REVIEWER_REQUIRED', 403);
      status = 'RESOLVED'; patch = {decision: p.action, prior_reviewer: actor.user_id,
        restriction_expires_at_ms: p.action === 'CLEAR' ? null : record.restriction_expires_at_ms}; break;
    case 'APPEAL':
      ensure(record.decision === 'UPHOLD' && !record.appealed, 'CASE_APPEAL_NOT_AVAILABLE', 409);
      status = 'APPEALED'; patch = {reviewer: null, appealed: true}; break;
  }
  const rule = service.activeInstitutionalPolicy(now);
  const updated = {...record, ...patch, status, history: record.history.concat({
    action: p.action, by: actor.user_id, at_ms: now, reason: p.reason, evidence_reference: p.evidence_reference,
    policy_version: rule?.version ?? null, policy_hash: rule?.policy_hash ?? null
  })};
  tx.put(service.s.complianceCases, p.case_id, updated);
  return {subject: p.case_id, case: updated};
}

const proposalCommand = {
  ...spec(trader, {approval_id, command_type: choice(...approvalCommands), command_hash: S.hex64,
    expires_at_ms: integer(), command_payload: {type: 'object', additionalProperties: true}}, function(tx, actor, p, now) {
    const maker = this.assertParticipant(actor, exposure[p.command_type], now);
    ensure(['MAKER', 'BOTH'].includes(maker.membership.role), 'MAKER_AUTHORITY_REQUIRED', 403);
    ensure(!this.s.institutionalApprovals.has(p.approval_id) && p.expires_at_ms > now && p.expires_at_ms - now <= 86400000, 'APPROVAL_PROPOSAL_INVALID', 409);
    const draft = p.command_payload !== undefined;
    if (draft) ensure(organization(this, maker.organization_id).approval_count > 0, 'APPROVAL_NOT_REQUIRED', 409);
    const executionKey = approvalExecutionKey(p.approval_id);
    const commandHash = draft ? approvalBinding(actor, p.command_type, p.command_payload, executionKey) : p.command_hash;
    const record = {...p, command_hash: commandHash, organization_id: maker.organization_id, maker: maker.participant_id,
      maker_revision: maker.membership.revision, maker_review_revision: maker.revision, policy_hash: this.activeInstitutionalPolicy(now).policy_hash,
      signatures: [], consumed_at_ms: null};
    tx.put(this.s.institutionalApprovals, p.approval_id, record);
    return {subject: p.approval_id};
  }, ['approval_id', 'command_type', 'expires_at_ms']),
  validate(p) {
    ensure((p.command_payload === undefined) !== (p.command_hash === undefined), 'INVALID_INPUT:payload:APPROVAL_CONTENT', 400);
    if (p.command_payload !== undefined) this.validateApprovalPayload(p.command_type, p.command_payload);
  }
};

export const institutionalCommands = {
  PUBLISH_INSTITUTIONAL_POLICY: spec(admin, {rules: policySchema, effective_at_ms: integer(0)}, function(tx, actor, p, now) {
    ensure(p.effective_at_ms >= now && BigInt(p.rules.review_quantity_atoms) <= BigInt(p.rules.max_quantity_atoms)
      && SETTLEMENT_CURRENCIES.every(currency => BigInt(p.rules.review_notional_minor[currency]) <= BigInt(p.rules.max_notional_minor[currency])),
    'POLICY_INVALID', 409);
    ensure(!this.s.institutionalPolicies.has(p.rules.version), 'POLICY_VERSION_EXISTS', 409);
    const record = policyRecord(p.rules, p.effective_at_ms, this.s.institutionalPolicyLog.size + 1);
    tx.put(this.s.institutionalPolicies, record.version, p.rules);
    tx.put(this.s.institutionalPolicyLog, record.activation, record);
    return {subject: record.version, policy: record};
  }),
  ROLLBACK_INSTITUTIONAL_POLICY: spec(admin, {version: synthetic('POLICY'), effective_at_ms: integer(0), reason}, function(tx, actor, p, now) {
    const rules = this.s.institutionalPolicies.get(p.version);
    ensure(rules && p.effective_at_ms >= now, 'POLICY_ROLLBACK_INVALID', 409);
    const record = policyRecord(rules, p.effective_at_ms, this.s.institutionalPolicyLog.size + 1, this.activeInstitutionalPolicy(now)?.policy_hash ?? null);
    tx.put(this.s.institutionalPolicyLog, record.activation, record);
    return {subject: record.version, policy: record};
  }),
  REGISTER_ORGANIZATION: spec(admin, {organization_id, tenant_id: actorId, approval_count: integer(0, 3), quantity_limit_atoms: atoms}, function(tx, actor, p) {
    ensure(this.tenants.has(p.tenant_id) && !this.s.organizations.has(p.organization_id)
      && ![...this.s.organizations.values()].some(org => org.tenant_id === p.tenant_id), 'ORGANIZATION_REGISTRATION_BLOCKED', 409);
    tx.put(this.s.organizations, p.organization_id, {...p});
    return {subject: p.organization_id};
  }),
  REGISTER_PARTICIPANT: spec(admin, {participant_id, organization_id, user_id: actorId}, function(tx, actor, p, now) {
    const org = organization(this, p.organization_id);
    const key = participantKey({tenant_id: org.tenant_id, user_id: p.user_id});
    ensure(!this.s.participants.has(p.participant_id) && !this.s.participantSubjects.has(key), 'PARTICIPANT_EXISTS', 409);
    tx.put(this.s.participants, p.participant_id, {...p, tenant_id: org.tenant_id, status: 'UNVERIFIED', checks: {}, revision: 0,
      generation: 0, expires_at_ms: null, permissions: [], membership: null, risk_classification: null, updated_at_ms: now, history: []});
    tx.put(this.s.participantSubjects, key, p.participant_id);
    return {subject: p.participant_id};
  }),
  SET_PARTICIPANT_AUTHORITY: spec(admin, {participant_id, role: choice('MAKER', 'CHECKER', 'BOTH', 'REVOKED'),
    permissions: list(choice(...participantPermissions), 4), expires_at_ms: integer(), reason}, function(tx, actor, p, now) {
    const person = subject(this, p.participant_id);
    ensure(actor.tenant_id !== person.tenant_id, 'SELF_ADMINISTRATION_BLOCKED', 403);
    ensure(p.role === 'REVOKED' || p.expires_at_ms > now, 'AUTHORITY_ALREADY_EXPIRED', 409);
    const membership = {role: p.role, permissions: [...new Set(p.permissions)].sort(), expires_at_ms: p.expires_at_ms, changed_at_ms: now,
      revision: (person.membership?.revision ?? 0) + 1};
    tx.put(this.s.participants, p.participant_id, {...person, membership});
    return {subject: p.participant_id, membership};
  }),
  START_PARTICIPANT_REVIEW: spec(risk, {participant_id, reason}, function(tx, actor, p, now) {
    const person = syncExpiry(this, tx, subject(this, p.participant_id), actor, now);
    ensure(actor.tenant_id !== person.tenant_id, 'SELF_REVIEW_BLOCKED', 403);
    const pending = updateStatus(this, tx, person, 'PENDING', actor, now, p.reason);
    this.storeParticipant(tx, {...pending, generation: person.generation + 1, checks: {}, expires_at_ms: now + 86400000});
    return {subject: p.participant_id, generation: person.generation + 1};
  }),
  DECIDE_PARTICIPANT: spec(risk, {participant_id, action: choice('VERIFY', 'RESTRICT', 'RELEASE', 'REJECT', 'REVOKE'), reason,
    evidence_reference: S.hex64, risk_classification: choice('LOW', 'MEDIUM', 'HIGH')}, function(tx, actor, p, now) {
    const person = syncExpiry(this, tx, subject(this, p.participant_id), actor, now);
    ensure(actor.tenant_id !== person.tenant_id, 'SELF_REVIEW_BLOCKED', 403);
    const next = {VERIFY: 'VERIFIED', RESTRICT: 'RESTRICTED', RELEASE: 'VERIFIED', REJECT: 'REJECTED', REVOKE: 'REVOKED'}[p.action];
    if (p.action === 'RELEASE') ensure(person.status === 'RESTRICTED', 'PARTICIPANT_TRANSITION_BLOCKED', 409);
    if (p.action === 'VERIFY') ensure(['PENDING', 'REVIEW_REQUIRED'].includes(person.status), 'PARTICIPANT_TRANSITION_BLOCKED', 409);
    const approved = next === 'VERIFIED', checks = CHECKS.map(kind => person.checks[kind]);
    if (approved) ensure(checks.every(c => c?.outcome === 'CLEAR' && c.expires_at_ms > now), 'PARTICIPANT_VERIFICATION_INCOMPLETE', 409);
    const updated = updateStatus(this, tx, person, next, actor, now, p.reason, p.evidence_reference);
    this.storeParticipant(tx, {...updated, risk_classification: p.risk_classification,
      permissions: approved ? participantPermissions.slice() : [],
      expires_at_ms: approved ? Math.min(...checks.map(c => c.expires_at_ms)) : person.expires_at_ms});
    return {subject: p.participant_id, status: next};
  }),
  INGEST_VERIFICATION_EVENT: spec(['INTERNAL_EVENT_SOURCE'], {body: eventSchema}, function(tx, actor, {body}, now) {
    ensure(actor.user_id === 'internal:verification-mock' && actor.tenant_id === 'INTERNAL' && actor.roles.length === 1, 'VERIFICATION_SOURCE_BLOCKED', 403);
    const known = this.s.verificationEvents.get(body.event_id), hash = hashObject(body);
    if (known) {
      ensure(known === hash, 'VERIFICATION_EVENT_CONFLICT', 409);
      return {subject: body.event_id, status: 'DUPLICATE'};
    }
    const p = subject(this, body.participant_id);
    ensure(body.generation <= p.generation, 'VERIFICATION_GENERATION_UNKNOWN', 409);
    tx.put(this.s.verificationEvents, body.event_id, hash);
    const previous = p.checks[body.kind];
    if (body.generation !== p.generation || (previous && previous.sequence > body.sequence)) return {subject: body.event_id, status: 'STALE'};
    if (previous?.sequence === body.sequence) fail('VERIFICATION_SEQUENCE_CONFLICT', 409);
    ensure(['PENDING', 'REVIEW_REQUIRED', 'VERIFIED', 'RESTRICTED'].includes(effectiveStatus(p, now)), 'VERIFICATION_REVIEW_NOT_OPEN', 409);
    ensure(body.expires_at_ms > now && body.expires_at_ms - now <= 90 * 86400000, 'VERIFICATION_EXPIRY_INVALID', 409);
    const updated = {...p, revision: p.revision + 1, checks: {...p.checks, [body.kind]: {
      sequence: body.sequence, outcome: body.outcome, expires_at_ms: body.expires_at_ms, evidence_reference: body.evidence_reference, provider_id: body.provider_id
    }}};
    if (p.status === 'VERIFIED') updated.expires_at_ms = Math.min(p.expires_at_ms, body.expires_at_ms);
    this.storeParticipant(tx, updated);
    if (body.outcome !== 'CLEAR') {
      if (p.status === 'PENDING' || p.status === 'VERIFIED') updateStatus(this, tx, updated, 'REVIEW_REQUIRED', actor, now, 'SIGNAL_REVIEW', body.evidence_reference);
      this.openComplianceCase(tx, p, actor, now, body.evidence_reference, 'SIGNAL_REVIEW');
    }
    return {subject: body.event_id, status: 'APPLIED'};
  }),
  PROPOSE_INSTITUTIONAL_APPROVAL: proposalCommand,
  SIGN_INSTITUTIONAL_APPROVAL: spec(trader, {approval_id}, function(tx, actor, p, now) {
    const checker = this.assertParticipant(actor, null, now), approval = this.s.institutionalApprovals.get(p.approval_id);
    ensure(approval?.organization_id === checker.organization_id, 'APPROVAL_NOT_FOUND', 404);
    ensure(checker.membership.permissions.includes(exposure[approval.command_type]), 'DELEGATED_PERMISSION_BLOCKED', 403);
    ensure(['CHECKER', 'BOTH'].includes(checker.membership.role), 'CHECKER_AUTHORITY_REQUIRED', 403);
    ensure(approval.maker !== checker.participant_id && !approval.signatures.some(s => s.participant_id === checker.participant_id), 'SELF_OR_DUPLICATE_APPROVAL', 403);
    ensure(approval.expires_at_ms > now && approval.consumed_at_ms === null && approval.signatures.length < 3, 'APPROVAL_NOT_OPEN', 409);
    const signatures = approval.signatures.concat({participant_id: checker.participant_id, revision: checker.membership.revision, review_revision: checker.revision, at_ms: now});
    tx.update(this.s.institutionalApprovals, p.approval_id, {signatures});
    return {subject: p.approval_id, approvals: signatures.length};
  }),
  ACT_ON_COMPLIANCE_CASE: spec(['TRADER', 'RISK_OFFICER'], {case_id, action: choice('ASSIGN', 'ESCALATE', 'RESTRICT', 'CLEAR', 'UPHOLD', 'APPEAL', 'ADD_EVIDENCE'),
    reason, evidence_reference: S.hex64, restriction_expires_at_ms: integer()}, function(tx, actor, p, now) {
    return caseTransition(this, tx, actor, p, now);
  }, ['case_id', 'action', 'reason', 'evidence_reference']),
  MAINTAIN_MARKET: spec(['SYSTEM_MAINTENANCE'], {}, function(tx, actor, p, now) {
    const expired = this.participantExpiry.takeDue(tx, now).sort();
    for (const id of expired) syncExpiry(this, tx, subject(this, id), actor, now);
    const result = {subject: 'market-maintenance', closed: this.sweepExpiredRfqs(tx, now), expired_participants: expired};
    // Version 3 also expires unexecuted DvP settlements and moves unconfirmed ones to RECONCILIATION_REQUIRED.
    return this.executionVersion >= 3 ? Object.assign(result, this.sweepDvp(tx, actor, now)) : result;
  })
};

export const institutionalCommandNames = Object.freeze(Object.keys(institutionalCommands));
export const commandSecurity = Object.freeze(Object.assign(
  Object.fromEntries(Object.entries(exposure).map(([name, permission]) => [name, Object.freeze({kind: 'EXPOSURE', permission})])),
  Object.fromEntries(reductions.map(name => [name, Object.freeze({kind: 'REDUCTION'})])),
  Object.fromEntries(privileged.map(name => [name, Object.freeze({kind: 'PRIVILEGED'})])),
  Object.fromEntries(infrastructure.concat(institutionalCommandNames).map(name => [name, Object.freeze({kind: 'CONTROL'})]))
));

export function approvalBinding(actor, type, payload, idempotencyKey) {
  return hashObject({schema: 'nftm-institutional-approval/1', tenant_id: actor.tenant_id, user_id: actor.user_id,
    type, payload, idempotency_key: idempotencyKey});
}

const complianceCaseId = (participant, evidence, why) =>
  'SYN-CASE-' + hashObject([participant, evidence, why]).slice(0, 32).toUpperCase();

export const institutionalMethods = {
  rebuildParticipantExpiryIndex() {
    this.participantExpiry = new DeadlineIndex();
    const tx = new Tx();
    for (const p of this.s.participants.values()) {
      if (expirable.has(p.status)) this.participantExpiry.update(tx, p.participant_id, p.expires_at_ms);
    }
    tx.commit();
  },
  storeParticipant(tx, p) {
    tx.put(this.s.participants, p.participant_id, p);
    this.participantExpiry.update(tx, p.participant_id, expirable.has(p.status) ? p.expires_at_ms : null);
  },
  activeInstitutionalPolicy(now) {
    let active = null;
    for (const policy of this.s.institutionalPolicyLog.values()) {
      if (policy.effective_at_ms <= now && (!active || active.effective_at_ms <= policy.effective_at_ms)) active = policy;
    }
    return active;
  },
  participantFor(actor) {
    return this.s.participants.get(this.s.participantSubjects.get(participantKey(actor)));
  },
  assertParticipant(actor, permission, now) {
    const p = this.participantFor(actor);
    const policy = this.activeInstitutionalPolicy(now);
    if (permission) assertParticipantEligible(p, permission, now, policy);
    else assertParticipantEligible(p, p?.permissions[0], now, policy);
    const m = p.membership;
    ensure(m && m.role !== 'REVOKED' && m.expires_at_ms > now, 'MEMBERSHIP_NOT_AUTHORIZED', 403);
    if (permission) ensure(m.permissions.includes(permission), 'DELEGATED_PERMISSION_BLOCKED', 403);
    for (const id of this.s.institutionalActivity.get('cases:' + p.participant_id) ?? []) {
      ensure(!(this.s.complianceCases.get(id).restriction_expires_at_ms > now), 'PARTICIPANT_CASE_RESTRICTED', 403);
    }
    return p;
  },
  consumeInstitutionalApproval(tx, actor, type, payload, key, approvalId, now, participant) {
    const org = organization(this, participant.organization_id);
    if (!approvalCommands.includes(type)) return;
    ensure(['MAKER', 'BOTH'].includes(participant.membership.role), 'MAKER_AUTHORITY_REQUIRED', 403);
    if (org.approval_count === 0) return;
    const a = this.s.institutionalApprovals.get(approvalId);
    ensure(a?.organization_id === org.organization_id && a.maker === participant.participant_id, 'APPROVAL_REQUIRED', 403);
    ensure(a.command_type === type && a.command_hash === approvalBinding(actor, type, payload, key), 'APPROVAL_COMMAND_MISMATCH', 403);
    ensure(a.expires_at_ms > now && a.consumed_at_ms === null && a.maker_revision === participant.membership.revision && a.maker_review_revision === participant.revision
      && a.policy_hash === this.activeInstitutionalPolicy(now).policy_hash, 'APPROVAL_NOT_OPEN', 403);
    ensure(this.validInstitutionalSignatures(a, now) >= org.approval_count, 'APPROVAL_QUORUM_REQUIRED', 403);
    tx.update(this.s.institutionalApprovals, approvalId, {consumed_at_ms: now});
  },
  validInstitutionalSignatures(approval, now) {
    let valid = 0;
    for (const signature of approval.signatures) {
      const checker = subject(this, signature.participant_id);
      if (checker.organization_id !== approval.organization_id || checker.membership?.revision !== signature.revision || checker.revision !== signature.review_revision) continue;
      try {
        this.assertParticipant(checker, exposure[approval.command_type], now);
        valid++;
      } catch (error) {
        if (!(error instanceof MarketError) || error.status !== 403) throw error;
      }
    }
    return valid;
  },
  institutionalApprovalQueue(actor, now = Math.max(this.clock(), this.lastInstitutionalTime)) {
    const p = this.participantFor(actor);
    if (!p) return [];
    this.assertParticipant(actor, null, now);
    const org = organization(this, p.organization_id), policy = this.activeInstitutionalPolicy(now);
    return [...this.s.institutionalApprovals.values()].reverse()
      .filter(a => a.command_payload !== undefined && a.organization_id === org.organization_id && p.membership.permissions.includes(exposure[a.command_type]))
      .map(a => {
        const maker = subject(this, a.maker);
        const valid = this.validInstitutionalSignatures(a, now);
        const status = a.consumed_at_ms !== null ? 'CONSUMED' : a.expires_at_ms <= now ? 'EXPIRED'
          : a.policy_hash !== policy?.policy_hash || a.maker_revision !== maker.membership?.revision || a.maker_review_revision !== maker.revision ? 'INVALIDATED'
          : valid >= org.approval_count ? 'APPROVED' : 'PENDING';
        return {
          approval_id: a.approval_id, command_type: a.command_type, command_payload: structuredClone(a.command_payload), command_hash: a.command_hash,
          status, required: org.approval_count, valid, expires_at_ms: a.expires_at_ms, own: a.maker === p.participant_id,
          signed: a.signatures.some(signature => signature.participant_id === p.participant_id)
        };
      });
  },
  institutionalApprovalCommand(actor, approvalId) {
    const participant = this.participantFor(actor), approval = this.s.institutionalApprovals.get(approvalId);
    ensure(participant && approval?.maker === participant.participant_id && approval.command_payload !== undefined, 'APPROVAL_NOT_FOUND', 404);
    return {type: approval.command_type, payload: structuredClone(approval.command_payload),
      idempotency_key: approvalExecutionKey(approvalId), approval_id: approvalId};
  },
  openComplianceCase(tx, p, actor, now, evidence, why, riskRef = null) {
    const policy = this.activeInstitutionalPolicy(now);
    const key = 'cases:' + p.participant_id;
    const caseIds = this.s.institutionalActivity.get(key) ?? [];
    const id = complianceCaseId(p.participant_id, evidence, why);
    if (this.s.complianceCases.has(id)) return id;
    tx.put(this.s.complianceCases, id, {case_id: id, participant_id: p.participant_id, status: 'OPEN', reviewer: null, prior_reviewer: null, risk_evaluation_ref: riskRef,
      restriction_expires_at_ms: null, decision: null, appealed: false, history: [{action: 'OPEN', by: actor.user_id, at_ms: now, reason: why,
        evidence_reference: evidence, policy_version: policy?.version ?? null, policy_hash: policy?.policy_hash ?? null}]});
    tx.put(this.s.institutionalActivity, key, caseIds.concat(id));
    return id;
  },
  checkInstitutionalCommand(tx, actor, type, payload, key, approvalId, now) {
    const guard = commandSecurity[type];
    ensure(guard, 'COMMAND_SECURITY_CLASSIFICATION_REQUIRED', 500);
    if (actor.roles.some(role => role === 'MARKET_ADMIN' || role === 'RISK_OFFICER')) {
      ensure(this.tenants.get(actor.tenant_id)?.kind === 'OPERATOR', 'OPERATOR_TENANT_REQUIRED', 403);
    }
    const policy = this.activeInstitutionalPolicy(now);
    if (guard.kind !== 'EXPOSURE' || (type === 'RETRY_SETTLEMENT' && actor.roles.includes('MARKET_ADMIN'))) {
      if (policy && guard.kind !== 'CONTROL') this.recordPolicyDecision(tx, actor, type, key, now, policy, null, guard.kind);
      return;
    }
    const p = this.assertParticipant(actor, guard.permission, now);
    if (type === 'APPROVE_DISTRIBUTION_POLICY') {
      ensure(['CHECKER', 'BOTH'].includes(p.membership.role), 'CHECKER_AUTHORITY_REQUIRED', 403);
    } else {
      ensure(['MAKER', 'BOTH'].includes(p.membership.role), 'MAKER_AUTHORITY_REQUIRED', 403);
    }
    this.recordPolicyDecision(tx, actor, type, key, now, policy, p, guard.kind);
    this.consumeInstitutionalApproval(tx, actor, type, payload, key, approvalId, now, p);
    const asset = this.s.assets.get(payload.asset_id);
    if (payload.quantity && asset) {
      const quantity = parseScaled(payload.quantity, asset.quantity_decimals, 'INVALID_QUANTITY');
      ensure(quantity <= BigInt(organization(this, p.organization_id).quantity_limit_atoms), 'ORGANIZATION_TRADING_LIMIT', 403);
      const price = payload.price ?? payload.limit_price;
      this.checkInstitutionalRisk(tx, actor, p, now, {
        quantity, asset, currency: payload.currency ?? null, price: price ? parseAmount(price, payload.currency) : undefined,
        counterparty: null, trade: null, valuationType: type
      }, approvalBinding(actor, type, payload, key));
    }
  },
  recordPolicyDecision(tx, actor, type, key, now, policy, p, operation) {
    const ref = hashObject(['policy-command', actor.tenant_id, actor.user_id, type, key]);
    tx.put(this.s.institutionalDecisions, ref, {schema: 'nftm-command-policy-decision/1', at_ms: now, type, operation,
      policy_version: policy.version, policy_hash: policy.policy_hash, participant_id: p?.participant_id ?? null,
      participant_revision: p?.revision ?? null, authority_revision: p?.membership?.revision ?? null, decision: 'ALLOW'});
  },
  checkInstitutionalRisk(tx, actor, p, now, {quantity, asset, counterparty, trade, currency, price, buyer, seller, valuationType}, key) {
    const policy = this.activeInstitutionalPolicy(now);
    const activityKey = 'trades:' + p.participant_id;
    const history = (this.s.institutionalActivity.get(activityKey) ?? []).filter(item => item.at_ms > now - 3600000);
    const assetHistory = this.s.institutionalActivity.get('asset:' + asset.asset_id) ?? [];
    const reference = currency && assetHistory.findLast(item => item.currency === currency);
    const difference = reference && price !== undefined ? (price >= BigInt(reference.price) ? price - BigInt(reference.price) : BigInt(reference.price) - price) : 0n;
    const deviation = reference && BigInt(reference.price) > 0n ? difference * 10000n / BigInt(reference.price) : 0n;
    const reversal = counterparty && assetHistory.findLast(item => item.buyer === seller && item.seller === buyer);
    const inbound = counterparty && assetHistory.findLast(item => item.buyer === seller && item.seller !== buyer);
    const cycle = inbound && assetHistory.findLast(item => item.buyer === inbound.seller && item.seller === buyer && item.at_ms <= inbound.at_ms);
    const value = price === undefined ? null : notional(price, quantity, asset.quantity_decimals).toString();
    const fact = {quantity_atoms: quantity.toString(), notional_minor: value, currency: currency ?? null, frequency: history.length, deviation_bps: Number(deviation > 1_000_000n ? 1_000_000n : deviation),
      same_organization: Boolean(counterparty && counterparty.organization_id === p.organization_id), reversal: Boolean(reversal), cycle: Boolean(cycle),
      unusual_transfer: Boolean(valuationType && ['RETIRE', 'REQUEST_RETIREMENT'].includes(valuationType)) && quantity >= BigInt(policy.review_quantity_atoms),
      authority_age_ms: now - p.membership.changed_at_ms, evidence_references: [asset.evidence.package_hash, reference?.trade_id, reversal?.trade_id, cycle?.trade_id].filter(Boolean)};
    const evaluation = evaluateRisk(policy, fact);
    const decision = {at_ms: now, participant_id: p.participant_id, fact, evaluation, trade_id: trade ?? null};
    const digest = hashObject([actor.tenant_id, actor.user_id, key, decision]);
    if (evaluation.recommended_action === 'BLOCK') fail('TRANSACTION_RISK_BLOCK', 409, {digest, decision});
    if (evaluation.recommended_action === 'HUMAN_REVIEW') {
      const fingerprint = hashObject([key, p.participant_id, p.revision, p.membership.revision, policy.policy_hash,
        asset.asset_id, quantity.toString(), price?.toString() ?? null, evaluation.reason_codes, fact.evidence_references]);
      const caseId = complianceCaseId(p.participant_id, fingerprint, 'SIGNAL_REVIEW');
      const review = this.s.complianceCases.get(caseId);
      const resolvedAt = review?.history.findLast(entry => entry.action === 'CLEAR')?.at_ms;
      if (review?.status !== 'RESOLVED' || review.decision !== 'CLEAR' || now - resolvedAt >= 86400000) {
        fail('TRANSACTION_RISK_HUMAN_REVIEW', 409, {digest, decision, fingerprint});
      }
      decision.human_review = caseId;
    }
    tx.put(this.s.institutionalDecisions, digest, decision);
  },
  institutionalOrderAllowed(order, now) {
    try {
      const p = this.assertParticipant({user_id: order.user_id, tenant_id: order.tenant}, 'TRADE', now);
      return ['MAKER', 'BOTH'].includes(p.membership.role)
        && (order.authority_revision === undefined || order.authority_revision === p.membership.revision);
    } catch (error) {
      if (!(error instanceof MarketError) || error.status !== 403) throw error;
      return false;
    }
  },
  assertInstitutionalFill(tx, buy, sell, asset, fill, now) {
    const purchase = this.assertParticipant({user_id: buy.user_id, tenant_id: buy.tenant}, 'TRADE', now);
    const sale = this.assertParticipant({user_id: sell.user_id, tenant_id: sell.tenant}, 'TRADE', now);
    ensure(this.institutionalOrderAllowed(buy, now) && this.institutionalOrderAllowed(sell, now), 'ORDER_AUTHORITY_CHANGED', 403);
    for (const p of [purchase, sale]) {
      ensure(fill.quantity <= BigInt(organization(this, p.organization_id).quantity_limit_atoms), 'ORGANIZATION_TRADING_LIMIT', 403);
    }
    const tradeId = 'TRD-' + String(this.s.counters.trade + 1).padStart(6, '0');
    const tradeBinding = hashObject([asset.asset_id, buy.order_id, sell.order_id, buy.remaining.toString(), sell.remaining.toString()]);
    const buyer = purchase.organization_id, seller = sale.organization_id;
    this.checkInstitutionalRisk(tx, purchase, purchase, now,
      {quantity: fill.quantity, asset, counterparty: sale, trade: tradeId, currency: buy.currency, price: fill.price, buyer, seller}, tradeBinding);
    this.checkInstitutionalRisk(tx, sale, sale, now,
      {quantity: fill.quantity, asset, counterparty: purchase, trade: tradeId, currency: sell.currency, price: fill.price, buyer, seller}, tradeBinding);
    const record = {at_ms: now, trade_id: tradeId, buyer: purchase.organization_id, seller: sale.organization_id, price: fill.price.toString(), currency: buy.currency};
    for (const key of ['trades:' + purchase.participant_id, 'trades:' + sale.participant_id, 'asset:' + asset.asset_id]) {
      const recent = (this.s.institutionalActivity.get(key) ?? []).filter(item => item.at_ms > now - 3600000).slice(-1000);
      tx.put(this.s.institutionalActivity, key, recent.concat({...record}));
    }
  },
  institutionalSettlementAllowed(settlement, now) {
    const trade = this.s.trades.get(settlement.trade_id);
    try {
      for (const id of [trade.buy_order_id, trade.sell_order_id]) {
        const order = this.s.orders.get(id);
        this.assertParticipant({user_id: order.user_id, tenant_id: order.tenant}, 'TRADE', now);
      }
      return true;
    } catch (error) {
      if (!(error instanceof MarketError) || error.status !== 403) throw error;
      return false;
    }
  },
  recordInstitutionalRiskRejection(tx, actor, error, now) {
    if (!['TRANSACTION_RISK_HUMAN_REVIEW', 'TRANSACTION_RISK_BLOCK'].includes(error.code)) return;
    const {digest, decision, fingerprint} = error.detail;
    tx.put(this.s.institutionalDecisions, digest, decision);
    if (error.code === 'TRANSACTION_RISK_HUMAN_REVIEW') this.openComplianceCase(tx, subject(this, decision.participant_id), actor, now, fingerprint, 'SIGNAL_REVIEW', digest);
  },
  institutionalView(actor) {
    const participant = this.participantFor(actor);
    if (!participant) return {participant: null, cases: [], organization: null};
    const cases = (this.s.institutionalActivity.get('cases:' + participant.participant_id) ?? []).map(id => this.s.complianceCases.get(id));
    return structuredClone({participant: {...participant, effective_status: effectiveStatus(participant, Math.max(this.clock(), this.lastInstitutionalTime))},
      organization: organization(this, participant.organization_id), cases});
  }
};
