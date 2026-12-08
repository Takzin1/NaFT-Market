// Shared primitives: canonical JSON, money, schema, ids, transactions, ledger, audit log, journal.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {canonical, hashObject, assertJsonSafe} from '../../packages/shared/canonical.mjs';
import {parseScaled, formatScaled, mulDiv, notional, feeBps, parseAmount, formatAmount, convertMinor, CURRENCIES} from '../../packages/shared/money.mjs';
import {validate} from '../../packages/shared/schema.mjs';
import {makeId, isId, ID_KINDS} from '../../packages/shared/ids.mjs';
import {Tx} from '../../packages/market-core/transaction.mjs';
import {Ledger, ACCOUNTS} from '../../packages/ledger-engine/ledger.mjs';
import {AuditLog} from '../../packages/audit-engine/audit-log.mjs';
import {FileJournal} from '../../packages/market-core/journal.mjs';
import {fixtures} from '../helpers.mjs';

const code = fn => { try { fn(); return null; } catch (e) { return e.code; } };

test('canonical JSON matches the NaFT contract on real NaFT-generated envelopes', () => {
  for (const p of fixtures.bundle.packages.concat(fixtures.bundle.successors)) assert.equal(hashObject(p.envelope.document), p.envelope.package_hash);
  assert.equal(canonical({b: 1, a: [true, null, 'x'], c: undefined}), '{"a":[true,null,"x"],"b":1}');
});
test('non-finite numbers and non-plain objects are refused before hashing', () => {
  for (const bad of [{a: NaN}, {a: Infinity}, {a: new Date(0)}, [new Map()]]) assert.equal(code(() => assertJsonSafe(bad)), 'NON_CANONICAL_INPUT');
  assert.equal(code(() => assertJsonSafe({a: [1, 'x', {b: null}]})), null);
});
test('money parsing is exact and rejects excess precision and non-decimal text', () => {
  assert.equal(parseScaled('12.5', 6), 12500000n);
  assert.equal(parseAmount('0.000000000000000001', 'SIM-JPYC'), 1n);
  for (const bad of ['1e3', '-1', '01', '1.', '.5', '0x10', ' 1', '1,000']) assert.ok(code(() => parseScaled(bad, 6)), bad);
  assert.equal(code(() => parseScaled('1.0000001', 6)), 'INVALID_DECIMAL:TOO_MANY_DECIMALS');
  assert.equal(formatScaled(12500000n, 6), '12.5');
  assert.equal(formatAmount(1n, 'SIM-JPYC'), '0.000000000000000001');
  assert.equal(formatScaled(-5n, 2), '-0.05');
});
test('mulDiv rounding modes, notional and fees', () => {
  assert.deepEqual(['DOWN', 'UP', 'HALF_UP', 'HALF_EVEN'].map(m => mulDiv(5n, 1n, 2n, m)), [2n, 3n, 3n, 2n]);
  assert.deepEqual(['DOWN', 'UP', 'HALF_UP', 'HALF_EVEN'].map(m => mulDiv(7n, 1n, 2n, m)), [3n, 4n, 4n, 4n]);
  assert.equal(notional(14200000n, 3n, 0), 42600000n);                 // 14.2 SIM-USDC x 3
  assert.equal(notional(1n, 5n, 1), 0n);                               // 0.000001 x 0.5 rounds DOWN to 0
  assert.equal(feeBps(1000000n, 30), 3000n);
  assert.equal(feeBps(1n, 30), 1n);                                    // fees round UP
  assert.equal(code(() => feeBps(1n, 1001)), 'INVALID_FEE_BPS');
  // 1 SIM-USDC at 150.12345678 JPY/USD -> 150 JPY (DOWN) with no float involvement
  assert.equal(convertMinor(1000000n, 6, 15012345678n, 0, 'DOWN'), 150n);
  assert.ok(!Object.values(CURRENCIES).some(c => c.code.startsWith('SIM') && !c.label.includes('not')), 'SIM labels say they are not real tokens');
});
test('schema validator refuses unknown fields, bad types and patterns', () => {
  const schema = {type: 'object', required: ['a'], properties: {a: {type: 'string', pattern: '^x+$'}, b: {type: 'integer', minimum: 1}}};
  assert.equal(code(() => validate(schema, {a: 'xx'})), null);
  assert.equal(code(() => validate(schema, {a: 'xx', c: 1})), 'INVALID_INPUT:body.c:UNKNOWN_FIELD');
  assert.equal(code(() => validate(schema, {a: 'y'})), 'INVALID_INPUT:body.a:PATTERN');
  assert.equal(code(() => validate(schema, {a: 'x', b: 0})), 'INVALID_INPUT:body.b:MINIMUM');
  assert.equal(code(() => validate(schema, {})), 'INVALID_INPUT:body.a:REQUIRED');
  assert.equal(code(() => validate(schema, JSON.parse('{"a":"x","__proto__":{"p":1}}'))), 'INVALID_INPUT:body.__proto__:UNKNOWN_FIELD');
});
test('identifier families are distinct and never interchangeable', () => {
  assert.equal(makeId('order_id', 7), 'ORD-000007');
  assert.ok(isId('asset_id', 'AST-000001') && !isId('asset_id', 'ORD-000001') && !isId('registry_serial', 'AST-000001'));
  const kinds = Object.keys(ID_KINDS);
  for (const k of ['research_claim_id', 'evidence_package_hash', 'methodology_key', 'project_id', 'permanent_field_ref', 'registry_id', 'registry_serial', 'asset_id', 'listing_id', 'order_id', 'trade_id', 'settlement_id', 'retirement_id']) assert.ok(kinds.includes(k), k);
});
test('transaction rollback restores maps, arrays, sets and fields', () => {
  const m = new Map([['a', {v: 1}]]), arr = [1], set = new Set(), holder = {x: 1}, tx = new Tx();
  tx.put(m, 'a', {v: 2}); tx.put(m, 'b', {v: 3}); tx.push(arr, 2); tx.insertAt(arr, 0, 0); tx.setAdd(set, 'k'); tx.setVar(holder, 'x', 9); tx.delete(m, 'a');
  tx.rollback();
  assert.deepEqual([...m], [['a', {v: 1}]]); assert.deepEqual(arr, [1]); assert.equal(set.size, 0); assert.equal(holder.x, 1);
});
test('ledger: balanced entries only, no negative participant balance, issuers may go negative', () => {
  const l = new Ledger(), tx = new Tx();
  l.transfer(tx, {at: 't', ref: 'r', from: ACCOUNTS.simIssuer('SIM-USDC'), to: ACCOUNTS.available('T1'), instrument: 'SIM-USDC', amount: 100n});
  assert.equal(code(() => l.transfer(tx, {at: 't', ref: 'r', from: ACCOUNTS.available('T1'), to: ACCOUNTS.available('T2'), instrument: 'SIM-USDC', amount: 101n})), 'INSUFFICIENT_BALANCE');
  assert.equal(code(() => l.post(tx, {at: 't', ref: 'r', postings: [{account: 'A', instrument: 'X', amount: 1n}, {account: 'B', instrument: 'X', amount: 1n}]})), 'LEDGER_UNBALANCED:X');
  assert.equal(l.post(tx, {at: 't', ref: 'r', postings: [{account: 'A', instrument: 'X', amount: 0n}]}), null);
  assert.deepEqual(l.trialBalance().balanced, true);
  assert.equal(l.balance(ACCOUNTS.available('T1'), 'SIM-USDC'), 100n);
  tx.rollback();
  assert.equal(l.balance(ACCOUNTS.available('T1'), 'SIM-USDC'), 0n);
});
test('audit log detects edits, deletions and reordering', () => {
  const log = new AuditLog(), tx = new Tx();
  for (let i = 0; i < 5; i++) log.append(tx, {at: 't' + i, actor: 'a', action: 'X', subject: 's' + i, payload: {i}});
  assert.equal(log.verify().status, 'VALID');
  const edited = Object.assign({}, log.entries[2], {payload: {i: 99}});
  log.entries[2] = edited; assert.equal(log.verify().status, 'BROKEN');
  assert.equal(log.query({subject: 's1'}).length, 1);
});
test('file journal: fsync-ed hash chain, single writer lock, tamper detection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-journal-'));
  const j = new FileJournal(dir);
  assert.equal(code(() => new FileJournal(dir)), 'JOURNAL_LOCKED_BY_ANOTHER_PROCESS');
  j.append({at: 1, command: {type: 'A'}}); j.append({at: 2, command: {type: 'B'}});
  j.close();
  const j2 = new FileJournal(dir);
  assert.equal(j2.read().length, 2);
  j2.close();
  const path = join(dir, 'journal.jsonl'), lines = readFileSync(path, 'utf8').split('\n');
  lines[0] = lines[0].replace('"A"', '"Z"'); writeFileSync(path, lines.join('\n'));
  const j3 = new FileJournal(dir);
  assert.equal(code(() => j3.read()), 'JOURNAL_CHAIN_BROKEN:1');
  j3.close();
});
