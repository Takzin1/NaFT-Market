// The judge demo's data set (PROJECT VERITAS, Gate H): the committed folders verify with the copied version 3 command to
// the stored reports, a rebuild gives the same files, and a changed file is caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, cpSync, readFileSync, writeFileSync, readdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {main} from '../../scripts/demo/veritas-judge-demo.mjs';

const DATA = fileURLToPath(new URL('../../examples/veritas-buyer-packages/', import.meta.url));
const quiet = async fn => { const log = console.log, error = console.error, lines = []; console.log = console.error = (...a) => lines.push(a.join(' ')); try { return {code: await fn(), lines}; } finally { console.log = log; console.error = error; } };

test('judge demo: the committed data set verifies, rebuilds the same, carries no key, and a changed package is caught', async () => {
  const index = JSON.parse(readFileSync(join(DATA, 'index.json'), 'utf8'));
  assert.equal(index.items.length, 11);
  assert.deepEqual([index.data_origin, index.real_market_validation, index.time_basis], ['synthetic', false, 'SIMULATED_CLOCK']);
  const counts = {};
  for (const it of index.items) counts[it.market_eligibility] = (counts[it.market_eligibility] ?? 0) + 1;
  assert.deepEqual(counts, {PASS: 3, UNKNOWN: 1, FAIL: 6, STALE: 1});
  // A status is never a decision: the stored reports keep the verifier's boundary fields.
  for (const it of index.items) {
    const r = JSON.parse(readFileSync(join(DATA, it.folder, 'report.json'), 'utf8'));
    assert.equal(r.decision.made_by_verifier, false, it.folder);
    assert.equal(r.legal_rights.status, 'NOT_ESTABLISHED', it.folder);
    assert.equal(r.time.status, 'UNVERIFIED', it.folder);
  }
  // No private key material and no local paths in any file.
  for (const f of readdirSync(DATA, {recursive: true}).map(String).filter(f => f.endsWith('.json') || f.endsWith('.txt') || f.endsWith('.md'))) {
    const text = readFileSync(join(DATA, f), 'utf8');
    assert.ok(!/PRIVATE KEY|private_key|privateKey|\/home\/|\/tmp\//.test(text), f);
  }

  let r = await quiet(() => main(['--check', DATA]));
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(r.lines.some(l => l.includes('the copied command gives the stored report for all 11 packages')));

  // One changed value in a stored package: the stored report no longer follows from the stored files.
  const copy = mkdtempSync(join(tmpdir(), 'nftm-veritas-demo-test-'));
  try {
    cpSync(DATA, copy, {recursive: true});
    const p = join(copy, index.items[0].folder, 'package.json'), pkg = readFileSync(p, 'utf8');
    assert.ok(pkg.includes('"60"'));
    writeFileSync(p, pkg.replace('"60"', '"61"'));
    r = await quiet(() => main(['--check', copy]));
    assert.equal(r.code, 1);
    assert.ok(r.lines.some(l => l.includes(index.items[0].folder)), r.lines.join('\n'));
  } finally { rmSync(copy, {recursive: true, force: true}); }
});
