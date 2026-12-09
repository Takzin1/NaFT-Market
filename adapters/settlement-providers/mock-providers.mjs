/**
 * Phase IV — mock settlement providers for DvP methods B, C and D, and the other provider interfaces.
 *
 * Deterministic and in memory: no clock, no randomness, no network, no keys. Each mock keeps its own record of
 * what it "did", so its statement can disagree with the market's ledger when a failure is injected. That is the
 * point: reconciliation compares two independent records. Nothing here is a real escrow agent, registry, issuer,
 * wallet, custodian or bank, and nothing holds or moves value.
 *
 * Integration status (see docs/STABLECOIN_ADAPTER.md): every provider here is MOCK or LOCAL_RESEARCH. JPYC is listed
 * as a candidate only, with the single fact checked against a primary source; it is not integrated.
 */
import {fail, ensure} from '../../packages/shared/errors.mjs';
import {sha256Hex} from '../../packages/shared/canonical.mjs';
import {assertImplements} from './interfaces.mjs';

export const MOCK_BOUNDARY = 'Mock provider of the research sandbox. Synthetic records only: no transfer, custody, registry entry, bank payment or chain transaction happens.';
/** Scenarios a mock provider can be asked to play for one settlement (failure injection included). */
export const PROVIDER_SCENARIOS = Object.freeze(['ACCEPT', 'INCLUDE', 'CONFIRM', 'FINALIZE', 'REJECT', 'REVERT_FINAL', 'TIMEOUT', 'UNKNOWN', 'REORG',
  'DUPLICATE', 'REORDER', 'CONFLICT', 'AMOUNT_MISMATCH', 'DOUBLE_PAY', 'UNKNOWN_TX']);
const FAILURES = Object.freeze({REJECTED: 'DEFINITIVE', REVERTED_FINAL: 'DEFINITIVE', INSUFFICIENT_FUNDS: 'DEFINITIVE', RATE_LIMITED: 'RETRYABLE', UNAVAILABLE: 'RETRYABLE', TIMEOUT: 'UNKNOWN', UNKNOWN: 'UNKNOWN'});

/** Candidates for a real JPY-linked settlement unit. Listing one here is not an integration and not an endorsement. */
export const SETTLEMENT_UNIT_CANDIDATES = Object.freeze([Object.freeze({
  name: 'JPYC', status: 'CANDIDATE_NOT_INTEGRATED',
  verified: Object.freeze([Object.freeze({fact: 'ＪＰＹＣ株式会社 appears in the FSA register of funds transfer service providers (資金移動業者登録一覧, as of 令和8年10月31日): 関東財務局長 第00099号, registered 令和7年8月18日.',
    source: 'https://www.fsa.go.jp/menkyo/menkyoj/shikin_idou.pdf', checked: '2026-12-09'})]),
  not_verified: Object.freeze(['Business type column of the register (not legible in the text extraction).', 'Token contracts, chains, decimals, terms of use and any API: the issuer site returned HTTP 403 to this environment, so nothing about them is assumed.']),
  integration: 'NONE: no address, chain ID, RPC endpoint or key exists in this repository; the testnet allowlist stays empty.'
})]);

const ref = (provider, instruction) => 'syn-' + provider + '-' + sha256Hex(provider + '|' + instruction).slice(0, 20);

/**
 * One mock transfer provider. `layer` says which statement it produces ('payment' or 'registry'); `finality` is EXPLICIT
 * (only FINALIZED is final) or DEPTH (k confirmations, method D).
 */
