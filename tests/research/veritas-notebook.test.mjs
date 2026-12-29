// PROJECT VERITAS Gate H: notebook 07 is executed and labels its data, and the PoC quantities on synthetic data are
// reproducible apart from machine times, keep the quantities that need people as planned, and match the committed report.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = new URL('../../', import.meta.url);
const text = c => [].concat(c.source).join('');

test('notebook 07 is executed, error-free, labels its data and keeps the unconfirmed jar and planned quantities visible', () => {
  const nb = JSON.parse(readFileSync(new URL('notebooks/07_VERITAS_Phase_I.ipynb', root), 'utf8'));
  assert.ok(readFileSync(new URL('scripts/research/build-notebooks.py', root), 'utf8').includes('"07_VERITAS_Phase_I"'));
  for (const label of ['**Data.**', '**Reproduce.**', '**Boundary.**']) assert.ok(text(nb.cells[0]).includes(label), label);
  const code = nb.cells.filter(c => c.cell_type === 'code');
  assert.ok(code.length >= 6);
  for (const c of code) {
    assert.ok(Number.isInteger(c.execution_count));
    assert.ok(c.outputs.length > 0 && c.outputs.every(o => o.output_type !== 'error'));
  }
  const out = code.flatMap(c => c.outputs.map(o => [].concat(o.text ?? '').join(''))).join('\n');
  for (const s of ['the copied command gives the stored report for all 11 packages', 'PLANNED_NOT_MEASURED', 'NOT_CONFIRMED', '28 of 28 checks as expected', '14 of 14 checks as expected'])
    assert.ok(out.includes(s), s);
  assert.ok(!/\/home\/|\/tmp\//.test(JSON.stringify(nb)));
  assert.ok(nb.cells.some(c => c.cell_type === 'markdown' && text(c).startsWith('## Limits')));
});

test('PoC quantities: deterministic apart from machine times, equal to the committed report, people-dependent ones only planned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-veritas-poc-test-'));
  try {
    const file = join(dir, 'poc.json');
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('scripts/research/veritas-poc-metrics.mjs', root)), '--out', file, '--runs', '1'], {encoding: 'utf8'});
    assert.equal(r.status, 0, r.stderr);
    const strip = p => { const x = structuredClone(p); delete x.environment; delete x.quantities.decision_time.machine_verification_time.per_package; delete x.quantities.decision_time.machine_verification_time.median_of_medians_ms; return x; };
    const fresh = JSON.parse(readFileSync(file, 'utf8')), committed = JSON.parse(readFileSync(new URL('reports/veritas/poc-synthetic-metrics.json', root), 'utf8'));
    assert.deepEqual(strip(fresh), strip(committed));
    const q = fresh.quantities;
    assert.equal(q.decision_time.status, 'PLANNED_NOT_MEASURED');
    assert.match(q.decision_time.machine_verification_time.not, /not a decision time/);
    for (const k of ['missing_evidence', 'rework', 'reverification_cost', 'reproducibility', 'holds_not_needed']) assert.equal(q[k].status, 'MEASURED_ON_SYNTHETIC_DATA', k);
    assert.deepEqual([fresh.data_origin, fresh.real_market_validation], ['synthetic', false]);
    assert.equal(q.reproducibility.two_builds_equal, true);
    assert.deepEqual(q.reproducibility.copied_command_gives_stored_report, {packages: 11, same: 11});
    // The conditions where a method was slower than full recomputation stay in the report.
    assert.ok(q.reverification_cost.rows.some(row => row.slower_than_A.some(x => x.method === 'D')));
    // Static dependency (B) holds more than needed; C and D never do, and no method misses a needed hold.
    assert.ok(q.holds_not_needed.rows.some(row => row.B_holds_not_needed_total > 0));
    assert.ok(q.holds_not_needed.rows.every(row => !row.C_holds_not_needed_total && !row.D_holds_not_needed_total && !row.B_missed_total && !row.C_missed_total && !row.D_missed_total));
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
