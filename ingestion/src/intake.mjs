import {join} from 'node:path';
import {sha, verify} from '../../buyer/src/verify.mjs';
import {buildPack} from './ingest.mjs';
import {digest, ensure, HEX, mappedRows, readInput} from './intake-input.mjs';
import {openStorage, put, readObject, syncObjects} from './storage.mjs';

const schema = `
  CREATE TABLE IF NOT EXISTS intake_approvals (
    approval_hash TEXT PRIMARY KEY, approved_json TEXT NOT NULL, approved_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS intake_batches (
    approval_hash TEXT PRIMARY KEY REFERENCES intake_approvals(approval_hash), committed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS intake_revisions (
    lot_id TEXT NOT NULL REFERENCES accepted(lot_id), version INTEGER NOT NULL CHECK(version > 1),
    normalized_hash TEXT NOT NULL, normalized_json TEXT NOT NULL, pack_hash TEXT NOT NULL,
    previous_pack_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(lot_id, version)
  );
  CREATE TABLE IF NOT EXISTS intake_rows (
    approval_hash TEXT NOT NULL REFERENCES intake_batches(approval_hash), line INTEGER NOT NULL CHECK(line > 1),
    lot_id TEXT NOT NULL REFERENCES accepted(lot_id), version INTEGER NOT NULL CHECK(version > 0),
    PRIMARY KEY(approval_hash, line), UNIQUE(lot_id, version)
  );
`;
const get = (db, sql, ...args) => db.prepare(sql).get(...args);
const run = (db, sql, ...args) => db.prepare(sql).run(...args);
const hasTable = (db, name) => Boolean(db && get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));
const versionOne = 'SELECT 1 AS version, * FROM accepted WHERE lot_id=?';
const readVersion = (db, lotID, version) => version === 1 ? get(db, versionOne, lotID)
  : get(db, 'SELECT * FROM intake_revisions WHERE lot_id=? AND version=?', lotID, version);
const encodePack = pack => Buffer.from(JSON.stringify(pack, null, 2) + '\n');
const now = () => new Date().toISOString();

function transact(db, mode, fn) {
  db.exec(mode);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
    throw error;
  }
}

function classify(rows, db) {
  const versions = hasTable(db, 'intake_revisions');
  const current = new Map(), groups = new Map();
  for (const row of rows) {
    if (!row.lot_id) continue;
    if (!groups.has(row.lot_id)) {
      groups.set(row.lot_id, new Set());
      current.set(row.lot_id, db ? (versions
        ? get(db, 'SELECT * FROM intake_revisions WHERE lot_id=? ORDER BY version DESC LIMIT 1', row.lot_id)
        : undefined) ?? get(db, versionOne, row.lot_id) : undefined);
    }
    groups.get(row.lot_id).add(row.normalized_sha256);
  }
  const seen = new Map();
  return rows.map(row => {
    if (!row.lot_id) return row;
    const stored = current.get(row.lot_id);
    if (stored) {
      const same = stored.normalized_hash === row.normalized_sha256;
      return {...row, classification: same ? 'DUPLICATE' : 'CONFLICT',
        reason: same ? 'STORED_MATCH' : 'STORED_VALUES_DIFFER',
        current: {version: stored.version, normalized_sha256: stored.normalized_hash, pack_sha256: stored.pack_hash,
          normalized: JSON.parse(stored.normalized_json)}};
    }
    if (groups.get(row.lot_id).size > 1) return {...row, classification: 'CONFLICT', reason: 'FILE_VALUES_DIFFER'};
    if (seen.has(row.lot_id)) return {...row, classification: 'DUPLICATE', reason: 'FILE_MATCH', duplicate_of_line: seen.get(row.lot_id)};
    seen.set(row.lot_id, row.line);
    return {...row, classification: 'NEW'};
  });
}
function review(input, db) {
  const original = classify(mappedRows(input, false), db);
  if (input.replacements.size) {
    const byLine = new Map(original.map(row => [row.line, row]));
    for (const line of input.replacements.keys()) {
      const target = byLine.get(line);
      ensure(['CONFLICT', 'INCOMPLETE'].includes(target.classification) && !target.reason?.startsWith('ROW_RIGHTS_'), 'REPAIR_NOT_ALLOWED_LINE_' + line);
    }
  }
  const rows = input.replacements.size ? classify(mappedRows(input, true), db) : original;
  const counts = {NEW: 0, DUPLICATE: 0, CONFLICT: 0, INCOMPLETE: 0};
  for (const row of rows) counts[row.classification]++;
  const result = {schema: 'naft-intake-review/2', input: input.manifest, approval_allowed: input.canDistribute,
    gate: input.canDistribute ? null : 'SOURCE_USE_OR_REDISTRIBUTION_UNCONFIRMED', counts, rows};
  return {...result, review_sha256: digest(result)};
}

