/**
 * Event listener and reconciliation adapter between the research DvP contract and the market (method D).
 *
 * poll() reads the canonical chain of the in-process model and produces settlement notices in the market's own format
 * (NOTICE_SCHEMA): ACCEPTED when the settlement is opened, INCLUDED when the Settled event is in a block, CONFIRMED with
 * the final fields once it has `depth` confirmations, and REORGED_OUT when an event it reported is no longer on the
 * canonical chain. Before reporting anything it compares the on-chain terms (amount, quantity, context hash) with the
 * market's record; a settlement whose terms differ gets no notices at all and is reported as a binding mismatch, so the
 * market's own timeout moves it to RECONCILIATION_REQUIRED instead of settling on wrong terms.
 *
 * statement() lists what the chain shows, in the reconciliation engine's statement format.
 * Confirmation depth on this model is a parameter, not a property of any real network.
 */
import {bytes32ToLabel} from './abi.mjs';

export const LISTENER_PROVIDER_ID = 'local-evm-research';
export const externalRefOf = idHex => 'local-evm-' + idHex.replace(/^0x/, '');

export function createChainListener({chain, dvp, depth = 2, providerId = LISTENER_PROVIDER_ID, settlementOf, lastSequence = () => 0}) {
  const tracked = new Map();          // dvp_id -> {accepted, included_block, final, reported_ref}
  const sequences = new Map();
  const next = id => { const n = Math.max(sequences.get(id) || 0, lastSequence(id)) + 1; sequences.set(id, n); return n; };
  const notice = (rec, kind, fields = {}) => {
    const seq = next(rec.dvp_id);
    return {notice_id: 'SYN-STN-' + rec.dvp_id + '-EVM-' + String(seq).padStart(4, '0'), provider_id: providerId, dvp_id: rec.dvp_id, instruction_id: rec.instruction_id, sequence: seq, kind, ...fields};
  };
  /** The market record's terms against the opened settlement on chain. */
  function binding(rec, opened) {
    const problems = [];
    if (BigInt(opened.amount) !== BigInt(rec.amount_minor)) problems.push('AMOUNT');
    if (BigInt(opened.quantity) !== BigInt(rec.quantity_atoms)) problems.push('QUANTITY');
    if (opened.contextHash.replace(/^0x/, '') !== rec.context_hash) problems.push('CONTEXT_HASH');
    return problems;
  }
  return {
    poll() {
      const notices = [], mismatches = [];
      const opened = new Map(chain.events({address: dvp.address, name: 'SettlementOpened'}).map(e => [e.args.id, e]));
      const settled = new Map(chain.events({address: dvp.address, name: 'Settled'}).map(e => [e.args.id, e]));
      for (const [idHex, o] of opened) {
        const dvpId = bytes32ToLabel(idHex), rec = settlementOf(dvpId);
        if (!rec || !rec.instruction_id) { mismatches.push({dvp_id: dvpId, problems: ['NO_INSTRUCTED_SETTLEMENT']}); continue; }
        const problems = binding(rec, o.args);
        if (problems.length) { mismatches.push({dvp_id: dvpId, problems}); continue; }
        const t = tracked.get(dvpId) || {accepted: false, included_block: null, final: false};
        tracked.set(dvpId, t);
        const full = {...rec, dvp_id: dvpId};
        if (!t.accepted) { t.accepted = true; notices.push(notice(full, 'ACCEPTED')); }
        const s = settled.get(idHex), ref = externalRefOf(idHex);
        if (!s) {
          if (t.included_block !== null) { notices.push(notice(full, 'REORGED_OUT', {external_ref: ref, confirmations: 0})); t.included_block = null; t.final = false; }
          continue;
        }
        const confirmations = Number(chain.head - s.block + 1n);
        if (t.included_block !== s.block) { t.included_block = s.block; t.final = false; notices.push(notice(full, 'INCLUDED', {external_ref: ref, confirmations})); }
        if (!t.final && confirmations >= depth) {
          t.final = true;
          notices.push(notice(full, 'CONFIRMED', {external_ref: ref, confirmations, amount_minor: String(s.args.amount), quantity_atoms: String(s.args.quantity)}));
        }
      }
      // A settlement that was reported and whose opening itself was reorganised away.
      for (const [dvpId, t] of tracked) {
        const idHex = [...opened.keys()].find(k => bytes32ToLabel(k) === dvpId);
        if (!idHex && t.included_block !== null) {
          const rec = settlementOf(dvpId);
          notices.push(notice({...rec, dvp_id: dvpId}, 'REORGED_OUT', {external_ref: externalRefOf(chainId(dvpId)), confirmations: 0}));
          t.included_block = null; t.final = false;
        }
      }
      return {notices, binding_mismatches: mismatches};
    },
    statement(asOfMs) {
      const items = [];
      for (const e of chain.events({address: dvp.address, name: 'Settled'})) {
        const confirmations = Number(chain.head - e.block + 1n);
        items.push({external_ref: externalRefOf(e.args.id), dvp_id: bytes32ToLabel(e.args.id), amount_minor: String(e.args.amount), quantity_atoms: String(e.args.quantity),
          status: confirmations >= depth ? 'FINAL' : 'PENDING'});
      }
      for (const e of chain.events({address: dvp.address, name: 'Refunded'})) items.push({external_ref: externalRefOf(e.args.id), dvp_id: bytes32ToLabel(e.args.id), status: 'REVERTED'});
      return {provider_id: providerId, as_of_ms: asOfMs, items};
    }
  };
}
const chainId = label => '0x' + Buffer.from(label, 'ascii').toString('hex').padEnd(64, '0');
