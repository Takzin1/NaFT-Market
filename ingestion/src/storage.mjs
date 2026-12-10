import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,existsSync,readFileSync,writeFileSync,linkSync,unlinkSync,openSync,fsyncSync,closeSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {sha} from '../../buyer/src/verify.mjs';

const SQL = `
  CREATE TABLE IF NOT EXISTS accepted (
    lot_id TEXT PRIMARY KEY, normalized_hash TEXT NOT NULL, normalized_json TEXT NOT NULL,
    pack_hash TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS receipts (
    source TEXT NOT NULL, format TEXT NOT NULL, raw_hash TEXT NOT NULL,
    lot_id TEXT NOT NULL REFERENCES accepted(lot_id), created_at TEXT NOT NULL, PRIMARY KEY(source, format, raw_hash)
  );
  CREATE TABLE IF NOT EXISTS quarantine (
    source TEXT NOT NULL, format TEXT NOT NULL, raw_hash TEXT NOT NULL,
    reason TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(source, format, raw_hash)
  );
`;

export function openStorage(dir, {readOnly = false} = {}) {
  const root = resolve(dir);
  const objects = join(root, 'objects'), index = join(root, 'index.sqlite');
  if (readOnly && !existsSync(index)) return {db: null, objects};
  if (!readOnly) mkdirSync(objects, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(index, {readOnly});
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    if (!readOnly) db.exec('PRAGMA synchronous=FULL; ' + SQL);
    return {db, objects};
  } catch (error) {
    db.close();
    throw error;
  }
}

export function readObject(root, hash, failure = 'OBJECT_INTEGRITY') {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(failure);
  const bytes = readFileSync(join(root, hash));
  if (sha(bytes) !== hash) throw new Error(failure);
  return bytes;
}

export function syncObjects(root) {
  const fd = openSync(root, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function put(root, raw) {
  const hash = sha(raw), file = join(root, hash), temporary = join(root, '.' + randomUUID());
  try {
    writeFileSync(temporary, raw, {flag: 'wx', mode: 0o600, flush: true});
    try { linkSync(temporary, file); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally {
    try { unlinkSync(temporary); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  readObject(root, hash);
  return hash;
}
