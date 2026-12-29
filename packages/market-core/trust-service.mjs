/**
 * Market part of the trust infrastructure (PROJECT VERITAS, Gate C).
 *
 * Two commands widen the set of keys the market accepts, so both need a certificate signed by a trust
 * anchor of the key's domain and a proof of possession bound to that certificate:
 * - REGISTER_CERTIFIED_SIGNING_KEY adds a key;
 * - ROTATE_SIGNING_KEY adds a key and retires the key it replaces, in one transaction.
 * Each certificate's authorization id is consumed once (a resent certificate is refused).
 *
 * Anchors come from the market configuration (`trust_anchors`), which the operator pins outside the
 * API. No command adds or changes an anchor. A journal with these commands only replays with the same
 * anchors configured; with other anchors the replayed result differs and the market refuses to start.
 *
 * The existing commands are unchanged: REGISTER_SIGNING_KEY (role only, no anchor), RETIRE_SIGNING_KEY
 * and REVOKE_SIGNING_KEY (narrowing trust needs no anchor). The history view marks each key with how
 * it was authorized. Both new commands always run as execution version 5.
 *
 * Certified keys may belong to any domain the market has an anchor for (a checkpoint key, for instance), so one
 * history covers them; only evidence keys verify evidence. Views: the key history (a hash chain derived from the audit log, so it covers every key command since
 * the start, without adding state), the trust status and unsigned checkpoint statements for a signer
 * outside the market (the market holds no checkpoint private key).
 */
import {ensure} from '../shared/errors.mjs';
import {keyView} from '../evidence-gateway/signed-transport.mjs';
import {checkAnchors, verifyCertificate, domainOfPurpose} from '../trust-infrastructure/trust-domains.mjs';
import {buildHistory, historyHead} from '../trust-infrastructure/key-history.mjs';
import {checkpointsFromJournal} from '../trust-infrastructure/signed-checkpoints.mjs';

export const TRUST_MARKET_ID = 'NFTM-SIMULATION-ONLY';
export function trustState() { return {keyAuthorizations: new Map()}; }
export const TRUST_V5_COMMANDS = Object.freeze(['REGISTER_CERTIFIED_SIGNING_KEY', 'ROTATE_SIGNING_KEY']);
export const TRUST_PRIVILEGED = TRUST_V5_COMMANDS;
const KEY_COMMANDS = ['REGISTER_SIGNING_KEY', 'REGISTER_CERTIFIED_SIGNING_KEY', 'ROTATE_SIGNING_KEY', 'RETIRE_SIGNING_KEY', 'REVOKE_SIGNING_KEY'];
export const AUTHORIZATION_POLICY = Object.freeze({
  REGISTER_SIGNING_KEY: 'ROLE_ONLY: MARKET_ADMIN with a proof of possession; no anchor',
  REGISTER_CERTIFIED_SIGNING_KEY: 'ANCHOR_CERTIFIED: MARKET_ADMIN, a certificate signed by an anchor of the key domain, a proof of possession bound to it',
  ROTATE_SIGNING_KEY: 'ANCHOR_CERTIFIED: as above; the replaced key is retired in the same transaction',
  RETIRE_SIGNING_KEY: 'ROLE_ONLY: MARKET_ADMIN (narrows trust)',
  REVOKE_SIGNING_KEY: 'ROLE_ONLY: MARKET_ADMIN or RISK_OFFICER (narrows trust)'
});

const B64URL_64 = '^[A-Za-z0-9_-]{86}$';
const certSchema = {type: 'object', additionalProperties: true};

