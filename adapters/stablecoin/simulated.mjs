/**
 * Simulated stablecoin settlement adapter (default and only enabled mode).
 *
 * Settles inside the internal double-entry ledger in SIM-USDC / SIM-JPYC. No chain, no
 * wallet, no custody, no real token. Failure injection lets tests exercise retries.
 */
import {SETTLEMENT_CURRENCIES, CURRENCIES} from '../../packages/shared/money.mjs';

export const SIMULATED_TOKENS = Object.freeze(SETTLEMENT_CURRENCIES.map(code => Object.freeze({
  code, decimals: CURRENCIES[code].decimals, peg_reference: CURRENCIES[code].peg_reference, label: CURRENCIES[code].label,
  chain: null, contract_address: null, issuer: 'NFTM sandbox (simulated)', real_token: false
})));

export function createSimulatedAdapter() {
  return Object.freeze({
    mode: 'SIMULATED', real_value_transfer: false, tokens: SIMULATED_TOKENS,
    /** Decide the outcome of one attempt. `failNext` is a counter owned by the market state. */
    attempt({failureInjection}) {
      if (failureInjection > 0) return {status: 'FAILED_RETRYABLE', reason: 'SIMULATED_FAILURE_INJECTED'};
      return {status: 'SETTLED', reference: 'SIMULATED_INTERNAL_LEDGER'};
    }
  });
}
