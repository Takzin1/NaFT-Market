/**
 * Settlement engine: mode selection and settlement amounts.
 *
 * Modes: SIMULATED (default, the only mode the market can settle with), TESTNET (interface
 * and gates only, cannot settle), PRODUCTION (no implementation; always refused). The mode
 * is chosen in code by the market constructor; environment variables are never read.
 */
import {fail} from '../shared/errors.mjs';
import {notional, feeBps} from '../shared/money.mjs';
import {createSimulatedAdapter} from '../../adapters/stablecoin/simulated.mjs';
import {createTestnetAdapter} from '../../adapters/stablecoin/testnet.mjs';

export const SETTLEMENT_MODES = Object.freeze(['SIMULATED', 'TESTNET']);

export function createSettlementAdapter(mode = 'SIMULATED', options = {}) {
  if (mode === 'SIMULATED') return createSimulatedAdapter();
  if (mode === 'TESTNET') return createTestnetAdapter(options);
  if (mode === 'PRODUCTION') fail('PRODUCTION_SETTLEMENT_NOT_IMPLEMENTED', 403);
  fail('UNKNOWN_SETTLEMENT_MODE', 400);
}
export function assertMarketCanSettleWith(adapter) {
  if (!adapter || adapter.mode !== 'SIMULATED' || adapter.real_value_transfer !== false) fail('ONLY_SIMULATED_SETTLEMENT_IS_ENABLED', 403);
  return adapter;
}

/**
 * Amounts for one fill. Fees are computed on cumulative notional so that the sum of fees
 * over partial fills equals the fee on the total (rounded UP once), which keeps the buyer's
 * reservation sufficient and the ledger exact.
 */
export function fillAmounts({price, quantity, quantityDecimals, buyerFeeBps, sellerFeeBps, buyerCumNotional, buyerFeesCharged, sellerCumNotional, sellerFeesCharged}) {
  const n = notional(price, quantity, quantityDecimals);
  if (n <= 0n) fail('NOTIONAL_ROUNDS_TO_ZERO', 409);
  const buyerFee = feeBps(buyerCumNotional + n, buyerFeeBps) - buyerFeesCharged;
  const sellerFee = feeBps(sellerCumNotional + n, sellerFeeBps) - sellerFeesCharged;
  if (sellerFee > n) fail('FEE_EXCEEDS_NOTIONAL', 409);
  return {notional: n, buyer_fee: buyerFee, seller_fee: sellerFee, buyer_pays: n + buyerFee, seller_receives: n - sellerFee};
}
/** Maximum the buyer can owe for a limit order: notional at the limit plus fee, both rounded as in fillAmounts. */
export function buyReservation(limitPrice, quantity, quantityDecimals, buyerFeeBps) {
  const n = notional(limitPrice, quantity, quantityDecimals);
  if (n <= 0n) fail('NOTIONAL_ROUNDS_TO_ZERO', 409);
  return n + feeBps(n, buyerFeeBps);
}
