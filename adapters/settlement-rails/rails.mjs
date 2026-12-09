/**
 * Simulated payout rails for producer distributions (P82). Every rail is a simulation inside the
 * internal ledger: no bank connection, no Zengin message, no chain, no wallet, no custody, no key.
 *
 *   SIM-JPY-LEDGER      internal yen ledger, immediate
 *   SIM-ZENGIN-TRANSFER workflow of a domestic bank transfer: cutoff, business days, T+0/T+1,
 *                       sent -> arrival notice, 組戻し (recall) before the arrival notice.
 *                       It reproduces neither the Zengin message format nor any bank's terms.
 *   SIM-JPYC, SIM-USDC  simulated token transfers (no chain ID, no contract, never submitted)
 *
 * The cutoff and the rules below are research assumptions that can be changed in this file;
 * they are not presented as industry standards or as any bank's or issuer's terms.
 */
import {fail} from '../../packages/shared/errors.mjs';
import {CURRENCIES} from '../../packages/shared/money.mjs';
import {deepFreeze} from '../../packages/shared/canonical.mjs';

/** Error classes a rail reports. RETRYABLE outcomes keep the funds in the payout account. */
export const RAIL_ERROR_CLASSES = deepFreeze({
  SIMULATED_FAILURE_INJECTED: {retryable: true, meaning: 'Failure injected by a test or the market admin'},
  PRICING_HALTED: {retryable: true, meaning: 'The 1:1 yen assumption for a simulated token is not usable (peg or feed problem)'},
  NOT_A_BUSINESS_DAY: {retryable: true, meaning: 'Bank-transfer rail does not execute on a non-business day'},
  RAIL_CURRENCY_MISMATCH: {retryable: false, meaning: 'The rail cannot carry this currency'},
  REAL_TRANSFER_FORBIDDEN: {retryable: false, meaning: 'Any real transfer, chain transaction or custody is out of scope'}
});

export const RAILS = deepFreeze({
  'SIM-JPY-LEDGER': {rail_id: 'SIM-JPY-LEDGER', label_ja: '模擬の円台帳（即時）', kind: 'INTERNAL_YEN_LEDGER', currencies: ['SIM-JPY'], payout_unit_decimals: 0,
    value_rules: ['IMMEDIATE'], cutoff_jst: null, finality: 'IMMEDIATE_ON_EXECUTION', confirmation: 'AUTOMATIC', reversible_after_send: false,
    chain_id: null, contract_identifier: null, simulated: true, real_value_transfer: false},
  'SIM-ZENGIN-TRANSFER': {rail_id: 'SIM-ZENGIN-TRANSFER', label_ja: '模擬の銀行振込（全銀の手順を模擬、接続なし）', kind: 'BANK_TRANSFER_WORKFLOW_SIMULATION', currencies: ['SIM-JPY', 'SIM-JPYC'], payout_unit_decimals: 0,
    value_rules: ['T0', 'T1'], cutoff_jst: '15:00', finality: 'ON_SIMULATED_ARRIVAL_NOTICE', confirmation: 'ARRIVAL_NOTICE_SIMULATED', reversible_after_send: true,
    chain_id: null, contract_identifier: null, simulated: true, real_value_transfer: false,
    note: 'Simulates the steps of a domestic bank transfer. No Zengin message format and no bank connection. The 15:00 JST cutoff is a research assumption.'},
  'SIM-JPYC': {rail_id: 'SIM-JPYC', label_ja: '模擬の円建てトークン SIM-JPYC（JPYC ではない）', kind: 'SIMULATED_STABLECOIN_TRANSFER', currencies: ['SIM-JPYC'], payout_unit_decimals: 18,
    value_rules: ['IMMEDIATE'], cutoff_jst: null, finality: 'SIMULATED_IMMEDIATE', confirmation: 'AUTOMATIC', reversible_after_send: false,
    chain_id: null, contract_identifier: null, simulated: true, real_value_transfer: false},
  'SIM-USDC': {rail_id: 'SIM-USDC', label_ja: '模擬のドル建てトークン SIM-USDC（USDC ではない。比較用）', kind: 'SIMULATED_STABLECOIN_TRANSFER', currencies: ['SIM-USDC'], payout_unit_decimals: 6,
    value_rules: ['IMMEDIATE'], cutoff_jst: null, finality: 'SIMULATED_IMMEDIATE', confirmation: 'AUTOMATIC', reversible_after_send: false,
    chain_id: null, contract_identifier: null, simulated: true, real_value_transfer: false}
});
export const RAIL_IDS = Object.freeze(Object.keys(RAILS));
/** Default rail per settlement currency: yen first, so producers need no token knowledge. */
export const DEFAULT_RAIL = Object.freeze({'SIM-JPY': 'SIM-ZENGIN-TRANSFER', 'SIM-JPYC': 'SIM-ZENGIN-TRANSFER', 'SIM-USDC': 'SIM-USDC'});

