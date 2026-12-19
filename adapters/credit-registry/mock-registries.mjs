/**
 * Synthetic credit registries for the rights engine.
 *
 *   createMockCreditRegistry()   answers each registry request with a deterministic event and keeps its own
 *                                entries, so a statement can be compared with the market. Test scenarios can
 *                                make it reject a request, confirm another quantity or holder, or change an
 *                                entry on its side (a registry can change without the market knowing).
 *   createManualRegistry()       has no API: submit() returns a manual task and statement() returns null.
 *
 * Nothing here contacts a real registry. Ids are derived from the request ids, so a repeated answer is the
 * same event and the market ignores it as a redelivery.
 */
import {assertRegistryAdapter} from './interfaces.mjs';

export function createMockCreditRegistry() {
  const entries = new Map(), scenarios = new Map(), registry_id = 'NFTM-MOCK-CREDIT-REGISTRY';
  const reference = request => 'MCR-REF-' + (request.kind === 'ISSUANCE' ? request.request_id : request.registry_reference.replace(/^MCR-REF-/, ''));
  const adapter = {
    describe: () => ({registry_id, mode: 'MOCK_API', real_registry_connected: false, capabilities: {issuance: true, transfer: true, retirement: true, statement: true}}),
    /** Scenario for the next answer to one request: REJECT, QUANTITY:<decimal>, HOLDER:<tenant>. */
    setScenario(requestId, scenario) { scenarios.set(requestId, scenario); },
    /** Changes an entry on the registry side only (a cancellation or a transfer the market was not told about). */
    alterEntry(ref, patch) { const e = entries.get(ref); if (!e) throw new Error('unknown registry entry'); entries.set(ref, {...e, ...patch}); },
    addForeignEntry(entry) { entries.set(entry.registry_reference, {...entry}); },
    submit(request) {
      const sc = scenarios.get(request.request_id) || null, base = {event_id: 'MCR-EVT-' + request.request_id, registry_id, request_id: request.request_id, credit_id: request.credit_id, mock: true};
      if (sc === 'REJECT') return {...base, type: request.kind + '_REJECTED', reason: 'Rejected by the mock registry (scenario).'};
      if (request.kind === 'ISSUANCE') {
        const ref = reference(request), quantity = sc && sc.startsWith('QUANTITY:') ? sc.slice(9) : request.requested_quantity;
        entries.set(ref, {registry_reference: ref, credit_id: request.credit_id, status: 'ISSUED', holder_tenant: request.holder_tenant, quantity});
        return {...base, type: 'ISSUANCE_CONFIRMED', registry_reference: ref, quantity, holder_tenant: request.holder_tenant};
      }
      const ref = request.registry_reference, e = entries.get(ref);
      if (!e) return {...base, type: request.kind + '_REJECTED', reason: 'No such entry in the mock registry.'};
      if (request.kind === 'TRANSFER') {
        const to = sc && sc.startsWith('HOLDER:') ? sc.slice(7) : request.to_tenant;
        entries.set(ref, {...e, holder_tenant: to});
        return {...base, type: 'TRANSFER_CONFIRMED', registry_reference: ref, to_tenant: to};
      }
      entries.set(ref, {...e, status: 'RETIRED'});
      return {...base, type: 'RETIREMENT_CONFIRMED', registry_reference: ref};
    },
    statement(asOfMs) {
      return {registry_id, source: 'MOCK_API', as_of_ms: asOfMs, entries: [...entries.values()].sort((a, b) => a.registry_reference < b.registry_reference ? -1 : 1).map(e => ({...e}))};
    }
  };
  return assertRegistryAdapter(adapter);
}

export function createManualRegistry() {
  const registry_id = 'NFTM-MANUAL-REGISTRY';
  return assertRegistryAdapter({
    describe: () => ({registry_id, mode: 'MANUAL_CONFIRMATION', real_registry_connected: false, capabilities: {issuance: false, transfer: false, retirement: false, statement: false}}),
    submit: request => ({kind: 'MANUAL_CONFIRMATION_REQUIRED', registry_id, request_id: request.request_id, credit_id: request.credit_id,
      instruction: 'Record the registry document with DECIDE_CREDIT_TRANSITION (two different staff members, document SHA-256).'}),
    statement: () => null
  });
}

/**
 * Relay between the market and mock registries: answers every open request of a MOCK_API registry and
 * delivers the answer as an internal event. Manual registries are listed as tasks and never answered here.
 * Requests of a DISPUTED credit are skipped; they are answered once a person has restored the credit.
 */
export function createCreditRegistryRelay({market, adapters, ingest}) {
  const byId = new Map(adapters.map(a => [a.describe().registry_id, a]));
  return {
    pending: () => market.creditRegistryRequests({status: 'OPEN'}),
    step() {
      const delivered = [], manual = [];
      for (const r of market.creditRegistryRequests({status: 'OPEN'})) {
        const a = byId.get(r.registry_id);
        // Answers for a disputed credit wait until a person restores or invalidates it.
        if (!a || r.credit_state === 'DISPUTED') continue;
        const answer = a.submit(r);
        if (answer.kind === 'MANUAL_CONFIRMATION_REQUIRED') { manual.push(answer); continue; }
        delivered.push(ingest(answer));
      }
      return {delivered, manual};
    }
  };
}