export function createMockTransferProvider({provider_id, method, layer, finality = {kind: 'EXPLICIT'}, interfaces = ['SettlementProvider'], integration = 'MOCK', boundary = MOCK_BOUNDARY}) {
  ensure(['payment', 'registry'].includes(layer), 'PROVIDER_LAYER_INVALID', 500);
  const transfers = new Map(), extra = [];
  const notice = (t, kind, fields = {}) => {
    t.seq += 1;
    const body = {notice_id: 'SYN-STN-' + t.dvp_id + '-' + String(t.seq).padStart(4, '0'), provider_id, dvp_id: t.dvp_id, instruction_id: t.instruction_id, sequence: t.seq, kind, ...fields};
    t.last = body;
    return body;
  };
  const finalFields = (t, amount = t.amount_minor) => ({external_ref: t.external_ref, amount_minor: amount, quantity_atoms: t.quantity_atoms});
  const provider = {
    descriptor: Object.freeze({provider_id, method, layer, finality, interfaces: Object.freeze(interfaces.slice()), integration, real_value: false, network: 'NONE', boundary}),
    /** Idempotent per instruction_id. A second, different instruction for the same settlement is refused: the provider never pays twice. */
    requestTransfer(instruction) {
      ensure(instruction && instruction.provider_id === provider_id, 'PROVIDER_MISMATCH', 409);
      const known = transfers.get(instruction.dvp_id);
      if (known) {
        ensure(known.instruction_id === instruction.instruction_id, 'PROVIDER_SECOND_INSTRUCTION_REFUSED', 409);
        return {status: 'DUPLICATE_DELIVERY_IGNORED', external_ref: known.external_ref, deliveries: ++known.deliveries};
      }
      const t = {dvp_id: instruction.dvp_id, instruction_id: instruction.instruction_id, amount_minor: String(instruction.amount_minor), quantity_atoms: String(instruction.quantity_atoms),
        participant_ref: instruction.participant_ref ?? null, external_ref: ref(provider_id, instruction.instruction_id), status: 'SUBMITTED', confirmations: 0, seq: 0, last: null, deliveries: 1, paid_amount: null};
      transfers.set(t.dvp_id, t);
      return {status: 'ACCEPTED_FOR_PROCESSING', external_ref: t.external_ref, deliveries: 1};
    },
    /**
     * Play one scenario for a settlement and return the notices the provider would send (possibly none).
     * `lastSequence` lets a restarted mock continue after the sequence the market already recorded.
     */
    step(dvpId, scenario, {lastSequence = 0, depth = finality.depth ?? 2} = {}) {
      ensure(PROVIDER_SCENARIOS.includes(scenario), 'PROVIDER_SCENARIO_UNKNOWN', 400);
      const t = transfers.get(dvpId);
      ensure(t, 'PROVIDER_TRANSFER_UNKNOWN', 404);
      t.seq = Math.max(t.seq, lastSequence);
      switch (scenario) {
        case 'ACCEPT': return [notice(t, 'ACCEPTED')];
        case 'INCLUDE': t.status = 'INCLUDED'; t.confirmations = 1; return [notice(t, 'INCLUDED', {external_ref: t.external_ref, confirmations: 1})];
        case 'CONFIRM': {
          t.confirmations += 1;
          const isFinal = finality.kind === 'DEPTH' && t.confirmations >= depth;
          if (isFinal) { t.status = 'FINAL'; t.paid_amount = t.amount_minor; }
          return [notice(t, 'CONFIRMED', {confirmations: t.confirmations, ...(isFinal ? finalFields(t) : {external_ref: t.external_ref})})];
        }
        case 'FINALIZE': t.status = 'FINAL'; t.paid_amount = t.amount_minor; return [notice(t, finality.kind === 'DEPTH' ? 'CONFIRMED' : 'FINALIZED', {...finalFields(t), ...(finality.kind === 'DEPTH' ? {confirmations: Math.max(depth, t.confirmations)} : {})})];
        case 'AMOUNT_MISMATCH': {
          const wrong = String(BigInt(t.amount_minor) - 1n);
          t.status = 'FINAL'; t.paid_amount = wrong;
          return [notice(t, 'FINALIZED', finalFields(t, wrong))];
        }
        case 'REJECT': t.status = 'REVERTED'; return [notice(t, 'REJECTED')];
        case 'REVERT_FINAL': t.status = 'REVERTED'; return [notice(t, 'REVERTED_FINAL', {external_ref: t.external_ref})];
        case 'TIMEOUT': t.status = 'UNKNOWN'; return [notice(t, 'TIMEOUT')];
        case 'UNKNOWN': t.status = 'UNKNOWN'; return [notice(t, 'UNKNOWN')];
        case 'REORG': t.status = 'SUBMITTED'; t.confirmations = 0; return [notice(t, 'REORGED_OUT', {external_ref: t.external_ref, confirmations: 0})];
        case 'DUPLICATE': ensure(t.last, 'PROVIDER_NOTHING_TO_REPEAT', 409); return [structuredClone(t.last)];
        case 'REORDER': {
          // Two fresh notices that the network delivers in reverse order: the later INCLUDED first, the earlier ACCEPTED after it.
          // Only for a transfer that is still submitted, so that no sequence number is reused and nothing is invented about the past.
          ensure(t.status === 'SUBMITTED', 'PROVIDER_NOTHING_TO_REORDER', 409);
          const earlier = notice(t, 'ACCEPTED');
          t.status = 'INCLUDED'; t.confirmations = 1;
          const later = notice(t, 'INCLUDED', {external_ref: t.external_ref, confirmations: 1});
          return [later, earlier];
        }
        case 'CONFLICT': ensure(t.last, 'PROVIDER_NOTHING_TO_CONTRADICT', 409); return [{...structuredClone(t.last), kind: t.last.kind === 'UNKNOWN' ? 'TIMEOUT' : 'UNKNOWN'}];
        case 'DOUBLE_PAY': extra.push({external_ref: t.external_ref + '-2', dvp_id: t.dvp_id, amount_minor: t.amount_minor, quantity_atoms: t.quantity_atoms, status: 'FINAL'}); return [];
        case 'UNKNOWN_TX': extra.push({external_ref: ref(provider_id, 'unknown-' + extra.length), amount_minor: '1', quantity_atoms: '1', status: 'FINAL', ...(t.participant_ref ? {participant_ref: t.participant_ref} : {})}); return [];
      }
      return [];
    },
    getStatus(dvpId) { const t = transfers.get(dvpId); return t ? {dvp_id: dvpId, status: t.status, confirmations: t.confirmations, external_ref: t.external_ref} : null; },
    getTransaction(externalRef) { const t = [...transfers.values()].find(x => x.external_ref === externalRef); return t ? {external_ref: t.external_ref, dvp_id: t.dvp_id, status: t.status, amount_minor: t.paid_amount ?? t.amount_minor} : null; },
    getFinality(externalRef) { const t = [...transfers.values()].find(x => x.external_ref === externalRef); return {final: !!t && t.status === 'FINAL', basis: finality.kind === 'DEPTH' ? 'CONFIRMATION_DEPTH_' + (finality.depth ?? 2) + '_PROBABILISTIC' : 'EXPLICIT_FINAL_NOTICE'}; },
    estimateFee() { return {fee_minor: '0', basis: 'MOCK_ASSUMPTION_NO_PROVIDER_FEE'}; },
    getBalance() { return {amount_minor: '0', basis: 'MOCK_PROVIDER_HOLDS_NO_BALANCE'}; },
    getBlockNumber() { return finality.kind === 'DEPTH' ? Math.max(0, ...[...transfers.values()].map(t => t.confirmations)) : null; },
    classifyFailure(code) { return FAILURES[code] ?? 'UNKNOWN'; },
    /** The provider's own record of every transfer, in the statement format of the reconciliation engine. */
    statement(asOfMs) {
      const status = {SUBMITTED: 'PENDING', INCLUDED: 'PENDING', FINAL: 'FINAL', REVERTED: 'REVERTED', UNKNOWN: 'UNKNOWN'};
      const items = [...transfers.values()].map(t => ({external_ref: t.external_ref, dvp_id: t.dvp_id, status: status[t.status],
        ...(layer === 'payment' ? {amount_minor: t.paid_amount ?? t.amount_minor} : {}), ...(layer === 'registry' || method === 'ONCHAIN_LOCAL' ? {quantity_atoms: t.quantity_atoms} : {})}));
      return {provider_id, as_of_ms: asOfMs, items: items.concat(extra.map(x => {
        const item = {...x};
        if (layer !== 'payment') delete item.amount_minor;
        if (layer !== 'registry' && method !== 'ONCHAIN_LOCAL') delete item.quantity_atoms;
        return item;
      }))};
    }
  };
  for (const i of interfaces) assertImplements(provider, i);
  return provider;
}

