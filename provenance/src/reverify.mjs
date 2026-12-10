import {sha} from '../../buyer/src/verify.mjs';
import {authenticate, ensure, exact, hashValue, HEX} from './manifest.mjs';
import {methodDescriptor, verifyEvidence} from './evidence.mjs';
import {ArtifactDependents, provenanceGraph} from './graph.mjs';

/** Copy-on-admission content store. Existing object bytes cannot change behind cached results. */
export class EvidenceObjects {
  #objects = new Map();
  constructor(objects = []) { this.add(objects); }
  add(objects) {
    for (const [hash, bytes] of objects) {
      ensure(Buffer.isBuffer(bytes) && sha(bytes) === hash, 'OBJECT_DIGEST_MISMATCH');
      if (!this.#objects.has(hash)) this.#objects.set(hash, Buffer.from(bytes));
    }
  }
  read(hash) {
    const bytes = this.#objects.get(hash);
    if (!bytes) throw new Error('OBJECT_MISSING:' + hash);
    return Buffer.from(bytes);
  }
}
const admitted = (envelope, anchor) => {
  const state = structuredClone({envelope, anchor});
  authenticate(state.envelope, state.anchor);
  return state;
};

export class ReverificationEngine {
  #active = new Map();
  #history = new Map();
  #results = new Map();
  #index = new ArtifactDependents();
  #revoked = new Set();
  #known = new Set();
  #methods = new Set();
  #superseded = new Map();
  #objects;
  #options;
  #ready = false;
  constructor(entries, objects, {python = true} = {}) {
    ensure(objects instanceof EvidenceObjects, 'IMMUTABLE_OBJECT_STORE_REQUIRED');
    this.#objects = objects;
    this.#options = {python};
    for (const {envelope, anchor} of entries) {
      const record = admitted(envelope, anchor), m = record.envelope.manifest;
      ensure(m.version === 1 && !this.#active.has(m.lot_id), 'DUPLICATE_OR_UNROOTED_MANIFEST');
      this.#register(record);
    }
  }
  #register(record) {
    const m = record.envelope.manifest;
    this.#active.set(m.lot_id, record);
    this.#history.set(record.anchor.manifest_sha256, record);
    this.#index.update(m, true);
    for (const hash of Object.values(m.artifacts)) if (hash) this.#known.add(hash);
    this.#methods.add(m.artifacts.methodology);
  }
  #verify(record, historical = false) {
    const m = record.envelope.manifest;
    const result = {lot_id: m.lot_id, version: m.version, manifest_sha256: record.anchor.manifest_sha256};
    try {
      if (!historical) {
        ensure(!Object.values(m.artifacts).some(hash => this.#revoked.has(hash)), 'EVIDENCE_REVOKED');
        ensure(!this.#superseded.has(m.artifacts.methodology), 'METHODOLOGY_SUPERSEDED');
      }
      return verifyEvidence(record.envelope, {anchor: record.anchor, read: hash => this.#objects.read(hash), ...this.#options});
    } catch (error) {
      return {...result, status: 'REVIEW_REQUIRED', reason: error.message};
    }
  }
  #evaluate(ids) {
    return ids.map(id => {
      const result = this.#verify(this.#active.get(id));
      this.#results.set(id, result);
      return structuredClone(result);
    });
  }
  full() {
    const result = this.#evaluate([...this.#active.keys()].sort());
    this.#ready = true;
    return result;
  }
  snapshot() { return structuredClone([...this.#results.values()].sort((a, b) => a.lot_id < b.lot_id ? -1 : a.lot_id === b.lot_id ? 0 : 1)); }
  graph() {
    return provenanceGraph([...this.#history.values()].map(record => record.envelope.manifest),
      {superseded: this.#superseded, revoked: this.#revoked});
  }
  historical(hash) {
    const record = this.#history.get(hash);
    ensure(record, 'HISTORICAL_MANIFEST_NOT_FOUND');
    const m = record.envelope.manifest;
    return {...this.#verify(record, true), historical: true,
      currently_revoked: Object.values(m.artifacts).some(value => this.#revoked.has(value)),
      methodology_superseded: this.#superseded.has(m.artifacts.methodology)};
  }
  apply(event, {anchor, recompute = 'incremental'} = {}) {
    ensure(this.#ready && ['full', 'incremental'].includes(recompute), 'FULL_BASELINE_REQUIRED');
    let affected;
    if (event?.type === 'CORRECTION') {
      ensure(exact(event, ['type', 'envelope']), 'EVENT_SCHEMA');
      const next = admitted(event.envelope, anchor), m = next.envelope.manifest, old = this.#active.get(m.lot_id);
      ensure(old && m.issuer_id === old.envelope.manifest.issuer_id && m.version === old.envelope.manifest.version + 1 &&
        m.previous_manifest_sha256 === old.anchor.manifest_sha256, 'CORRECTION_LINEAGE_MISMATCH');
      this.#index.update(old.envelope.manifest, false);
      this.#register(next);
      affected = [m.lot_id];
    } else if (event?.type === 'REVOCATION') {
      ensure(exact(event, ['type', 'sha256']), 'EVENT_SCHEMA');
      affected = this.#index.get(event.sha256);
      ensure(this.#known.has(event.sha256), 'EVENT_TARGET_UNKNOWN');
      if (this.#revoked.has(event.sha256)) affected = [];
      this.#revoked.add(event.sha256);
    } else if (event?.type === 'METHODOLOGY_UPDATE') {
      ensure(exact(event, ['type', 'previous_sha256', 'replacement_sha256']) && typeof event.replacement_sha256 === 'string' &&
        HEX.test(event.replacement_sha256) && event.previous_sha256 !== event.replacement_sha256, 'EVENT_SCHEMA');
      affected = this.#index.get(event.previous_sha256)
        .filter(id => this.#active.get(id).envelope.manifest.artifacts.methodology === event.previous_sha256);
      ensure(this.#methods.has(event.previous_sha256), 'EVENT_TARGET_UNKNOWN');
      ensure(!this.#superseded.has(event.replacement_sha256) && !this.#revoked.has(event.replacement_sha256), 'METHODOLOGY_SUCCESSOR_UNAVAILABLE');
      const old = JSON.parse(this.#objects.read(event.previous_sha256)), next = JSON.parse(this.#objects.read(event.replacement_sha256));
      ensure(typeof next.revision === 'string' && old.revision !== next.revision && hashValue(next) === hashValue(methodDescriptor(next.revision)), 'METHODOLOGY_UNSUPPORTED');
      const existing = this.#superseded.get(event.previous_sha256);
      ensure(!existing || existing === event.replacement_sha256, 'METHODOLOGY_SUCCESSOR_CONFLICT');
      if (existing) affected = [];
      this.#superseded.set(event.previous_sha256, event.replacement_sha256);
    } else throw new Error('EVENT_SCHEMA');
    const results = recompute === 'full' ? this.full() : this.#evaluate(affected);
    return {affected, recomputed: results.length, results};
  }
}