export function checkIntake(files, dir) {
  const input = readInput(files), {db} = openStorage(dir, {readOnly: true});
  try { return db ? transact(db, 'BEGIN', () => review(input, db)) : review(input, null); }
  finally { db?.close(); }
}

function selectRows(report, selection) {
  ensure(selection?.decision === 'APPROVE_SELECTED_ROWS' && Array.isArray(selection.rows) && selection.rows.length > 0 &&
    Object.keys(selection).length === 2, 'EXPLICIT_APPROVAL_REQUIRED');
  const eligible = new Map(report.rows.map(row => [row.line, row]));
  const selectedLots = new Set();
  return selection.rows.map(choice => {
    const row = eligible.get(choice?.line);
    ensure(row?.normalized && !selectedLots.has(row.lot_id), 'ROW_NOT_APPROVABLE');
    selectedLots.add(row.lot_id);
    if (row.classification === 'NEW') {
      ensure(Object.keys(choice).length === 1, 'NEW_ROW_SELECTION_INVALID');
    } else {
      ensure(row.classification === 'CONFLICT' && row.current && Object.keys(choice).length === 2 &&
        choice.supersedes?.version === row.current.version && choice.supersedes?.pack_sha256 === row.current.pack_sha256 &&
        Object.keys(choice.supersedes).length === 2, 'EXPLICIT_CORRECTION_REQUIRED');
    }
    return {line: row.line, lot_id: row.lot_id, normalized_sha256: row.normalized_sha256,
      supersedes: row.current ? {version: row.current.version, pack_sha256: row.current.pack_sha256} : null};
  }).sort((a, b) => a.line - b.line);
}

export function approveIntake(files, {dir, reviewSha256, selection}) {
  const input = readInput(files);
  ensure(input.canDistribute, 'SOURCE_USE_OR_REDISTRIBUTION_UNCONFIRMED');
  const {db} = openStorage(dir);
  try {
    db.exec(schema);
    return transact(db, 'BEGIN IMMEDIATE', () => {
      const report = review(input, db);
      ensure(HEX.test(reviewSha256) && report.review_sha256 === reviewSha256, 'RECHECK_REQUIRED');
      const approved = {schema: 'naft-intake-approval/2', input: input.manifest, review_sha256: reviewSha256, rows: selectRows(report, selection)};
      const approval_sha256 = digest(approved);
      run(db, 'INSERT OR IGNORE INTO intake_approvals VALUES (?, ?, ?)', approval_sha256, JSON.stringify(approved), now());
      return {...approved, approval_sha256};
    });
  } finally { db.close(); }
}

function readApproval(db, id) {
  ensure(HEX.test(id) && hasTable(db, 'intake_approvals'), 'APPROVAL_NOT_FOUND');
  const record = get(db, 'SELECT approved_json FROM intake_approvals WHERE approval_hash=?', id);
  ensure(record && sha(record.approved_json) === id, 'APPROVAL_NOT_FOUND_OR_DAMAGED');
  return JSON.parse(record.approved_json);
}

function batchResult(db, objects, id, status, approval) {
  const manifest = approval.input;
  for (const hash of [manifest.raw_sha256, manifest.source_sha256, manifest.mapping_sha256, manifest.repairs_sha256]) {
    if (hash) readObject(objects, hash);
  }
  const stored = db.prepare('SELECT line, lot_id, version FROM intake_rows WHERE approval_hash=? ORDER BY line').all(id);
  ensure(stored.length === approval.rows.length, 'BATCH_INDEX_MISMATCH');
  const rows = stored.map((row, index) => {
    const expected = approval.rows[index], version = readVersion(db, row.lot_id, row.version);
    ensure(row.line === expected.line && row.lot_id === expected.lot_id && row.version === (expected.supersedes?.version ?? 0) + 1
      && version?.normalized_hash === expected.normalized_sha256, 'BATCH_INDEX_MISMATCH');
    readObject(objects, version.pack_hash, 'PACK_INTEGRITY');
    return {...row, normalized_sha256: version.normalized_hash, pack_sha256: version.pack_hash, pack_path: join(objects, version.pack_hash)};
  });
  return {status, approval_sha256: id, raw_sha256: manifest.raw_sha256, rows};
}

