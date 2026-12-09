/**
 * State snapshots and journaled checkpoints (P83, fault tolerance).
 *
 * encodeState / decodeState: a lossless, tagged JSON form of the market state. It covers Map, Set,
 * BigInt, undefined, frozen records, null-prototype objects and the two class instances in the
 * state (Ledger, AuditLog). Anything else (another class, a function, a shared reference, a
 * non-finite number, a key starting with "$") stops the encoding: an unknown shape is never
 * guessed at. Shared references are allowed only to deeply frozen objects (a copy behaves the same).
 *
 * A snapshot is trusted only when all of these hold:
 *   1. its schema is known and its state hash equals the hash of its content;
 *   2. the journal line it claims to follow exists and has the recorded head hash (a snapshot of
 *      another journal history, or one ahead of a truncated journal, is refused);
 *   3. the next journal line is the RECORD_CHECKPOINT command that carries the same state hash.
 * Rule 3 binds the snapshot to the hash-chained journal: a snapshot whose state was edited and
 * re-hashed no longer matches the checkpoint recorded in the chain. A refused snapshot is reported
 * and the next older one, or a full replay, is used. A snapshot never shortens the journal: every
 * command stays on disk, and a full replay re-checks every checkpoint on the way.
 */
import {openSync, writeSync, fsyncSync, closeSync, renameSync, readdirSync, readFileSync, mkdirSync, unlinkSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {hashObject} from '../shared/canonical.mjs';
import {fail} from '../shared/errors.mjs';
import {Ledger} from '../ledger-engine/ledger.mjs';
import {AuditLog} from '../audit-engine/audit-log.mjs';

export const SNAPSHOT_SCHEMA = 'nftm-state-snapshot/1';
const CLASSES = new Map([['Ledger', Ledger], ['AuditLog', AuditLog]]);
const CLASS_NAMES = new Map([...CLASSES].map(([name, C]) => [C.prototype, name]));
const TAGS = new Set(['$b', '$u', '$m', '$s', '$f', '$fa', '$n', '$c']);

const frozenMemo = new WeakMap();
function deepFrozen(v) {
  if (v === null || typeof v !== 'object') return true;
  if (frozenMemo.has(v)) return frozenMemo.get(v);
  const ok = !(v instanceof Map) && !(v instanceof Set) && Object.isFrozen(v) && Object.values(v).every(deepFrozen);
  frozenMemo.set(v, ok);
  return ok;
}

/** Lossless tagged JSON of a state object. Throws SNAPSHOT_UNSUPPORTED_VALUE / SNAPSHOT_SHARED_REFERENCE. */
export function encodeState(state) {
  const seen = new Map();
  const enc = (v, path) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') { if (!Number.isFinite(v)) fail('SNAPSHOT_UNSUPPORTED_VALUE', 500, [path, String(v)]); return v; }
    if (typeof v === 'bigint') return {$b: v.toString()};
    if (v === undefined) return {$u: 0};
    if (typeof v !== 'object') fail('SNAPSHOT_UNSUPPORTED_VALUE', 500, [path, typeof v]);
    // A second path to a mutable object would become two objects on decode, and a later change through one
    // path would no longer show through the other. Deeply frozen objects can be shared: a copy behaves the same.
    if (seen.has(v) && !deepFrozen(v)) fail('SNAPSHOT_SHARED_REFERENCE', 500, [seen.get(v), path]);
    if (!seen.has(v)) seen.set(v, path);
    if (Array.isArray(v)) { const a = v.map((x, i) => enc(x, path + '[' + i + ']')); return Object.isFrozen(v) ? {$fa: a} : a; }
    if (v instanceof Map) return {$m: [...v].map(([k, x], i) => [enc(k, path + '<key ' + i + '>'), enc(x, path + '<' + String(k) + '>')])};
    if (v instanceof Set) return {$s: [...v].map((x, i) => enc(x, path + '{' + i + '}'))};
    const proto = Object.getPrototypeOf(v);
    if (CLASS_NAMES.has(proto)) return {$c: CLASS_NAMES.get(proto), v: fields(v, path)};
    if (proto !== Object.prototype && proto !== null) fail('SNAPSHOT_UNSUPPORTED_VALUE', 500, [path, (proto && proto.constructor && proto.constructor.name) || 'unknown']);
    const o = fields(v, path);
    if (proto === null) return {$n: o, frozen: Object.isFrozen(v)};
    return Object.isFrozen(v) ? {$f: o} : o;
  };
  const fields = (v, path) => {
    const o = {};
    for (const k of Object.keys(v)) {
      if (k.startsWith('$')) fail('SNAPSHOT_UNSUPPORTED_VALUE', 500, [path + '.' + k, 'reserved key']);
      o[k] = enc(v[k], path + '.' + k);
    }
    return o;
  };
  return enc(state, 'state');
}

