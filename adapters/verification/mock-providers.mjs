import {ensure, fail} from '../../packages/shared/errors.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';

/**
 * KYCProvider, KYBProvider, AMLProvider, SanctionsProvider, PEPProvider and
 * BeneficialOwnershipProvider share verify(request, {signal, now}). A provider
 * returns only a decision and opaque evidence reference. The market never sends documents.
 */
export const MOCK_PROVIDER_ID = 'SYN-MOCK-V1';
export function createMockProviders() {
  const types = ['KYC', 'KYB', 'AML', 'SANCTIONS', 'PEP', 'BENEFICIAL_OWNERSHIP'];
  return Object.freeze(Object.fromEntries(types.map(kind => [kind, Object.freeze({
    async verify(request, {signal, now}) {
      ensure(/^SYN-P-[A-Z0-9-]+$/.test(request.participant_id), 'SYNTHETIC_PARTICIPANT_REQUIRED', 400);
      signal.throwIfAborted();
      if (request.scenario === 'OUTAGE') fail('VERIFICATION_PROVIDER_UNAVAILABLE', 503);
      if (request.scenario === 'TIMEOUT') {
        await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
      }
      if (request.scenario === 'MALFORMED') return {outcome: 'UNKNOWN'};
      const evidence = hashObject([MOCK_PROVIDER_ID, kind, request.participant_id, request.generation, request.sequence]);
      return {event_id: 'SYN-VER-' + evidence.slice(0, 32).toUpperCase(), provider_id: MOCK_PROVIDER_ID,
        participant_id: request.participant_id, generation: request.generation, sequence: request.sequence, kind,
        outcome: request.scenario === 'FLAG' ? 'REVIEW' : 'CLEAR', evidence_reference: evidence,
        expires_at_ms: now + (request.scenario === 'EXPIRED' ? 0 : 24 * 3600 * 1000)};
    }
  })])));
}

export async function verifyWithDeadline(provider, request, now, timeoutMs = 1000) {
  const abort = new AbortController();
  let timer;
  try {
    return await Promise.race([provider.verify(request, {signal: abort.signal, now}), new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('VERIFICATION_PROVIDER_TIMEOUT');
        abort.abort(error);
        reject(error);
      }, timeoutMs);
    })]);
  } catch (error) {
    if (abort.signal.aborted) fail('VERIFICATION_PROVIDER_TIMEOUT', 504);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
