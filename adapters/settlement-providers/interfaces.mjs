/**
 * Phase IV — settlement provider interfaces.
 *
 * Six interfaces separate what the market asks of the outside world. Every implementation in this repository is a
 * mock or a local research component; none connects to a bank, an issuer, a registry, a custodian or a public chain.
 * A provider describes itself with a descriptor, and `assertImplements` checks the operations and the boundary
 * statement before the market uses it.
 *
 * Operations (the names are the contract; arguments are plain JSON with integer strings for amounts):
 *   getBalance(account, unit)            balance as the provider sees it
 *   requestTransfer(instruction)         submit one instruction; idempotent per instruction_id
 *   getStatus(dvp_id | ref)              the provider's current view of one transfer
 *   getTransaction(external_ref)         one transfer record, or null
 *   getFinality(external_ref)            {final: boolean, basis}
 *   estimateFee(amount_minor)            {fee_minor, basis} — a research assumption, never a quote
 *   statement(as_of_ms)                  {provider_id, as_of_ms, items} for three-layer reconciliation
 *   classifyFailure(code)                RETRYABLE | DEFINITIVE | UNKNOWN (UNKNOWN is never retried automatically)
 */
import {fail} from '../../packages/shared/errors.mjs';

export const PROVIDER_INTERFACES = Object.freeze({
  SettlementProvider: Object.freeze(['requestTransfer', 'getStatus', 'getTransaction', 'getFinality', 'estimateFee', 'statement', 'classifyFailure']),
  StablecoinProvider: Object.freeze(['getBalance', 'requestTransfer', 'getStatus', 'getTransaction', 'getFinality', 'estimateFee', 'statement', 'classifyFailure']),
  BlockchainProvider: Object.freeze(['getBlockNumber', 'getTransaction', 'getFinality', 'estimateFee', 'classifyFailure']),
  WalletProvider: Object.freeze(['addressOf', 'getBalance', 'canSign']),
  CustodyProvider: Object.freeze(['custodyStatus', 'requestTransfer']),
  FiatSettlementProvider: Object.freeze(['requestTransfer', 'getStatus', 'estimateFee', 'statement', 'classifyFailure'])
});
export const FAILURE_CLASSES = Object.freeze(['RETRYABLE', 'DEFINITIVE', 'UNKNOWN']);
/** Integration states a descriptor may declare. Nothing in this repository is INTEGRATED. */
export const INTEGRATION_STATES = Object.freeze(['MOCK', 'LOCAL_RESEARCH', 'CANDIDATE_NOT_INTEGRATED']);

export function assertImplements(provider, interfaceName) {
  const ops = PROVIDER_INTERFACES[interfaceName];
  if (!ops) fail('PROVIDER_INTERFACE_UNKNOWN', 500);
  const d = provider && provider.descriptor;
  if (!d || !d.interfaces || !d.interfaces.includes(interfaceName)) fail('PROVIDER_INTERFACE_NOT_DECLARED:' + interfaceName, 500);
  if (!INTEGRATION_STATES.includes(d.integration) || d.real_value !== false || typeof d.boundary !== 'string' || d.boundary.length < 20) fail('PROVIDER_BOUNDARY_INVALID', 500);
  for (const op of ops) if (typeof provider[op] !== 'function') fail('PROVIDER_OPERATION_MISSING:' + interfaceName + '.' + op, 500);
  return provider;
}