/** Inverse of encodeState. Frozen records come back frozen; class instances get their prototype. */
export function decodeState(encoded) {
  const dec = v => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(dec);
    const keys = Object.keys(v), tag = keys.find(k => TAGS.has(k));
    if (!tag) return plainFields(v);
    if (tag === '$b') return BigInt(v.$b);
    if (tag === '$u') return undefined;
    if (tag === '$m') return new Map(v.$m.map(([k, x]) => [dec(k), dec(x)]));
    if (tag === '$s') return new Set(v.$s.map(dec));
    if (tag === '$fa') return Object.freeze(v.$fa.map(dec));
    if (tag === '$f') return Object.freeze(plainFields(v.$f));
    if (tag === '$n') { const o = Object.assign(Object.create(null), plainFields(v.$n)); return v.frozen ? Object.freeze(o) : o; }
    const C = CLASSES.get(v.$c);
    if (!C) fail('SNAPSHOT_UNSUPPORTED_VALUE', 500, ['class ' + v.$c]);
    return Object.assign(Object.create(C.prototype), plainFields(v.v));
  };
  const plainFields = o => { const out = {}; for (const k of Object.keys(o)) out[k] = dec(o[k]); return out; };
  return dec(encoded);
}

export const stateHash = state => hashObject(encodeState(state));

/**
 * Check a snapshot against the journal records. Returns null when it may be used, else a refusal code.
 * `genesis` is the journal's genesis hash (the head before the first line).
 */
export function snapshotRefusal(snap, records, genesis) {
  if (!snap || snap.schema !== SNAPSHOT_SCHEMA || !Number.isSafeInteger(snap.journal_seq) || snap.journal_seq < 0 || typeof snap.state_hash !== 'string') return 'SNAPSHOT_SCHEMA_INVALID';
  if (snap.journal_seq >= records.length) return 'SNAPSHOT_AHEAD_OF_JOURNAL';
  const head = snap.journal_seq === 0 ? genesis : records[snap.journal_seq - 1].line_hash;
  if (head !== snap.journal_head) return 'SNAPSHOT_JOURNAL_MISMATCH';
  const cp = records[snap.journal_seq];
  if (!cp.command || cp.command.type !== 'RECORD_CHECKPOINT' || cp.rejected || !cp.command.payload || cp.command.payload.state_hash !== snap.state_hash) return 'SNAPSHOT_NOT_CHECKPOINTED';
  if (hashObject(snap.state) !== snap.state_hash) return 'SNAPSHOT_HASH_MISMATCH';
  return null;
}

/** Snapshots in memory (tests). Newest first from list(). */
export class MemorySnapshotStore {
  constructor() { this.items = new Map(); }
  write(snap) { const name = nameOf(snap); this.items.set(name, JSON.stringify(snap)); return name; }
  list() { return [...this.items.keys()].sort().reverse(); }
  read(name) { return JSON.parse(this.items.get(name)); }
  /** Test hook: replace the stored text of one snapshot (corruption injection). */
  tamper(name, fn) { this.items.set(name, fn(this.items.get(name))); }
}

/**
 * Snapshots as files: written to a temporary file, fsync'ed, renamed into place and the directory
 * fsync'ed, so a crash leaves either the old set or the new file, never a half-written snapshot
 * under a final name. The newest `keep` generations are kept; older files are removed.
 */
export class FileSnapshotStore {
  constructor(directory, {keep = 3} = {}) {
    if (!Number.isInteger(keep) || keep < 1) fail('SNAPSHOT_KEEP_INVALID', 500);
    this.dir = directory; this.keep = keep;
    mkdirSync(directory, {recursive: true});
  }
  write(snap) {
    const name = nameOf(snap), tmp = join(this.dir, '.' + name + '.tmp'), text = JSON.stringify(snap) + '\n';
    const fd = openSync(tmp, 'w', 0o600);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, join(this.dir, name));
    try { const d = openSync(this.dir, 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* directory fsync is not supported on every platform */ }
    for (const old of this.list().slice(this.keep)) unlinkSync(join(this.dir, old));
    return name;
  }
  list() { return existsSync(this.dir) ? readdirSync(this.dir).filter(f => /^snapshot-\d{12}\.json$/.test(f)).sort().reverse() : []; }
  read(name) { return JSON.parse(readFileSync(join(this.dir, name), 'utf8')); }
}
const nameOf = snap => 'snapshot-' + String(snap.journal_seq).padStart(12, '0') + '.json';
