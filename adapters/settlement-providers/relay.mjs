/**
 * Phase IV — settlement relay between the market journal and the (mock) providers.
 *
 * Outbox pattern: an instruction exists once, in the journal, when EXECUTE_DVP_SETTLEMENT commits. The relay delivers
 * it to the provider at least once (after a restart, on every maintenance tick) and the provider deduplicates by
 * instruction_id. The relay never creates an instruction and never re-executes a settlement: delivery is not execution.
 *
 * Notices come back through `ingest`, which the server wires to the HMAC-signed internal endpoint. The relay is not
 * journaled itself; everything it causes is (the notices).
 */
import {ensure} from '../../packages/shared/errors.mjs';
import {IN_FLIGHT} from '../../packages/settlement-engine/dvp.mjs';

export function createSettlementRelay({market, providers, ingest}) {
  const providerFor = st => providers[st.method];
  const lastSequence = id => Math.max(0, ...[...market.s.dvpNotices.values()].filter(n => n.dvp_id === id).map(n => n.sequence));
  const instructionOf = st => {
    const buyer = market.participantFor({user_id: st.buyer_user, tenant_id: st.buyer_tenant});
    return {provider_id: st.provider_id, dvp_id: st.dvp_id, instruction_id: st.instruction.instruction_id, amount_minor: st.buyer_pays.toString(), quantity_atoms: st.quantity.toString(),
      participant_ref: buyer ? buyer.participant_id : null};
  };
  return {
    /** Deliver every executed instruction that has an external provider (idempotent). Returns one line per delivery. */
    deliverPending() {
      const out = [];
      for (const st of market.s.dvpSettlements.values()) {
        if (!st.instruction || !IN_FLIGHT.includes(st.status) || !providerFor(st)) continue;
        const r = providerFor(st).requestTransfer(instructionOf(st));
        out.push({dvp_id: st.dvp_id, instruction_id: st.instruction.instruction_id, delivery: r.status});
      }
      return out;
    },
    /** Sandbox operation: have the provider of one settlement play a scenario and pass its notices to the market. */
    step(dvpId, scenario) {
      const st = market.s.dvpSettlements.get(dvpId);
      ensure(st && st.instruction, 'DVP_NOT_EXECUTED', 409);
      const provider = providerFor(st);
      ensure(provider, 'DVP_METHOD_HAS_NO_EXTERNAL_PROVIDER', 409);
      provider.requestTransfer(instructionOf(st));
      const notices = provider.step(dvpId, scenario, {lastSequence: lastSequence(dvpId)});
      return {scenario, provider_id: provider.descriptor.provider_id, notices: notices.map(body => ({notice_id: body.notice_id, kind: body.kind, result: ingest(body)}))};
    },
    /** Statements for reconciliation: the payment provider of `method` against the registry provider. */
    statements(method, asOfMs) {
      const payment = providers[method];
      ensure(payment && payment.descriptor.layer === 'payment', 'RECONCILIATION_PAYMENT_PROVIDER_REQUIRED', 400);
      return {payment_statement: payment.statement(asOfMs), registry_statement: providers.EXTERNAL_REGISTRY.statement(asOfMs)};
    }
  };
}