export const trustMethods = {
  /** Check a certificate against the configured anchors. Returns the verification result or throws a coded error. */
  checkKeyCertificate(p, now, action) {
    const anchors = this.config.trust_anchors;
    ensure(Array.isArray(anchors) && anchors.length > 0, 'TRUST_ANCHOR_NOT_CONFIGURED', 409);
    ensure(checkAnchors(anchors).length === 0, 'TRUST_ANCHOR_INVALID', 500);
    const c = p.certificate;
    // Any domain the market has an anchor for. A key of another domain never verifies evidence: the
    // evidence check compares the key purpose with the signature purpose.
    ensure(domainOfPurpose(c.purpose) !== null, 'SIGNING_KEY_PURPOSE_UNKNOWN', 400);
    const r = verifyCertificate(c, p.possession_proof, anchors, {now, action, usedAuthorizations: new Set(this.s.keyAuthorizations.keys())});
    ensure(r.ok, r.code, r.code === 'KEY_AUTHORIZATION_REUSED' ? 409 : 400);
    ensure(!this.s.signingKeys.has(c.subject_key_id), 'SIGNING_KEY_ALREADY_REGISTERED', 409);
    return r;
  },
  putCertifiedKey(tx, actor, c, v, now) {
    const rec = Object.freeze({key_id: c.subject_key_id, public_key: c.subject_public_key, purpose: c.purpose, status: 'ACTIVE', valid_from_ms: c.valid_from_ms, valid_until_ms: c.valid_until_ms,
      registered_at_ms: now, registered_by: actor.user_id, retired_at_ms: null, revoked_at_ms: null, status_reason: null, replaces_key_id: c.replaces_key_id,
      authorization: Object.freeze({kind: 'ANCHOR_CERTIFIED', domain: v.domain, anchor_key_id: v.anchor_key_id, authorization_id: c.authorization_id, certificate_hash: v.certificate_hash})});
    tx.put(this.s.signingKeys, rec.key_id, rec);
    tx.put(this.s.keyAuthorizations, c.authorization_id, Object.freeze({authorization_id: c.authorization_id, action: c.action, key_id: rec.key_id, anchor_key_id: v.anchor_key_id,
      certificate_hash: v.certificate_hash, used_at_ms: now}));
    return rec;
  },
  /** Key history: every key command in audit order, chained by hash. */
  keyHistory() {
    const events = [];
    const domainOf = k => domainOfPurpose(k.purpose);
    const registration = (k, e) => ({event: 'KEY_REGISTERED', key_id: k.key_id, public_key: k.public_key, domain: domainOf(k), purpose: k.purpose, at_ms: k.registered_at_ms,
      valid_from_ms: k.valid_from_ms, valid_until_ms: k.valid_until_ms, replaces_key_id: k.replaces_key_id ?? null,
      authorization: k.authorization ?? {kind: 'ROLE_ONLY', domain: domainOf(k)}, source: {audit_seq: e.seq, audit_entry_hash: e.entry_hash}});
    for (const e of this.s.audit.entries) {
      if (!KEY_COMMANDS.includes(e.action)) continue;
      const k = this.s.signingKeys.get(e.subject);
      if (!k) continue;
      const source = {audit_seq: e.seq, audit_entry_hash: e.entry_hash};
      if (e.action.startsWith('REGISTER_')) events.push(registration(k, e));
      else if (e.action === 'ROTATE_SIGNING_KEY') {
        const old = this.s.signingKeys.get(k.replaces_key_id);
        events.push(registration(k, e));
        events.push({event: 'KEY_RETIRED', key_id: old.key_id, domain: domainOf(old), purpose: old.purpose, at_ms: k.registered_at_ms, reason: 'ROTATED_TO:' + k.key_id, source});
      } else {
        const status = e.action === 'RETIRE_SIGNING_KEY' ? 'KEY_RETIRED' : 'KEY_REVOKED';
        // Only values that never change later go into an entry: a retirement reason is overwritten by a later
        // revocation, so it is left out (a pinned head must stay valid). A revocation reason is final.
        events.push({event: status, key_id: k.key_id, domain: domainOf(k), purpose: k.purpose, at_ms: status === 'KEY_RETIRED' ? k.retired_at_ms : k.revoked_at_ms,
          reason: status === 'KEY_REVOKED' ? k.status_reason : null, source});
      }
    }
    const entries = buildHistory(events);
    return {schema: 'nftm-key-history-view/1', entries, head: historyHead(entries), certificates: this.keyCertificates(),
      note: 'Derived from the hash-chained audit log. Pin the head to detect a later rewrite. A signing time is the one the signer claims; no trusted external timestamp exists here.'};
  },
  trustStatus() {
    const anchors = Array.isArray(this.config.trust_anchors) ? this.config.trust_anchors : [];
    return {schema: 'nftm-trust-status/1',
      anchors: anchors.map(a => ({domain: a.domain, anchor_key_id: a.anchor_key_id, public_key: a.public_key, obtained_via: a.obtained_via})),
      anchor_problems: checkAnchors(anchors.length ? anchors : []),
      authorization_policy: AUTHORIZATION_POLICY,
      keys: [...this.s.signingKeys.values()].map(k => ({...keyView(k), authorization: k.authorization?.kind ?? 'ROLE_ONLY'})),
      history_head: this.keyHistory().head,
      time: {signed_time: 'CLAIMED_BY_SIGNER', received_time: 'MARKET_CLOCK', trusted_external_timestamp: 'NOT_AVAILABLE'},
      independence: 'Anchors listed here come from this market. A buyer who takes them from this response has not pinned them independently; pin them through another channel.'};
  },
  /** The certificates of certified keys, as the commands carried them (from the journal). */
  keyCertificates() {
    return this.journal.read().filter(r => !r.rejected && TRUST_V5_COMMANDS.includes(r.command?.type)).map(r => r.command.payload.certificate);
  },
  /** What a verifier outside the market needs, apart from its own anchors and pins. */
  trustBundle({checkpoints = []} = {}) {
    const h = this.keyHistory();
    return {schema: 'nftm-trust-bundle/1', artifact_channel: 'MARKET_API', market_id: TRUST_MARKET_ID, key_history: h.entries, certificates: h.certificates, checkpoints};
  },
  checkpointStatements() {
    return {schema: 'nftm-checkpoint-statements/1', unsigned: true, statements: checkpointsFromJournal(this.journal.read(), {marketId: TRUST_MARKET_ID}),
      note: 'Unsigned. A signer outside the market signs them with a MARKET_CHECKPOINT key; the market holds no checkpoint private key.'};
  }
};

