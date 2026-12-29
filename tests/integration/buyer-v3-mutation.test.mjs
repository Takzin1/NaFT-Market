// Which value changes a signer holding the trusted key can make and re-sign without any check failing, under version 2
// and version 3 (PROJECT VERITAS, Gate D). Each value of a traded forest package is changed once and re-signed.
// The 121 values version 2 could not see fall into four classes (docs/veritas/BUYER_VERIFICATION_V3.md):
//   DERIVED_IN_V3          version 3 derives them from other content of the package;
//   NEEDS_BUYER_MATERIAL   version 3 checks them against the registry statement the buyer obtained;
//   ENGINE_INTERNAL        values of the evidence DAG engine (cache keys, slot names) the verifier does not re-derive;
//   SIGNER_STATEMENT       nothing else records them (trades, the revision counter, document times, display text).
import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyCreditPackageV3, DIMENSIONS} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';
import {verifyCreditPackage} from '../../tools/credit-verifier/verify-credit-package.mjs';
import {assembleCreditPackage, signCreditPackage, publicKeyOf} from '../../packages/buyer-verification/credit-package.mjs';
import {v3World} from '../buyer-v3-helpers.mjs';

export const CLASSES = Object.freeze({
  DERIVED_IN_V3: ['methodology.known_versions.[].supersedes', 'lineage.nodes.[].value_hash', 'lineage.edges.[].slot@calc'],
  NEEDS_BUYER_MATERIAL: ['reconciliation.runs.[].source', 'reconciliation.runs.[].statement_hash', 'reconciliation.runs.[].as_of', 'reconciliation.runs.[].run_at', 'reconciliation.runs.[].matched'],
  ENGINE_INTERNAL: ['lineage.nodes.[].key', 'lineage.edges.[].slot@other'],
  SIGNER_STATEMENT: ['credit.revision', 'credit.boundary', 'lineage.schema', 'lineage.note', 'evidence.versions.[].versions.[].at', 'trades.quantity_decimals',
    'trades.items.[].trade_id', 'trades.items.[].quantity', 'trades.items.[].price', 'trades.items.[].currency', 'trades.items.[].executed_at', 'trades.items.[].own']});
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// The version 2 change, and a plausible one: a time moved one second earlier stays well-formed.
const OPS = {
  v2: v => typeof v === 'string' ? (/[0-9a-f]$/.test(v) ? v.slice(0, -1) + (v.at(-1) === '0' ? '1' : '0') : v + 'x') : typeof v === 'number' ? v + 1 : typeof v === 'boolean' ? !v : 'x',
  plausible: v => typeof v === 'string' && ISO.test(v) ? new Date(Date.parse(v) - 1000).toISOString() : OPS.v2(v)};
const json = x => JSON.parse(JSON.stringify(x));
function leaves(v, path = [], out = []) {
  if (v === null || typeof v !== 'object') { out.push(path); return out; }
  for (const k of Array.isArray(v) ? v.keys() : Object.keys(v)) leaves(v[k], path.concat([k]), out);
  return out;
}