export function rail(id) {
  const r = Object.prototype.hasOwnProperty.call(RAILS, id) ? RAILS[id] : null;
  if (!r) fail('UNKNOWN_RAIL', 400);
  return r;
}
/** Minor units of `currency` per payout unit of `railId` (1, or 10^18 for whole yen from SIM-JPYC). */
export function payoutUnit(railId, currency) {
  const r = rail(railId), c = CURRENCIES[currency];
  if (!c || !r.currencies.includes(currency)) fail('RAIL_CURRENCY_MISMATCH', 400);
  return c.decimals > r.payout_unit_decimals ? 10n ** BigInt(c.decimals - r.payout_unit_decimals) : 1n;
}
/** True when the payout is shown as yen while the ledger holds a simulated token (1:1 assumption). */
export function crossUnit(railId, currency) { return railId === 'SIM-ZENGIN-TRANSFER' && currency === 'SIM-JPYC'; }

/**
 * Simulated stablecoin rail interface (SIM-JPYC, SIM-USDC). It describes what a real adapter
 * would have to provide — unit, decimals, chain ID, contract identifier, instruction, status,
 * finality, error classes, audit events — and fills every network field with null. It has no
 * RPC client, no signing and no key handling, and it never submits anything.
 */
export function createSimulatedStablecoinRail(railId) {
  const r = rail(railId);
  if (r.kind !== 'SIMULATED_STABLECOIN_TRANSFER') fail('NOT_A_STABLECOIN_RAIL', 400);
  const code = r.currencies[0];
  return Object.freeze({
    rail_id: r.rail_id, unit: code, decimals: CURRENCIES[code].decimals, chain_id: null, contract_identifier: null, simulated: true, real_value_transfer: false,
    statuses: Object.freeze(['INSTRUCTION_CREATED', 'EXECUTED_SIMULATED', 'FAILED_RETRYABLE']), finality: r.finality, error_classes: RAIL_ERROR_CLASSES,
    buildInstruction({payout_id, amount_minor, beneficiary_ref}) {
      if (!/^PAY-[0-9]{6,}$/.test(payout_id || '') || typeof amount_minor !== 'bigint' || amount_minor <= 0n || !/^PRD-[0-9]{6,}$/.test(beneficiary_ref || '')) fail('INVALID_INSTRUCTION', 400);
      return {status: 'INSTRUCTION_CREATED', rail_id: r.rail_id, unit: code, amount_minor: amount_minor.toString(), beneficiary: {producer_ref: beneficiary_ref, account: 'SIMULATED_ACCOUNT_NO_REAL_ACCOUNT'},
        chain_id: null, contract_identifier: null, submitted: false};
    },
    auditEvent(kind, fields) { return Object.assign({event: 'RAIL_' + kind, rail_id: r.rail_id, simulated: true}, fields); },
    submitToNetwork() { fail('REAL_TRANSFER_FORBIDDEN', 403); }
  });
}

/**
 * Outcome of one execution attempt. `failures` is the market-owned injection counter for the rail.
 * Bank-transfer rail: SENT (waiting for the simulated arrival notice). Others: PAID at once.
 */
export function attemptPayout({railId, failures, businessDay, pricingOk}) {
  const r = rail(railId);
  if (r.value_rules.includes('T0') && !businessDay) return {status: 'FAILED_RETRYABLE', error_class: 'NOT_A_BUSINESS_DAY', consume_failure: false};
  if (pricingOk === false) return {status: 'FAILED_RETRYABLE', error_class: 'PRICING_HALTED', consume_failure: false};
  if (failures > 0) return {status: 'FAILED_RETRYABLE', error_class: 'SIMULATED_FAILURE_INJECTED', consume_failure: true};
  return r.confirmation === 'ARRIVAL_NOTICE_SIMULATED' ? {status: 'SENT_AWAITING_ARRIVAL'} : {status: 'PAID'};
}
