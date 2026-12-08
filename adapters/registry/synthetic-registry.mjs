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
