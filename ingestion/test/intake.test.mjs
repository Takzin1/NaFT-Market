import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {sha} from '../../buyer/src/verify.mjs';
import {approveIntake, checkIntake, commitIntake, reverifyIntake} from '../src/intake.mjs';
import {insert, SOURCE} from '../src/ingest.mjs';
import {parseCsv} from '../src/csv.mjs';

const fixture = name => new URL('../fixtures/' + name, import.meta.url);
const files = {raw: readFileSync(fixture('rice-intake.csv')), source: readFileSync(fixture('rice-source.json')),
  mapping: readFileSync(fixture('rice-mapping.json'))};
const json = value => Buffer.from(JSON.stringify(value));
const repaired = {...files, repairs: readFileSync(fixture('rice-repairs.json'))};
const choice = (...lines) => ({decision: 'APPROVE_SELECTED_ROWS', rows: lines.map(line => ({line}))});
const one = (report, line) => report.rows.find(row => row.line === line);
const scoped = fn => {
  const scratch = mkdtempSync(join(tmpdir(), 'naft-intake-'));
  try { return fn(join(scratch, 'store'), scratch); }
  finally { rmSync(scratch, {recursive: true, force: true}); }
};
const inspect = (dbPath, fn) => {
  const db = new DatabaseSync(join(dbPath, 'index.sqlite'));
  try { return fn(db); } finally { db.close(); }
};
const count = (dir, table) => inspect(dir, db => db.prepare('SELECT count(*) AS count FROM ' + table).get().count);
const approve = (data, dir, selection) => approveIntake(data, {dir, selection, reviewSha256: checkIntake(data, dir).review_sha256});
const commit = (data, dir, approval) => commitIntake(data, {dir, approvalSha256: approval.approval_sha256});

test('dry run classifies all eight numbered rows without creating any intake files', () => scoped(dir => {
  const report = checkIntake(files, dir);
  assert.deepEqual(report.counts, {NEW: 2, DUPLICATE: 1, CONFLICT: 2, INCOMPLETE: 3});
  assert.equal(report.input.raw_sha256, sha(files.raw));
  assert.equal(report.input.mapping_version, 'synthetic-rice-columns-1');
  assert.equal(report.input.unit_version, 'synthetic-rice-units-1');
  assert.equal(report.input.source.acquired_on, '2026-12-10');
  assert.equal(one(report, 3).duplicate_of_line, 2);
  assert.equal(one(report, 6).reason, 'FILE_VALUES_DIFFER');
  assert.equal(one(report, 7).reason, 'UNIT_MISMATCH');
  assert.equal(one(report, 8).reason, 'ROW_RIGHTS_UNKNOWN');
  assert.deepEqual(one(report, 9).fields, ['price_jpy_per_t']);
  assert.throws(() => commitIntake(files, {dir, approvalSha256: '0'.repeat(64)}), /APPROVAL_NOT_FOUND/);
  assert.equal(existsSync(dir), false);
}));

test('quoted CSV supports physical line numbers and configured column names', () => scoped(dir => {
  const csv = Buffer.from('Lot,Note\r\n"SYN-1","two\r\nlines, ""quoted"""\r\nSYN-2,last\r\n');
  assert.deepEqual(parseCsv(csv), {headers: ['Lot', 'Note'], rows: [
    {line: 2, cells: ['SYN-1', 'two\nlines, "quoted"']}, {line: 4, cells: ['SYN-2', 'last']}
  ]});
  assert.throws(() => parseCsv(Buffer.from('Lot\n"broken\n')), /CSV_SYNTAX_LINE_3/);
  const config = JSON.parse(files.mapping);
  config.version = 'alternative-header-v2';
  config.columns.lot_id = '別名,ID';
  const raw = Buffer.from(files.raw.toString().replace('Farm Lot', '"別名,ID"').replaceAll('\n', '\r\n'));
  const result = checkIntake({...files, raw, mapping: json(config)}, dir);
  assert.equal(result.input.mapping_version, 'alternative-header-v2');
  assert.equal(one(result, 2).normalized.lot_id, 'SYN-RICE-A');
  assert.equal(one(result, 7).reason, 'UNIT_MISMATCH');
}));

test('unknown or denied source terms block approval and output; a repair cannot grant row rights', () => scoped(dir => {
  for (const rights of [{use: 'UNKNOWN'}, {redistribution: 'UNKNOWN'}, {redistribution: 'DENIED'}, {terms: null}]) {
    const metadata = JSON.parse(files.source);
    const input = {...files, source: json({...metadata, rights: {...metadata.rights, ...rights}})};
    const report = checkIntake(input, dir);
    assert.equal(report.approval_allowed, false);
    assert.throws(() => approveIntake(input, {dir, reviewSha256: report.review_sha256, selection: choice(2)}), /SOURCE_USE_OR_REDISTRIBUTION_UNCONFIRMED/);
    assert.throws(() => commitIntake(input, {dir, approvalSha256: '0'.repeat(64)}), /SOURCE_USE_OR_REDISTRIBUTION_UNCONFIRMED/);
    assert.equal(existsSync(dir), false);
  }
  const patch = JSON.parse(repaired.repairs);
  patch.rows = [{line: 8, cells: {'Row Terms': 'ALLOWED'}}];
  assert.throws(() => checkIntake({...files, repairs: json(patch)}, dir), /REPAIR_ROW_INVALID/);
  patch.rows[0].cells = {'Reported Quantity': '2'};
  assert.throws(() => checkIntake({...files, repairs: json(patch)}, dir), /REPAIR_NOT_ALLOWED_LINE_8/);
}));

