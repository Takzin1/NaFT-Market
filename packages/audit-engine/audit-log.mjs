/**
 * Append-only, SHA-256 hash-chained audit log. Entries are never edited or removed by any
 * supported operation. The chain detects partial modification; it is not a signature and
 * not an independent witness (whoever controls every copy can rebuild it).
 */
import {hashObject, assertJsonSafe} from '../shared/canonical.mjs';

function deepFreeze(v) { if (v && typeof v === 'object') { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v); } return v; }

export const AUDIT_GENESIS = hashObject({schema: 'nftm-audit-log/1', genesis: true});

export class AuditLog {
  constructor() { this.entries = []; this.head = AUDIT_GENESIS; }
  append(tx, {at, actor, action, subject, payload}) {
    assertJsonSafe(payload);
    // The entry keeps its own frozen copy: a caller holding the same payload object (for example a
    // command result returned to the client) can no longer change a recorded entry after hashing.
    const entry = {seq: this.entries.length + 1, at, actor: actor || 'system', action, subject: subject || null, payload: deepFreeze(JSON.parse(JSON.stringify(payload === undefined ? null : payload))), previous_hash: this.head};
    entry.entry_hash = hashObject(entry);
    Object.freeze(entry);
    tx.push(this.entries, entry);
    tx.setVar(this, 'head', entry.entry_hash);
    return entry;
  }
  verify() {
    let head = AUDIT_GENESIS;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i], {entry_hash, ...body} = e;
      if (e.seq !== i + 1 || e.previous_hash !== head || hashObject(body) !== entry_hash) return {status: 'BROKEN', at_seq: i + 1};
      head = entry_hash;
    }
    return {status: head === this.head ? 'VALID' : 'BROKEN', entries: this.entries.length, head};
  }
  query({subject, action, since_seq = 0, limit = 200} = {}) {
    const out = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.entries[i];
      if (e.seq <= since_seq) break;
      if ((!subject || e.subject === subject) && (!action || e.action === action)) out.push(e);
    }
    return out;
  }
}
