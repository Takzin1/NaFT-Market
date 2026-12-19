/**
 * Credit registry adapter interface (Phase IV environmental value).
 *
 * The market never calls a registry inside a command. A command records a registry request; an adapter,
 * outside the command path, answers it, and the answer comes back as an internal event
 * (INGEST_CREDIT_REGISTRY_EVENT). Reconciliation compares the internal records with a registry statement.
 *
 * Only the synthetic registries below are configured. Each one says real_registry_connected: false.
 * A registry without an official API is represented by MANUAL_CONFIRMATION: nothing is sent anywhere;
 * two different staff members record what the registry document says, with the document's SHA-256.
 * No adapter here reads from, writes to or logs in to a real registry, and none may be added without a
 * separate approval and the registry's official documents and terms.
 */
import {fail} from '../../packages/shared/errors.mjs';

export const CREDIT_REGISTRY_MODES = Object.freeze(['MOCK_API', 'MANUAL_CONFIRMATION']);
export const REGISTRY_REQUEST_KINDS = Object.freeze(['ISSUANCE', 'TRANSFER', 'RETIREMENT']);
export const REGISTRY_EVENT_TYPES = Object.freeze(['ISSUANCE_CONFIRMED', 'ISSUANCE_REJECTED', 'TRANSFER_CONFIRMED', 'TRANSFER_REJECTED', 'RETIREMENT_CONFIRMED', 'RETIREMENT_REJECTED']);
export const REGISTRY_ENTRY_STATUSES = Object.freeze(['ISSUED', 'RETIRED', 'CANCELLED']);
/** Registry event type -> the rights transition it confirms. */
export const EVENT_TRANSITION = Object.freeze({ISSUANCE_CONFIRMED: 'CONFIRM_ISSUANCE', ISSUANCE_REJECTED: 'REJECT_ISSUANCE', TRANSFER_CONFIRMED: 'CONFIRM_TRANSFER',
  TRANSFER_REJECTED: 'REJECT_TRANSFER', RETIREMENT_CONFIRMED: 'CONFIRM_RETIREMENT', RETIREMENT_REJECTED: 'REJECT_RETIREMENT'});
export const EVENT_REQUEST_KIND = Object.freeze({ISSUANCE_CONFIRMED: 'ISSUANCE', ISSUANCE_REJECTED: 'ISSUANCE', TRANSFER_CONFIRMED: 'TRANSFER', TRANSFER_REJECTED: 'TRANSFER',
  RETIREMENT_CONFIRMED: 'RETIREMENT', RETIREMENT_REJECTED: 'RETIREMENT'});

export const CONFIGURED_CREDIT_REGISTRIES = Object.freeze({
  'NFTM-MOCK-CREDIT-REGISTRY': Object.freeze({registry_id: 'NFTM-MOCK-CREDIT-REGISTRY', mode: 'MOCK_API', real_registry_connected: false,
    statement: 'In-process mock of a registry with an API. Not a registry; its references and confirmations are synthetic.'}),
  'NFTM-MANUAL-REGISTRY': Object.freeze({registry_id: 'NFTM-MANUAL-REGISTRY', mode: 'MANUAL_CONFIRMATION', real_registry_connected: false,
    statement: 'Stands for a registry without an official API. Nothing is sent; two staff members record what the registry document says, with its SHA-256.'})
});
export const REGISTRY_IDS = Object.freeze(Object.keys(CONFIGURED_CREDIT_REGISTRIES));
export function registryConfig(id) {
  const c = CONFIGURED_CREDIT_REGISTRIES[id];
  if (!c) fail('CREDIT_REGISTRY_NOT_CONFIGURED', 409);
  return c;
}

/** Methods every adapter has. describe() must report real_registry_connected: false. */
export const REGISTRY_ADAPTER_METHODS = Object.freeze(['describe', 'submit', 'statement']);
export function assertRegistryAdapter(a) {
  for (const m of REGISTRY_ADAPTER_METHODS) if (!a || typeof a[m] !== 'function') fail('CREDIT_REGISTRY_ADAPTER_INVALID:' + m, 500);
  const d = a.describe();
  if (!d || d.real_registry_connected !== false || !CONFIGURED_CREDIT_REGISTRIES[d.registry_id] || CONFIGURED_CREDIT_REGISTRIES[d.registry_id].mode !== d.mode) fail('CREDIT_REGISTRY_ADAPTER_REFUSED', 500);
  return a;
}