test('repairs replace only abnormal rows and normal-only intake requires an explicit row selection', () => scoped(dir => {
  const report = checkIntake(repaired, dir);
  assert.deepEqual(report.counts, {NEW: 4, DUPLICATE: 2, CONFLICT: 0, INCOMPLETE: 2});
  assert.deepEqual(one(report, 2), one(checkIntake(files, dir), 2));
  assert.equal(one(report, 7).normalized.quantity_tco2e, '1');
  const patch = JSON.parse(repaired.repairs);
  patch.rows.push({line: 2, cells: {'Reported Quantity': '2'}});
  assert.throws(() => checkIntake({...files, repairs: json(patch)}, dir), /REPAIR_NOT_ALLOWED_LINE_2/);
  assert.throws(() => approveIntake(repaired, {dir, reviewSha256: report.review_sha256, selection: {rows: [{line: 2}]}}), /EXPLICIT_APPROVAL_REQUIRED/);
  for (const line of [3, 6, 8, 9]) assert.throws(() => approve(repaired, dir, choice(line)), /ROW_NOT_APPROVABLE|EXPLICIT_CORRECTION_REQUIRED/);
  const ok = approve(repaired, dir, choice(2));
  assert.equal(count(dir, 'accepted'), 0);
  assert.equal(commit(repaired, dir, ok).rows.length, 1);
  assert.equal(count(dir, 'accepted'), 1);
  assert.throws(() => reverifyIntake({dir, lotId: 'SYN-RICE-UNKNOWN', version: 1}), /APPROVED_VERSION_NOT_FOUND/);
}));

test('changed bytes, mapping, unit version, conditions or repairs require a new check after approval', () => scoped(dir => {
  const approved = approve(repaired, dir, choice(2, 7)), config = JSON.parse(files.mapping);
  const modified = [
    {...repaired, raw: Buffer.from(files.raw.toString().replaceAll('\n', '\r\n')), repairs: null},
    {...repaired, source: json({...JSON.parse(files.source), provider: 'Revised synthetic provider'})},
    {...repaired, mapping: json({...config, version: 'changed-columns'}), repairs: null},
    {...repaired, mapping: json({...config, units: {...config.units, version: 'changed-units'}}), repairs: null},
    {...repaired, repairs: json(JSON.parse(repaired.repairs))}
  ];
  for (const input of modified) assert.throws(() => commit(input, dir, approved), /RECHECK_REQUIRED/);
  assert.equal(count(dir, 'accepted'), 0);
  const alteredApproval = 'c'.repeat(64);
  assert.throws(() => commitIntake(repaired, {dir, approvalSha256: alteredApproval}), /APPROVAL_NOT_FOUND/);
  assert.equal(commit(repaired, dir, approved).rows.length, 2);
  assert.throws(() => commit(modified[1], dir, approved), /RECHECK_REQUIRED/);
}));

