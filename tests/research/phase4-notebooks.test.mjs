// Phase IV research notebooks: the six notebooks exist with their stored outputs, state their data, reproduction and
// boundary, and the data helper they call is deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = new URL('../../', import.meta.url);
const NAMES = ['01_dMRV_Quantification', '02_Carbon_Valuation', '03_Market_Simulation', '04_Transaction_Cost_Analysis', '05_Incremental_Verification_Benchmark', '06_Rights_State_Validation'];
const HELPER = fileURLToPath(new URL('scripts/research/phase4-notebook-data.mjs', root));

test('the six notebooks are executed, error-free and label their data', () => {
  const builder = readFileSync(new URL('scripts/research/build-notebooks.py', root), 'utf8');
  for (const name of NAMES) {
    const file = new URL('notebooks/' + name + '.ipynb', root);
    assert.ok(existsSync(file), name);
    assert.ok(builder.includes('"' + name + '"'), name + ' is built by scripts/research/build-notebooks.py');
    const nb = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(nb.nbformat, 4);
    const first = [].concat(nb.cells[0].source).join('');
    assert.equal(nb.cells[0].cell_type, 'markdown');
    for (const label of ['**Data.**', '**Reproduce.**', '**Boundary.**']) assert.ok(first.includes(label), name + ' states ' + label);
    const code = nb.cells.filter(c => c.cell_type === 'code');
    assert.ok(code.length >= 4, name);
    for (const c of code) {
      assert.ok(Number.isInteger(c.execution_count), name + ': every code cell was executed');
      assert.ok(c.outputs.length > 0, name + ': every code cell has stored output');
      assert.ok(c.outputs.every(o => o.output_type !== 'error'), name + ': no stored error');
    }
    assert.ok(nb.cells.some(c => c.cell_type === 'markdown' && [].concat(c.source).join('').startsWith('## Limits')), name + ' has a Limits section');
  }
});

test('the notebook data helper is deterministic and refuses an unknown topic', () => {
  for (const topic of ['quantification', 'valuation']) {
    const a = spawnSync(process.execPath, [HELPER, topic], {encoding: 'utf8'}), b = spawnSync(process.execPath, [HELPER, topic], {encoding: 'utf8'});
    assert.equal(a.status, 0, a.stderr);
    assert.equal(a.stdout, b.stdout, topic);
  }
  const v = JSON.parse(spawnSync(process.execPath, [HELPER, 'valuation'], {encoding: 'utf8'}).stdout);
  assert.ok(v.rows.length > 0 && v.rows.every(r => r.simulation_price.headline.total_value === null && r.model_price.headline.total_value === null));
  assert.equal(spawnSync(process.execPath, [HELPER, 'nothing'], {encoding: 'utf8'}).status, 2);
});