/** The provider set used by the sandbox server and the tests. Method A has no external provider. */
export function createMockProviderSet() {
  return {
    ESCROW: createMockTransferProvider({provider_id: 'mock-escrow-agent', method: 'ESCROW', layer: 'payment', interfaces: ['SettlementProvider', 'StablecoinProvider']}),
    EXTERNAL_REGISTRY: createMockTransferProvider({provider_id: 'mock-registry-transfer', method: 'EXTERNAL_REGISTRY', layer: 'registry'}),
    ONCHAIN_LOCAL: createMockTransferProvider({provider_id: 'local-evm-research', method: 'ONCHAIN_LOCAL', layer: 'payment', finality: {kind: 'DEPTH', depth: 2},
      interfaces: ['SettlementProvider', 'BlockchainProvider'], integration: 'LOCAL_RESEARCH',
      boundary: 'Local research chain model inside this process (the Solidity contracts in contracts/ run on an in-process EVM in their own tests). No public network, no key, no value.'})
  };
}

/** Wallet: addresses are derived labels for synthetic participants. The sandbox holds no key, so it can never sign. */
export function createMockWalletProvider({balanceOf = () => 0n} = {}) {
  const p = {
    descriptor: Object.freeze({provider_id: 'mock-wallet', interfaces: Object.freeze(['WalletProvider']), integration: 'MOCK', real_value: false, network: 'NONE', boundary: MOCK_BOUNDARY + ' No private key, seed or signing capability exists.'}),
    addressOf(participantId) { ensure(/^SYN-P-/.test(participantId), 'SYNTHETIC_PARTICIPANT_REQUIRED', 400); return 'synthetic-wallet:' + sha256Hex('wallet|' + participantId).slice(0, 40); },
    getBalance(account, unit) { return {amount_minor: String(balanceOf(account, unit)), basis: 'INTERNAL_LEDGER_MIRROR'}; },
    canSign() { return false; }
  };
  return assertImplements(p, 'WalletProvider');
}

/** Custody is not offered by the sandbox. The interface exists so that a request for custody fails closed. */
export function createRefusingCustodyProvider() {
  const p = {
    descriptor: Object.freeze({provider_id: 'custody-not-offered', interfaces: Object.freeze(['CustodyProvider']), integration: 'MOCK', real_value: false, network: 'NONE',
      boundary: 'The research sandbox does not hold assets or funds for anyone. Every custody request is refused.'}),
    custodyStatus() { return {offered: false, reason: 'CUSTODY_NOT_OFFERED_BY_RESEARCH_SANDBOX'}; },
    requestTransfer() { fail('CUSTODY_NOT_OFFERED', 403); }
  };
  return assertImplements(p, 'CustodyProvider');
}

/** Fiat (SIM-JPY) bank transfer mock for the payment leg. Same deterministic core as the other mocks. */
export function createMockFiatProvider() {
  return createMockTransferProvider({provider_id: 'mock-jpy-bank-transfer', method: 'ESCROW', layer: 'payment', interfaces: ['FiatSettlementProvider'],
    boundary: MOCK_BOUNDARY + ' SIM-JPY is a simulated unit; no bank, Zengin message or account exists.'});
}
