import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prepareMintPlan } from '../prepare.mjs';
const fixture = JSON.parse(readFileSync(new URL('../../ieee/fixtures/ieee-tokenization-synthetic-v1.json', import.meta.url)));
const recipient = '0x' + '12'.repeat(20);
const plan = x => prepareMintPlan(x, 31337, recipient);
test('preview gates, exact micro-units, deterministic lineage', () => {
  const a = plan(fixture);
  assert.deepEqual(a, plan(fixture));
  assert.deepEqual(a.calls.map(c => c.args[5]), ['1000000', '1500000']);
  assert.deepEqual(a.calls.map(c => c.serial), ['SYN-001', 'SYN-002']);
  assert.equal(a.calls[0].args[1], '0x' + fixture.source_package_hash);
  assert.equal(a.transactionSubmitted, false);
  assert.equal(a.productionMintAuthorized, false);
});
test('mainnet and malformed recipients rejected', () => {
  assert.throws(() => prepareMintPlan(fixture, 1, recipient), /TESTNET_CHAIN_REQUIRED/);
  assert.throws(() => prepareMintPlan(fixture, 31337, '0x' + '00'.repeat(20)), /INVALID_RECIPIENT/);
});
test('formal certification, live registry and retired-only input fail closed', () => {
  assert.throws(() => plan({...fixture, formal_certification: true}));
  assert.throws(() => plan({...fixture, registry_id: 'REAL'}));
  assert.throws(() => plan({...fixture, items: [fixture.items[2]]}), /NO_ELIGIBLE/);
});
test('duplicate evidence and serial rejected', () => {
  const x = structuredClone(fixture);
  x.items[1].evidence_digest = x.items[0].evidence_digest;
  assert.throws(() => plan(x), /DUPLICATE_EVIDENCE/);
  x.items[1].serial = x.items[0].serial;
  assert.throws(() => plan(x));
});
