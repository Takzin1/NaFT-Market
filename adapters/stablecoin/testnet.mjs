/**
 * Testnet settlement adapter — interface and safety gates only. NOT ENABLED.
 *
 * It never sends a transaction: this repository contains no RPC client, signing code or
 * key handling. It exists so that the gates a future testnet integration must pass are
 * explicit and tested:
 *   1. an approval object passed in code (environment variables are ignored),
 *   2. a token allowlist whose entries were verified against the issuer's current
 *      official documentation (chain ID, contract address, decimals, issuer, terms),
 *   3. chain ID equality between the wallet, the allowlist entry and the approval.
 * The shipped allowlist is EMPTY on purpose: no network or contract was verified from
 * official issuer sources in this work, so every token reports UNAVAILABLE.
 */
import {readFileSync} from 'node:fs';
import {fail} from '../../packages/shared/errors.mjs';

const ALLOWLIST_URL = new URL('./testnet-allowlist.json', import.meta.url);

export function loadTestnetAllowlist(url = ALLOWLIST_URL) {
  const list = JSON.parse(readFileSync(url, 'utf8'));
  if (list.schema !== 'nftm-testnet-token-allowlist/1' || !Array.isArray(list.tokens)) fail('INVALID_TESTNET_ALLOWLIST', 500);
  for (const t of list.tokens) {
    const ok = typeof t.symbol === 'string' && Number.isSafeInteger(t.chain_id) && t.chain_id > 0 && /^0x[0-9a-fA-F]{40}$/.test(t.contract_address || '') &&
      Number.isSafeInteger(t.decimals) && typeof t.issuer === 'string' && typeof t.official_source_url === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.verified_on || '') && t.testnet === true;
    if (!ok) fail('INVALID_TESTNET_ALLOWLIST_ENTRY', 500);
  }
  return list;
}

export function createTestnetAdapter({approval, allowlist = loadTestnetAllowlist()} = {}) {
  const approved = !!approval && approval.scope === 'TESTNET_ONLY' && typeof approval.approved_by === 'string' && approval.approved_by.length > 0 &&
    Number.isSafeInteger(approval.chain_id) && /^\d{4}-\d{2}-\d{2}T/.test(approval.approved_at || '');
  function token(symbol, chainId) {
    if (!approved) return {status: 'UNAVAILABLE', reason: 'TESTNET_NOT_APPROVED'};
    const entry = allowlist.tokens.find(t => t.symbol === symbol && t.chain_id === chainId);
    if (!entry) return {status: 'UNAVAILABLE', reason: allowlist.tokens.length ? 'TOKEN_NOT_ALLOWLISTED' : 'ALLOWLIST_EMPTY_NO_VERIFIED_OFFICIAL_SOURCE'};
    if (chainId !== approval.chain_id) return {status: 'UNAVAILABLE', reason: 'CHAIN_ID_NOT_APPROVED'};
    return {status: 'AVAILABLE', token: entry};
  }
  return Object.freeze({
    mode: 'TESTNET', enabled: false, real_value_transfer: false,
    tokenStatus: token,
    /** Validates a wallet connection descriptor; no wallet library is bundled. */
    verifyWallet({chain_id, address}) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(address || '')) return {status: 'REJECTED', reason: 'INVALID_ADDRESS'};
      if (!approved || chain_id !== approval.chain_id) return {status: 'REJECTED', reason: 'CHAIN_ID_MISMATCH_OR_NOT_APPROVED'};
      return {status: 'ACCEPTED_FOR_INTENT_ONLY'};
    },
    /** A transfer intent is a description for a human to review; it is never signed or sent here. */
    buildTransferIntent({symbol, chain_id, to, amount_minor}) {
      const t = token(symbol, chain_id);
      if (t.status !== 'AVAILABLE') return t;
      if (!/^0x[0-9a-fA-F]{40}$/.test(to || '') || !/^[1-9][0-9]*$/.test(amount_minor || '')) return {status: 'REJECTED', reason: 'INVALID_INTENT'};
      return {status: 'INTENT_ONLY_NOT_SUBMITTED', chain_id, contract_address: t.token.contract_address, to, amount_minor};
    },
    simulate() { return {status: 'NOT_IMPLEMENTED', reason: 'NO_RPC_CLIENT_IN_REPOSITORY'}; },
    trackTransaction() { return {status: 'NOT_IMPLEMENTED', reason: 'NO_RPC_CLIENT_IN_REPOSITORY'}; },
    reconcile() { return {status: 'NOT_IMPLEMENTED', reason: 'NO_RPC_CLIENT_IN_REPOSITORY'}; }
  });
}
