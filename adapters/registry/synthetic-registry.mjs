/**
 * Synthetic registry adapter. The only registry NFTM accepts is NFTM-SYNTHETIC-REGISTRY;
 * its "issuance" and "rights confirmation" are mock states with an expiry, so that the
 * OWNERSHIP_VERIFICATION_EXPIRED path can be exercised. No real registry is contacted.
 */
export const SYNTHETIC_REGISTRY = Object.freeze({
  registry_id: 'NFTM-SYNTHETIC-REGISTRY',
  issuance: 'MOCK_ISSUED',
  rights_confirmation: 'MOCK_RIGHTS_CONFIRMED',
  rights_ttl_ms: 90 * 24 * 3600 * 1000,
  real_registry_connected: false,
  statement: 'Mock registry for a research sandbox. Not a rights registry, not an issuance.'
});
export function confirmMockRights(nowMs, ttlMs = SYNTHETIC_REGISTRY.rights_ttl_ms) {
  return {legal_rights_status: 'MOCK_RIGHTS_CONFIRMED', rights_confirmed_at_ms: nowMs, rights_expires_at_ms: nowMs + ttlMs};
}

/**
 * Carbon Exchange, Phase II: the synthetic registry's answer to a retirement request, as an internal
 * registry event (INGEST_REGISTRY_EVENT). The market never confirms a retirement on its own; only an
 * event like this one does. Ids and references are derived from the request, so a repeated decision
 * yields the same event and is ignored as a redelivery.
 */
export function mockRetirementDecision(requestId, decision, reason) {
  if (!/^RRQ-[0-9]{6,}$/.test(String(requestId))) throw new TypeError('retirement request id expected');
  if (decision === 'CONFIRM') return {event_id: 'SYNREG-RET-' + requestId, type: 'RETIREMENT_CONFIRMED', retirement_request_id: requestId,
    registry_reference: 'SYN-REG-RET-' + requestId, registry: SYNTHETIC_REGISTRY.registry_id, mock: true};
  if (decision === 'REJECT') return {event_id: 'SYNREG-RET-' + requestId, type: 'RETIREMENT_REJECTED', retirement_request_id: requestId,
    reason: String(reason || 'Rejected by the synthetic registry (mock)').slice(0, 500), registry: SYNTHETIC_REGISTRY.registry_id, mock: true};
  throw new TypeError('decision must be CONFIRM or REJECT');
}