test('rollback after a failed second insert leaves no accepted rows or receipts; retry commits exactly once', () => scoped(dir => {
  const approved = approve(repaired, dir, choice(2, 4, 7));
  inspect(dir, db => db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON intake_rows WHEN NEW.line=4 BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;"));
  assert.throws(() => commit(repaired, dir, approved), /synthetic failure/);
  for (const table of ['accepted', 'intake_rows', 'intake_batches']) assert.equal(count(dir, table), 0);
  assert.equal(count(dir, 'intake_approvals'), 1);
  inspect(dir, db => db.exec('DROP TRIGGER fail_import;'));
  const first = commit(repaired, dir, approved), again = commit(repaired, dir, approved);
  assert.equal(first.status, 'COMMITTED');
  assert.equal(again.status, 'ALREADY_COMMITTED');
  assert.deepEqual(first.rows, again.rows);
  assert.equal(count(dir, 'accepted'), 3);
  assert.equal(count(dir, 'intake_rows'), 3);
}));

test('concurrent-state fence detects a v1 insert between review and v2 commit', () => scoped(dir => {
  const approved = approve(files, dir, choice(2));
  assert.equal(insert(json(one(checkIntake(files, dir), 2).normalized), {dir, source: SOURCE, format: 'json'}).status, 'ACCEPTED');
  assert.throws(() => commit(files, dir, approved), /RECHECK_REQUIRED/);
  assert.equal(count(dir, 'accepted'), 1);
  assert.equal(count(dir, 'intake_batches'), 0);
}));

test('a correction names its predecessor, retains the original pack, and verifies both versions', () => scoped(dir => {
  const initial = commit(repaired, dir, approve(repaired, dir, choice(5)));
  const latest = checkIntake(files, dir);
  const changed = one(latest, 6), old = initial.rows[0];
  assert.equal(changed.reason, 'STORED_VALUES_DIFFER');
  assert.throws(() => approve(files, dir, choice(6)), /EXPLICIT_CORRECTION_REQUIRED/);
  const selection = {decision: 'APPROVE_SELECTED_ROWS', rows: [{line: 6, supersedes: {version: 1, pack_sha256: old.pack_sha256}}]};
  const approved = approve(files, dir, selection);
  const newer = commit(files, dir, approved).rows[0];
  assert.equal(newer.version, 2);
  assert.notEqual(newer.pack_sha256, old.pack_sha256);
  assert.equal(count(dir, 'accepted'), 1);
  assert.equal(count(dir, 'intake_revisions'), 1);
  for (const version of [old, newer]) {
    const report = reverifyIntake({dir, lotId: 'SYN-RICE-C', version: version.version});
    assert.equal(report.pack_sha256, version.pack_sha256);
    assert.equal(report.verification.checks.python.code, 'PYTHON_FRACTION_MATCH');
    assert.equal(report.verification.formal_certification, false);
    assert.equal(report.verification.market_quote, false);
  }
  assert.deepEqual(commit(files, dir, approved).rows, [newer]);
}));

test('tampering with raw bytes, mapping, repair or buyer pack fails re-verification', () => scoped(dir => {
  const a = approve(repaired, dir, choice(7));
  const row = commit(repaired, dir, a).rows[0], options = {dir, lotId: row.lot_id, version: 1};
  for (const hash of [a.input.raw_sha256, a.input.mapping_sha256, a.input.repairs_sha256, row.pack_sha256]) {
    const path = join(dir, 'objects', hash), original = readFileSync(path);
    writeFileSync(path, 'incorrect bytes');
    assert.throws(() => reverifyIntake(options), /INTEGRITY/);
    writeFileSync(path, original);
  }
  assert.equal(reverifyIntake(options).status, 'REVERIFIED');
}));

test('local CLI runs check, approve, commit, retry and both provenance and buyer verification', () => scoped(dir => {
  const intake = fileURLToPath(new URL('../intake-cli.mjs', import.meta.url));
  const cli = (script, args) => {
    const run = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', timeout: 15000});
    assert.equal(run.status, 0, run.error?.message || run.stderr);
    return JSON.parse(run.stdout);
  };
  const inputs = [dir, ...['rice-intake.csv', 'rice-source.json', 'rice-mapping.json'].map(name => fileURLToPath(fixture(name)))];
  const repairs = ['--repairs', fileURLToPath(fixture('rice-repairs.json'))];
  const report = cli(intake, ['check', ...inputs, ...repairs]);
  const approval = cli(intake, ['approve', ...inputs, report.review_sha256, fileURLToPath(fixture('rice-selection.json')), ...repairs]);
  const args = ['commit', ...inputs, approval.approval_sha256, ...repairs];
  const result = cli(intake, args);
  assert.equal(result.rows.length, 4);
  assert.equal(cli(intake, args).status, 'ALREADY_COMMITTED');
  const verified = cli(intake, ['reverify', dir, result.rows[0].lot_id, '1']);
  assert.equal(verified.verification.checks.python.code, 'PYTHON_FRACTION_MATCH');
  const standalone = cli(fileURLToPath(new URL('../../buyer/cli.mjs', import.meta.url)),
    [verified.pack_path, '--expected-sha256', result.rows[0].pack_sha256]);
  assert.equal(standalone.checks.evidence.status, 'MATCH');
  assert.equal(standalone.checks.python.code, 'PYTHON_FRACTION_MATCH');
}));

test('unavailable independent Python blocks the whole approved batch before acceptance', () => scoped((dir, scratch) => {
  const approval = approve(repaired, dir, choice(2, 4));
  const script = fileURLToPath(new URL('../intake-cli.mjs', import.meta.url));
  const inputs = ['rice-intake.csv', 'rice-source.json', 'rice-mapping.json'].map(name => fileURLToPath(fixture(name)));
  const run = spawnSync(process.execPath,
    [script, 'commit', dir, ...inputs, approval.approval_sha256, '--repairs', fileURLToPath(fixture('rice-repairs.json'))],
    {encoding: 'utf8', timeout: 15000, env: {...process.env, PATH: scratch}});
  assert.equal(run.status, 1, run.error?.message || run.stderr);
  const refusals = run.stderr.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.deepEqual(refusals, [{status: 'REFUSED', reason: 'BUYER_VERIFICATION_FAILED'}]);
  for (const table of ['accepted', 'intake_rows', 'intake_batches']) assert.equal(count(dir, table), 0);
  assert.equal(commit(repaired, dir, approval).rows.length, 2);
}));
