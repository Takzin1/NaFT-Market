/**
 * Append-only command journal with a single-writer lock.
 *
 * Each committed command is written as one JSON line linked by SHA-256 to the previous
 * line and fsync'ed before the caller is answered (write-ahead). On start the market
 * replays the journal deterministically and compares every recorded result hash.
 *
 * Concurrency model: one writer process per data directory, enforced by a lock file that
 * is created atomically (hard link) with the owner's pid and host. Multi-process writers
 * and distributed transactions are NOT supported.
 *
 * Failure handling (fail-safe, never silently repaired):
 * - Stale lock: a lock left by a writer on this host whose pid no longer runs (crash,
 *   kill -9) is moved aside to `journal.lock.stale-*` and taken over. A live or foreign
 *   holder is refused.
 * - Torn final line: bytes after the last newline belong to an append that never
 *   returned, so no caller was answered for them. They are copied to
 *   `journal.torn-*.bin` and cut off. Any other damage (bad line, broken chain) refuses
 *   to start.
 * - Failed append: the file is truncated back to its last committed size and the
 *   journal stops accepting writes (fail-stop) until the process is restarted and the
 *   file is verified again.
 * - Before each append the journal checks that it still owns the lock and that nobody
 *   else changed the file size; otherwise it stops.
 */
import {openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync, readFileSync, existsSync, mkdirSync, unlinkSync,
  writeFileSync, linkSync, renameSync, truncateSync} from 'node:fs';
import {join, basename} from 'node:path';
import {hostname} from 'node:os';
import {randomBytes} from 'node:crypto';
import {hashObject, sha256Hex} from '../shared/canonical.mjs';
import {MarketError, fail} from '../shared/errors.mjs';

