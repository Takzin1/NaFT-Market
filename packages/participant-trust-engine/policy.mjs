import {parseAmount} from '../shared/money.mjs';
import {hashObject} from '../shared/canonical.mjs';

export const BASE_POLICY = Object.freeze({
  version: 'SYN-POLICY-V1',
  risk_classes: Object.freeze(['LOW', 'MEDIUM']),
  max_quantity_atoms: '100000',
  review_quantity_atoms: '10000',
  max_frequency: 30,
  max_notional_minor: Object.freeze({'SIM-USDC': '50000000000', 'SIM-JPYC': parseAmount('5000000', 'SIM-JPYC').toString(), 'SIM-JPY': '5000000'}),
  review_notional_minor: Object.freeze({'SIM-USDC': '10000000000', 'SIM-JPYC': parseAmount('1000000', 'SIM-JPYC').toString(), 'SIM-JPY': '1000000'}),
  reference_deviation_bps: 3000,
  review_score: 40,
  recent_authority_ms: 60_000
});

export function policyRecord(rules, now, revision, rollbackOf = null) {
  const body = {schema: 'nftm-institutional-policy/1', effective_at_ms: now, activation: revision, rollback_of: rollbackOf, ...structuredClone(rules)};
  return {...body, policy_hash: hashObject(body)};
}

export function evaluateRisk(policy, fact) {
  const triggers = [];
  const record = (condition, code, points, measured, threshold) => {
    if (condition) triggers.push({code, points, measured, threshold});
  };
  const quantity = BigInt(fact.quantity_atoms);
  const deviation = fact.deviation_bps ?? 0;
  const notional = BigInt(fact.notional_minor ?? '0');
  const maxNotional = policy.max_notional_minor[fact.currency];
  const reviewNotional = policy.review_notional_minor[fact.currency];
  record(quantity > BigInt(policy.max_quantity_atoms), 'TRADE_LIMIT', 100, fact.quantity_atoms, policy.max_quantity_atoms);
  record(maxNotional !== undefined && notional > BigInt(maxNotional), 'NOTIONAL_LIMIT', 100, fact.notional_minor, maxNotional);
  record(reviewNotional !== undefined && notional >= BigInt(reviewNotional), 'UNUSUAL_NOTIONAL', 25, fact.notional_minor, reviewNotional);
  record(fact.authority_age_ms < policy.recent_authority_ms && reviewNotional !== undefined && notional >= BigInt(reviewNotional),
    'RECENT_AUTHORITY_HIGH_NOTIONAL', 35, fact.authority_age_ms, policy.recent_authority_ms);
  record(quantity >= BigInt(policy.review_quantity_atoms), 'UNUSUAL_VOLUME', 25, fact.quantity_atoms, policy.review_quantity_atoms);
  record(fact.frequency >= policy.max_frequency, 'UNUSUAL_FREQUENCY', 35, fact.frequency, policy.max_frequency);
  record(deviation >= policy.reference_deviation_bps, 'PRICE_DEVIATION', 25, deviation, policy.reference_deviation_bps);
  record(fact.same_organization, 'SELF_TRADE', 100, true, false);
  record(Boolean(fact.cycle), 'CIRCULAR_TRADE', 45, Boolean(fact.cycle), false);
  record(Boolean(fact.reversal), 'WASH_TRADING_INDICATOR', 45, Boolean(fact.reversal), false);
  record(Boolean(fact.unusual_transfer), 'UNUSUAL_VALUE_TRANSFER', 35, Boolean(fact.unusual_transfer), false);
  record(fact.authority_age_ms < policy.recent_authority_ms && quantity >= BigInt(policy.review_quantity_atoms),
    'RECENT_AUTHORITY_HIGH_VOLUME', 35, fact.authority_age_ms, policy.recent_authority_ms);
  const score = Math.min(100, triggers.reduce((total, rule) => total + rule.points, 0));
  return {schema: 'nftm-transaction-risk/1', score, level: score >= policy.review_score ? 'HIGH' : score ? 'MEDIUM' : 'LOW',
    reason_codes: triggers.map(rule => rule.code), triggered_rules: triggers,
    evidence_references: fact.evidence_references.slice(), policy_version: policy.version, policy_hash: policy.policy_hash,
    recommended_action: triggers.some(rule => ['TRADE_LIMIT', 'NOTIONAL_LIMIT', 'SELF_TRADE'].includes(rule.code)) ? 'BLOCK'
      : score >= policy.review_score ? 'HUMAN_REVIEW' : 'ALLOW'};
}
