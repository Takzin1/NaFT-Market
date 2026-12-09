/**
 * Personal-data guard for free text that would be journaled (Phase IV, execution version 3).
 *
 * The journal keeps every accepted payload for replay, so free text typed by a user (a retirement beneficiary
 * note, a purpose, a reason) must not carry contact or identity data. This guard refuses the most common
 * accidents: an e-mail address, a long run of digits (telephone, account or identity numbers) and a Japanese
 * postal code. It is a guard in a synthetic sandbox, not a data-loss-prevention system, and it does not make
 * any field fit for real personal data.
 *
 * Only string fields whose schema has no `pattern` or `enum` are free text; identifiers, hashes and amounts
 * are already constrained by their schema.
 */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const DIGIT_RUN = /[0-9０-９]{10,}/;
const POSTAL = /〒|(^|[^0-9０-９])[0-9０-９]{3}[-－ー‐][0-9０-９]{4}([^0-9０-９]|$)/;

function textFinding(value) {
  if (EMAIL.test(value)) return 'EMAIL';
  if (DIGIT_RUN.test(value.replace(/[\s\-－ー‐()（）.+]/g, ''))) return 'DIGIT_RUN';
  if (POSTAL.test(value)) return 'POSTAL_CODE';
  return null;
}

/** First finding in `payload` as 'path:KIND', or null. Walks the schema so only free-text strings are checked. */
export function freeTextPersonalData(schema, payload, path = 'payload') {
  if (!schema || payload === undefined || payload === null) return null;
  if (schema.type === 'string') {
    if (typeof payload !== 'string' || schema.pattern || schema.enum) return null;
    const kind = textFinding(payload);
    return kind ? path + ':' + kind : null;
  }
  if (schema.type === 'array' && Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) { const f = freeTextPersonalData(schema.items, payload[i], path + '[' + i + ']'); if (f) return f; }
    return null;
  }
  if (schema.type === 'object' && typeof payload === 'object') {
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (!Object.hasOwn(payload, k)) continue;
      const f = freeTextPersonalData(sub, payload[k], path + '.' + k);
      if (f) return f;
    }
  }
  return null;
}