export const JOURNAL_GENESIS = hashObject({schema: 'nftm-command-journal/1', genesis: true});
const NODE_IO = Object.freeze({openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync});
const HELD_LOCKS = new Set();                       // lock paths held by this process (pid reuse after a restart)

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
function readLock(path) {
  let text;
  try { text = readFileSync(path, 'utf8').trim(); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (/^[0-9]{1,10}$/.test(text)) return {pid: Number(text), host: hostname(), legacy: true};   // lock format of the first P81 build
  try { const v = JSON.parse(text); return v && Number.isSafeInteger(v.pid) && typeof v.host === 'string' ? v : {unreadable: true}; }
  catch { return {unreadable: true}; }
}

export class FileJournal {
  /**
   * @param directory data directory (created if missing)
   * @param options.io             fs primitives used for appends (fault injection in tests)
   * @param options.isProcessAlive pid liveness probe used for stale-lock detection
   */
  constructor(directory, {io = NODE_IO, isProcessAlive: alive = isProcessAlive} = {}) {
    mkdirSync(directory, {recursive: true});
    this.dir = directory;
    this.path = join(directory, 'journal.jsonl');
    this.lockPath = join(directory, 'journal.lock');
    this.io = io;
    this.failed = null;
    this.recovery = {stale_lock: null, torn_tail: null};
    this.head = JOURNAL_GENESIS;
    this.count = 0;
    this.size = 0;
    this.acquireLock(alive);
  }
  acquireLock(alive) {
    this.lockContent = JSON.stringify({pid: process.pid, host: hostname(), token: randomBytes(8).toString('hex'), created_at: new Date().toISOString()});
    const tmp = this.lockPath + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    writeFileSync(tmp, this.lockContent, {mode: 0o600, flag: 'wx'});
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { linkSync(tmp, this.lockPath); HELD_LOCKS.add(this.lockPath); this.locked = true; return; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const holder = readLock(this.lockPath);
        if (!holder) continue;                                                       // released meanwhile
        const ownPidReused = holder.pid === process.pid && !HELD_LOCKS.has(this.lockPath);
        const stale = !holder.unreadable && holder.host === hostname() && (ownPidReused || !alive(holder.pid));
        if (!stale) fail('JOURNAL_LOCKED_BY_ANOTHER_PROCESS', 503, holder.unreadable ? 'UNREADABLE_LOCK_FILE' : {pid: holder.pid, host: holder.host});
        const moved = this.lockPath + '.stale-' + holder.pid + '-' + Date.now() + '-' + randomBytes(3).toString('hex');
        try { renameSync(this.lockPath, moved); } catch (error) { if (error.code !== 'ENOENT') throw error; continue; }
        this.recovery.stale_lock = {pid: holder.pid, moved_to: basename(moved)};
      }
      fail('JOURNAL_LOCKED_BY_ANOTHER_PROCESS', 503, 'LOCK_CONTENDED');
    } finally { try { unlinkSync(tmp); } catch { /* already gone */ } }
  }
  ownsLock() {
    try { return readFileSync(this.lockPath, 'utf8') === this.lockContent; } catch { return false; }
  }
  read() {
    if (!existsSync(this.path)) { this.size = 0; return []; }
    let buf = readFileSync(this.path);
    if (buf.length && buf[buf.length - 1] !== 0x0a) {
      // Torn final append: it never returned, so no caller was answered. Keep the bytes, cut them off.
      const keep = buf.lastIndexOf(0x0a) + 1, torn = buf.subarray(keep);
      const quarantine = join(this.dir, 'journal.torn-' + Date.now() + '-' + sha256Hex(torn.toString('base64')).slice(0, 12) + '.bin');
      writeFileSync(quarantine, torn, {flag: 'wx', mode: 0o600});
      truncateSync(this.path, keep);
      const fd = openSync(this.path, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
      this.recovery.torn_tail = {bytes: torn.length, quarantined_to: basename(quarantine), kept_bytes: keep};
      buf = buf.subarray(0, keep);
    }
    const lines = buf.length ? buf.toString('utf8').slice(0, -1).split('\n') : [];
    let head = JOURNAL_GENESIS;
    const records = lines.map((line, i) => {
      let r;
      try { r = JSON.parse(line); } catch { fail('JOURNAL_CORRUPT_LINE:' + (i + 1), 500); }
      if (!r || typeof r !== 'object') fail('JOURNAL_CORRUPT_LINE:' + (i + 1), 500);
      const {line_hash, ...body} = r;
      if (r.seq !== i + 1 || r.previous_hash !== head || hashObject(body) !== line_hash) fail('JOURNAL_CHAIN_BROKEN:' + (i + 1), 500);
      head = line_hash;
      return r;
    });
    this.head = head; this.count = records.length; this.size = buf.length;
    return records;
  }
  failStop(reason, detail) {
    this.failed = {reason, detail: detail || null, at: new Date().toISOString()};
    return new MarketError('JOURNAL_UNAVAILABLE', 503, reason);
  }
  append(record) {
    if (this.failed) throw new MarketError('JOURNAL_UNAVAILABLE', 503, this.failed.reason);
    const body = Object.assign({seq: this.count + 1, previous_hash: this.head}, record);
    body.line_hash = hashObject(body);
    const line = Buffer.from(JSON.stringify(body) + '\n', 'utf8'), io = this.io, created = this.size === 0;
    let fd;
    try { fd = io.openSync(this.path, 'a'); } catch (error) { throw this.failStop('JOURNAL_OPEN_FAILED', error.code || String(error)); }
    try {
      if (io.fstatSync(fd).size !== this.size) throw this.failStop('JOURNAL_CHANGED_BY_ANOTHER_WRITER');
      if (!this.ownsLock()) throw this.failStop('JOURNAL_LOCK_LOST');
      try {
        let offset = 0;
        while (offset < line.length) offset += io.writeSync(fd, line, offset, line.length - offset);
        io.fsyncSync(fd);
      } catch (error) {
        // Undo the partial or unsynced line, then stop: the outcome on disk is no longer known for certain.
        let truncated = false;
        try { io.ftruncateSync(fd, this.size); truncated = true; io.fsyncSync(fd); } catch { /* reported below; a later restart verifies the file again */ }
        throw this.failStop(truncated ? 'JOURNAL_WRITE_FAILED' : 'JOURNAL_WRITE_FAILED_UNTRUNCATED', error.code || String(error));
      }
    } finally { try { io.closeSync(fd); } catch { /* closing a failed descriptor */ } }
    if (created) { try { const d = openSync(this.dir, 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* directory fsync unsupported */ } }
    this.size += line.length; this.head = body.line_hash; this.count = body.seq;
    return body;
  }
  status() {
    return {kind: 'file', records: this.count, bytes: this.size, writable: !this.failed, failed: this.failed, recovery: this.recovery};
  }
  close() {
    if (!this.locked) return;
    this.locked = false;
    HELD_LOCKS.delete(this.lockPath);
    if (this.ownsLock()) { try { unlinkSync(this.lockPath); } catch { /* already removed */ } }
  }
}
/** In-memory journal with the same chain format, for tests and benchmarks. */
export class MemoryJournal {
  constructor() { this.records = []; this.head = JOURNAL_GENESIS; this.count = 0; this.failed = null; }
  read() { return this.records.slice(); }
  append(record) {
    const body = Object.assign({seq: this.count + 1, previous_hash: this.head}, record);
    body.line_hash = hashObject(body);
    this.records.push(body); this.head = body.line_hash; this.count = body.seq;
    return body;
  }
  status() { return {kind: 'memory', records: this.count, writable: true, failed: null, recovery: null}; }
  close() {}
}
export function writeSecretFile(path, value) { writeFileSync(path, value, {mode: 0o600}); }