async function measure() {
  const w = await v3World();
  const cid = w.tradedForest(), p = json(w.pkg(cid)), ctx = w.context(cid), noStatement = {...ctx, registryStatement: null};
  const trusted = {[w.packageKeyId]: publicKeyOf(w.packageKey)};
  const keyOf = path => { const k = path.map(x => typeof x === 'number' ? '[]' : x).join('.');
    return k === 'lineage.edges.[].slot' ? k + (String(p.sections.lineage.edges[path[2]].from).startsWith('calc:') ? '@calc' : '@other') : k; };
  const failed3 = r => DIMENSIONS.some(d => r.dimensions[d].status === 'FAIL');
  const all = leaves(p.sections), out = {values: all.length};
  for (const [name, op] of Object.entries(OPS)) {
    const v2 = new Map(), v3 = new Map(), v3NoStatement = new Map();
    for (const path of all) {
      const s = json(p.sections), parent = path.slice(0, -1).reduce((o, k) => o[k], s);
      parent[path.at(-1)] = op(parent[path.at(-1)]);
      const q = signCreditPackage(assembleCreditPackage(s, {creditId: p.manifest.credit_id, createdAtMs: Date.parse(p.manifest.created_at), asOfJournalSeq: p.manifest.as_of_journal_seq}),
        {privateKey: w.packageKey, signedAtMs: w.clock.now});
      const k = keyOf(path), bump = m => m.set(k, (m.get(k) || 0) + 1);
      if (verifyCreditPackage(q, {trustedKeys: trusted}).verdict !== 'FAIL') bump(v2);
      if (!failed3(verifyCreditPackageV3(q, ctx))) bump(v3);
      if (path[0] === 'reconciliation' && !failed3(verifyCreditPackageV3(q, noStatement))) bump(v3NoStatement);
    }
    out[name] = {v2, v3, v3NoStatement};
  }
  return out;
}
const total = m => [...m.values()].reduce((a, b) => a + b, 0);
const inClass = (m, cls) => CLASSES[cls].reduce((a, k) => a + (m.get(k) || 0), 0);

test('mutation coverage: the 121 values version 2 cannot see, in four classes; what version 3 now detects', async t => {
  const r = await measure();
  const {v2, v3, v3NoStatement} = r.v2;
  // Reproduces the version 2 measurement: 902 values, 781 detected, 121 not.
  assert.equal(r.values, 902);
  assert.equal(total(v2), 121);
  const classified = Object.values(CLASSES).flat();
  assert.deepEqual([...v2.keys()].filter(k => !classified.includes(k)), [], 'every value version 2 misses is in a class');
  assert.deepEqual(Object.fromEntries(Object.keys(CLASSES).map(c => [c, inClass(v2, c)])), {DERIVED_IN_V3: 26, NEEDS_BUYER_MATERIAL: 5, ENGINE_INTERNAL: 76, SIGNER_STATEMENT: 14});
  // Version 3 detects nothing less than version 2.
  assert.deepEqual([...v3.keys()].filter(k => !v2.has(k)), []);
  // Derived values and the registry run values are now detected; with no statement the run values pass again.
  for (const k of CLASSES.DERIVED_IN_V3) assert.equal(v3.get(k) || 0, 0, k);
  for (const k of CLASSES.NEEDS_BUYER_MATERIAL) { assert.equal(v3.get(k) || 0, 0, k); assert.equal(v3NoStatement.get(k), v2.get(k), k + ' without a statement'); }
  for (const k of CLASSES.ENGINE_INTERNAL) assert.equal(v3.get(k), v2.get(k), k);
  // Malformed document times now fail; everything else a signer states alone still passes.
  assert.equal(v3.get('evidence.versions.[].versions.[].at') || 0, 0);
  for (const k of CLASSES.SIGNER_STATEMENT.filter(k => k !== 'evidence.versions.[].versions.[].at')) assert.equal(v3.get(k), v2.get(k), k);
  assert.equal(total(v3), 87);
  // With a plausible change (a well-formed earlier time), the document times are back among the undetected values.
  const pl = r.plausible;
  assert.equal(total(pl.v2), 121);
  assert.equal(pl.v3.get('evidence.versions.[].versions.[].at'), 3);
  assert.equal(total(pl.v3), 90);
  assert.equal(inClass(pl.v3, 'SIGNER_STATEMENT'), 14);
  assert.equal(inClass(pl.v3, 'ENGINE_INTERNAL'), 76);
  t.diagnostic('902 values. version 2: 781 detected, 121 not (26 derived in v3, 5 need buyer material, 76 engine internal, 14 signer statement). version 3 with full buyer material: '
    + (902 - total(v3)) + ' detected, ' + total(v3) + ' not; with a well-formed earlier time instead of a malformed one: ' + (902 - total(pl.v3)) + ' detected, ' + total(pl.v3) + ' not');
});