export function commitIntake(files, {dir, approvalSha256}) {
  const input = readInput(files);
  ensure(input.canDistribute, 'SOURCE_USE_OR_REDISTRIBUTION_UNCONFIRMED');
  // A missing approval or changed input should not initialize a new store.
  const existing = openStorage(dir, {readOnly: true}).db;
  ensure(existing, 'APPROVAL_NOT_FOUND');
  try { readApproval(existing, approvalSha256); } finally { existing.close(); }
  const {db, objects} = openStorage(dir);
  try {
    return transact(db, 'BEGIN IMMEDIATE', () => {
      const approval = readApproval(db, approvalSha256);
      ensure(digest(input.manifest) === digest(approval.input), 'RECHECK_REQUIRED');
      if (get(db, 'SELECT 1 FROM intake_batches WHERE approval_hash=?', approvalSha256)) {
        return batchResult(db, objects, approvalSha256, 'ALREADY_COMMITTED', approval);
      }
      const report = review(input, db);
      ensure(report.review_sha256 === approval.review_sha256, 'RECHECK_REQUIRED');
      const selected = new Map(report.rows.map(row => [row.line, row]));
      const prepared = approval.rows.map(row => {
        const normalized = selected.get(row.line).normalized;
        ensure(digest(normalized) === row.normalized_sha256, 'RECHECK_REQUIRED');
        const pack = buildPack(normalized);
        ensure(verify(pack).review_status === 'REPRODUCED_NOT_PURCHASE_APPROVAL', 'BUYER_VERIFICATION_FAILED');
        return {row, normalized, bytes: encodePack(pack)};
      });
      const at = now();
      for (const bytes of [files.raw, files.source, files.mapping, files.repairs]) if (bytes) put(objects, bytes);
      run(db, 'INSERT INTO intake_batches VALUES (?, ?)', approvalSha256, at);
      for (const {row, normalized, bytes} of prepared) {
        const packHash = put(objects, bytes);
        const version = row.supersedes ? row.supersedes.version + 1 : 1;
        const values = [row.normalized_sha256, JSON.stringify(normalized), packHash];
        if (version === 1) run(db, 'INSERT INTO accepted VALUES (?, ?, ?, ?, ?)', row.lot_id, ...values, at);
        else run(db, 'INSERT INTO intake_revisions VALUES (?, ?, ?, ?, ?, ?, ?)',
          row.lot_id, version, ...values, row.supersedes.pack_sha256, at);
        run(db, 'INSERT INTO intake_rows VALUES (?, ?, ?, ?)', approvalSha256, row.line, row.lot_id, version);
      }
      syncObjects(objects);
      return batchResult(db, objects, approvalSha256, 'COMMITTED', approval);
    });
  } finally { db.close(); }
}

export function reverifyIntake({dir, lotId, version}) {
  ensure(Number.isSafeInteger(version) && version >= 1, 'VERSION_REQUIRED');
  const {db, objects} = openStorage(dir, {readOnly: true});
  ensure(db, 'APPROVED_VERSION_NOT_FOUND');
  try {
    return transact(db, 'BEGIN', () => {
      ensure(hasTable(db, 'intake_rows'), 'APPROVED_VERSION_NOT_FOUND');
      const row = get(db, 'SELECT * FROM intake_rows WHERE lot_id=? AND version=?', lotId, version);
      ensure(row, 'APPROVED_VERSION_NOT_FOUND');
      const approval = readApproval(db, row.approval_hash), manifest = approval.input;
      const input = readInput({raw: readObject(objects, manifest.raw_sha256), source: readObject(objects, manifest.source_sha256),
        mapping: readObject(objects, manifest.mapping_sha256), repairs: manifest.repairs_sha256 ? readObject(objects, manifest.repairs_sha256) : null});
      ensure(input.canDistribute && digest(input.manifest) === digest(manifest), 'SOURCE_PROVENANCE_MISMATCH');
      const approved = approval.rows.find(item => item.line === row.line);
      const actual = mappedRows(input, true).find(item => item.line === row.line), stored = readVersion(db, lotId, version);
      ensure(approved && actual?.lot_id === lotId && actual.normalized_sha256 === approved.normalized_sha256 &&
        approved.lot_id === lotId && stored?.normalized_hash === approved.normalized_sha256 &&
        sha(stored.normalized_json) === stored.normalized_hash && version === (approved.supersedes?.version ?? 0) + 1,
      'ROW_PROVENANCE_MISMATCH');
      if (version > 1) {
        const previous = readVersion(db, lotId, version - 1);
        ensure(previous?.pack_hash === approved.supersedes.pack_sha256 && stored.previous_pack_hash === previous.pack_hash, 'VERSION_CHAIN_MISMATCH');
      }
      const bytes = readObject(objects, stored.pack_hash, 'PACK_INTEGRITY');
      ensure(sha(encodePack(buildPack(actual.normalized))) === stored.pack_hash, 'PACK_PROVENANCE_MISMATCH');
      const verification = verify(JSON.parse(bytes), {rawHash: sha(bytes)});
      ensure(verification.review_status === 'REPRODUCED_NOT_PURCHASE_APPROVAL', 'BUYER_VERIFICATION_FAILED');
      return {status: 'REVERIFIED', lot_id: lotId, version, line: row.line, approval_sha256: row.approval_hash,
        input: manifest, pack_sha256: stored.pack_hash, pack_path: join(objects, stored.pack_hash), verification};
    });
  } finally { db.close(); }
}
