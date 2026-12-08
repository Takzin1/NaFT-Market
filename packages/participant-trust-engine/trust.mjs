import {ensure} from '../shared/errors.mjs';

export const CHECKS = Object.freeze(['KYC', 'KYB', 'AML', 'SANCTIONS', 'PEP', 'BENEFICIAL_OWNERSHIP']);
export const PARTICIPANT_STATES = Object.freeze([
  'UNVERIFIED', 'PENDING', 'VERIFIED', 'REVIEW_REQUIRED', 'RESTRICTED', 'EXPIRED', 'REJECTED', 'REVOKED'
]);

const transitions = Object.freeze({
  UNVERIFIED: ['PENDING', 'REVOKED'],
  PENDING: ['VERIFIED', 'REVIEW_REQUIRED', 'REJECTED', 'REVOKED', 'EXPIRED'],
  VERIFIED: ['PENDING', 'REVIEW_REQUIRED', 'RESTRICTED', 'EXPIRED', 'REVOKED'],
  REVIEW_REQUIRED: ['PENDING', 'VERIFIED', 'RESTRICTED', 'REJECTED', 'EXPIRED', 'REVOKED'],
  RESTRICTED: ['PENDING', 'VERIFIED', 'EXPIRED', 'REVOKED'],
  EXPIRED: ['PENDING', 'REVOKED'],
  REJECTED: ['PENDING', 'REVOKED'],
  REVOKED: []
});

export const participantKey = actor => JSON.stringify([actor.tenant_id, actor.user_id]);

export function effectiveStatus(participant, now) {
  if (!participant) return 'UNVERIFIED';
  const expirable = ['VERIFIED', 'PENDING', 'REVIEW_REQUIRED', 'RESTRICTED'].includes(participant.status);
  return expirable && now >= participant.expires_at_ms ? 'EXPIRED' : participant.status;
}

export function transition(participant, next, {now, by, reason, evidence, policy}) {
  ensure(transitions[participant.status].includes(next), 'PARTICIPANT_TRANSITION_BLOCKED', 409);
  return {...participant, status: next, revision: participant.revision + 1, updated_at_ms: now,
    history: participant.history.concat({from: participant.status, to: next, at_ms: now, by, reason,
      evidence_reference: evidence ?? null, policy_version: policy?.version ?? null, policy_hash: policy?.policy_hash ?? null})};
}

export function assertParticipantEligible(participant, permission, now, policy) {
  const status = effectiveStatus(participant, now);
  ensure(status === 'VERIFIED', 'PARTICIPANT_' + status, 403);
  ensure(policy, 'INSTITUTIONAL_POLICY_REQUIRED', 403);
  ensure(policy.risk_classes.includes(participant.risk_classification), 'PARTICIPANT_RISK_BLOCKED', 403);
  ensure(participant.permissions.includes(permission), 'PARTICIPANT_PERMISSION_BLOCKED', 403);
  ensure(CHECKS.every(kind => {
    const check = participant.checks[kind];
    return check?.outcome === 'CLEAR' && now < check.expires_at_ms;
  }), 'PARTICIPANT_VERIFICATION_INCOMPLETE', 403);
  return participant;
}