export const TRUST_COMMANDS = {
  REGISTER_CERTIFIED_SIGNING_KEY: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['certificate', 'possession_proof'], properties: {
    certificate: certSchema, possession_proof: {type: 'string', pattern: B64URL_64}}},
    run(tx, actor, p, now) {
      const v = this.checkKeyCertificate(p, now, 'REGISTER');
      const rec = this.putCertifiedKey(tx, actor, p.certificate, v, now);
      return {subject: rec.key_id, key: keyView(rec), authorization: rec.authorization,
        audit_summary: {key_id: rec.key_id, purpose: rec.purpose, anchor_key_id: v.anchor_key_id, authorization_id: p.certificate.authorization_id}};
    }},
  ROTATE_SIGNING_KEY: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['certificate', 'possession_proof', 'reason'], properties: {
    certificate: certSchema, possession_proof: {type: 'string', pattern: B64URL_64}, reason: {type: 'string', minLength: 10, maxLength: 1000}}},
    run(tx, actor, p, now) {
      const c = p.certificate;
      const old = typeof c.replaces_key_id === 'string' ? this.s.signingKeys.get(c.replaces_key_id) : null;
      const v = this.checkKeyCertificate(p, now, 'ROTATE');
      ensure(old, 'SIGNING_KEY_NOT_FOUND', 404);
      ensure(old.status === 'ACTIVE', 'SIGNING_KEY_STATUS_FINAL', 409);
      ensure(old.purpose === c.purpose, 'KEY_CERTIFICATE_DOMAIN_MISMATCH', 400);
      const rec = this.putCertifiedKey(tx, actor, c, v, now);
      const retired = Object.freeze(Object.assign({}, old, {status: 'RETIRED', retired_at_ms: now, status_reason: p.reason, replaced_by_key_id: rec.key_id}));
      tx.put(this.s.signingKeys, old.key_id, retired);
      return {subject: rec.key_id, key: keyView(rec), retired: keyView(retired), authorization: rec.authorization,
        audit_summary: {key_id: rec.key_id, replaces_key_id: old.key_id, anchor_key_id: v.anchor_key_id, authorization_id: c.authorization_id}};
    }}
};
export const TRUST_COMMAND_NAMES = Object.freeze(Object.keys(TRUST_COMMANDS));
