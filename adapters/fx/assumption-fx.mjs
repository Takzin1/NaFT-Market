/**
 * FX / peg source adapter. Only `USER_ASSUMPTION_NOT_MARKET_DATA` exists: values are typed
 * by the market admin, carry a timestamp, expiry and confidence, and are labelled as
 * assumptions everywhere. No live FX or oracle is connected.
 */
import {deepFreeze} from '../../packages/shared/canonical.mjs';

export const FX_SOURCE = 'USER_ASSUMPTION_NOT_MARKET_DATA';
export const DEFAULT_SANDBOX_FEEDS = deepFreeze({
  fx: {rate: '150.00', source: FX_SOURCE, ttl_ms: 24 * 3600 * 1000, confidence: 'LOW'},
  pegs: [
    {currency: 'SIM-USDC', value: '1.00', source: FX_SOURCE, ttl_ms: 24 * 3600 * 1000, confidence: 'LOW'},
    {currency: 'SIM-JPYC', value: '1.00', source: FX_SOURCE, ttl_ms: 24 * 3600 * 1000, confidence: 'LOW'},
    {currency: 'SIM-JPY', value: '1.00', source: FX_SOURCE, ttl_ms: 24 * 3600 * 1000, confidence: 'LOW'}
  ]
});
