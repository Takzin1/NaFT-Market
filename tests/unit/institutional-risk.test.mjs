import test from 'node:test';
import assert from 'node:assert/strict';
import {BASE_POLICY, evaluateRisk, policyRecord} from '../../packages/participant-trust-engine/policy.mjs';

test('versioned risk thresholds distinguish quantity, notional, velocity and behavioral evidence', () => {
  const policy = policyRecord(BASE_POLICY, 1, 1);
  const base = {quantity_atoms: '1', currency: 'SIM-USDC', notional_minor: '1', frequency: 0, deviation_bps: 0, authority_age_ms: 60000,
    evidence_references: ['SYN-EVIDENCE-REFERENCE']};
  assert.equal(evaluateRisk(policy, base).recommended_action, 'ALLOW');
  const flagged = evaluateRisk(policy, {...base, quantity_atoms: '10000', frequency: 30, deviation_bps: 3000, same_organization: true,
    notional_minor: '50000000001', authority_age_ms: 59999, cycle: true, reversal: true, unusual_transfer: true});
  assert.deepEqual(flagged.reason_codes, [
    'NOTIONAL_LIMIT', 'UNUSUAL_NOTIONAL', 'RECENT_AUTHORITY_HIGH_NOTIONAL', 'UNUSUAL_VOLUME', 'UNUSUAL_FREQUENCY', 'PRICE_DEVIATION',
    'SELF_TRADE', 'CIRCULAR_TRADE', 'WASH_TRADING_INDICATOR', 'UNUSUAL_VALUE_TRANSFER', 'RECENT_AUTHORITY_HIGH_VOLUME'
  ]);
  assert.equal(flagged.recommended_action, 'BLOCK');
  assert.equal(flagged.policy_hash, policy.policy_hash);
  assert.equal(evaluateRisk(policy, {...base, cycle: true}).recommended_action, 'HUMAN_REVIEW');
  const cleared = evaluateRisk(policy, {...base, notional_minor: policy.max_notional_minor[base.currency]});
  assert.equal(cleared.reason_codes.includes('NOTIONAL_LIMIT'), false);
});
