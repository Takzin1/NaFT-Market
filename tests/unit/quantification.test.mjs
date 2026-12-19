// Phase IV environmental value: methodology registry, exact formulas, quantification statuses and the independent oracle.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {loadMethodologyRegistry, readPacks} from '../../packages/quantification-engine/packs.mjs';
import {createMethodologyRegistry} from '../../packages/quantification-engine/methodology-registry.mjs';
import {quantify, evidenceRoot} from '../../packages/quantification-engine/quantify.mjs';
import {parseRational, toDecimal, mul, add, rat} from '../../packages/shared/rational.mjs';
import {merkleRoot, merkleProof, verifyMerkleProof, EMPTY_ROOT} from '../../packages/shared/merkle.mjs';

const code = fn => { try { fn(); return null; } catch (e) { return e.code; } };
const registry = loadMethodologyRegistry();
const fixtures = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url), 'utf8')).activities;
const act = id => structuredClone(fixtures.find(a => a.activity_id === id));
const RICE1 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, RICE2 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '2'};
const sha = s => createHash('sha256').update(s).digest('hex');

test('registry: shipped packs load; the public AG-005 reference is CONFIG_REQUIRED and research packs are labelled assumptions', () => {
  const list = registry.list();
  assert.equal(list.length, readPacks().length);
  const ag = list.find(p => p.methodology_id === 'JCR-AG-005');
  assert.deepEqual([ag.provenance, ag.status, ag.source_kind], ['PUBLIC_METHODOLOGY', 'CONFIG_REQUIRED', 'PUBLIC_COMMENT_DRAFT']);
  assert.deepEqual(ag.config_required, ['emission_factors', 'minimum_extension_days']);
  for (const p of list.filter(x => x.provenance === 'RESEARCH_ASSUMPTION')) {
    assert.equal(p.status, 'EXECUTABLE');
    const pack = registry.get(p.methodology_id, p.methodology_version).pack;
    for (const [name, d] of Object.entries(pack.parameters)) assert.ok(['RESEARCH_ASSUMPTION', 'SOURCE_VERIFIED'].includes(d.status), name);
    for (const key of ['methodology_id', 'methodology_version', 'applicable_conditions', 'monitoring_period', 'source_reference', 'uncertainty']) assert.ok(pack[key] !== undefined, key);
    for (const f of ['baseline_emissions', 'project_emissions', 'leakage']) assert.ok(pack.formulas[f], f);
    assert.ok(Object.values(pack.parameters).some(d => d.role === 'EMISSION_FACTOR' || d.role === 'CONVERSION'));
  }
  assert.equal(registry.get('NFTM-RES-RICE-WM', 'latest'), null, 'no implicit latest');
  assert.ok(Object.isFrozen(registry.get('NFTM-RES-RICE-WM', '1').pack.parameters), 'packs are immutable');
});

test('quantification: the rice research case matches a hand calculation, exactly and rounded down once', () => {
  const r = quantify(registry, RICE1, act('ACT-RICE-A1'));
  assert.equal(r.status, 'COMPUTED');
  assert.equal(r.monitoring.days, 90);
  // 2.5 ha x 90 d x 1.0 kgCH4/ha/d / 1000 x 30 = 6.75; project x 0.5; leakage 5 % of the difference.
  assert.deepEqual(Object.fromEntries(Object.entries(r.components).filter(([k]) => k !== 'uncertainty_deduction').map(([k, v]) => [k, v.exact])),
    {baseline_emissions: '27/4', project_emissions: '27/8', leakage: '27/160', gross_reductions: '513/160'});
  assert.deepEqual(r.quantity, {value: '2.565', exact: '513/200', unit: 'tCO2e', decimals: 3, rounding: 'FLOOR', kind: 'RESEARCH_ESTIMATE'});
  assert.deepEqual(r.range, {low: '2.565', high: '3.848', basis: 'CONSERVATIVE_LOWER_BOUND'});
  assert.equal(r.methodology.pack_hash, registry.get('NFTM-RES-RICE-WM', '1').pack_hash);
  assert.equal(r.evidence_root, evidenceRoot(act('ACT-RICE-A1').evidence));
  assert.match(r.boundary, /never a market quantity/);
  assert.deepEqual(r.dependencies.inputs.area_ha.evidence, ['EVD-RICE-A1-F']);
  for (const t of r.trace) assert.equal(typeof t.value, 'string');
});

test('quantification: pure and deterministic; input not mutated; no floating point in any output value', () => {
  const a = act('ACT-SOIL-S1'), before = structuredClone(a);
  const x = quantify(registry, {methodology_id: 'NFTM-RES-SOIL-C', methodology_version: '1'}, a), y = quantify(registry, {methodology_id: 'NFTM-RES-SOIL-C', methodology_version: '1'}, a);
  assert.deepEqual(a, before);
  assert.equal(x.result_hash, y.result_hash);
  const walk = v => { if (typeof v === 'number') assert.ok(Number.isInteger(v), 'only integers (days, counts) are numbers: ' + v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(x);
  // 0.1 + 0.2 is exact here.
  assert.equal(toDecimal(add(parseRational('0.1'), parseRational('0.2')), 1, 'FLOOR'), '0.3');
});

test('quantification: every failing group has a status and a null quantity; the order of checks is fixed', () => {
  const st = (ref, a) => { const r = quantify(registry, ref, a); if (r.status !== 'COMPUTED') assert.equal(r.quantity, null); return [r.status, r.reasons]; };
  assert.equal(st({methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '9'}, act('ACT-RICE-A1'))[0], 'UNKNOWN_METHODOLOGY');
  assert.equal(st({methodology_id: 'JCR-AG-005', methodology_version: '3.1-reference'}, act('ACT-AG005-X1'))[0], 'CONFIG_REQUIRED');
  const a = act('ACT-RICE-A1');
  assert.deepEqual(st(RICE1, {...a, inputs: {...a.inputs, area_ha: undefined}}), ['MISSING_INPUT', ['INPUT_MISSING:area_ha']]);
  assert.deepEqual(st(RICE1, {...a, inputs: {...a.inputs, area_ha: '-1'}}), ['INVALID_INPUT', ['INPUT_INVALID:area_ha']]);
  assert.deepEqual(st(RICE1, {...a, inputs: {...a.inputs, area_ha: '1e3'}}), ['INVALID_INPUT', ['INPUT_INVALID:area_ha']]);
  assert.deepEqual(st(RICE1, {...a, inputs: {...a.inputs, water_management: 'FLOODED'}}), ['INVALID_INPUT', ['INPUT_INVALID:water_management']]);
  assert.deepEqual(st(RICE1, {...a, inputs: {...a.inputs, extra: '1'}}), ['INVALID_INPUT', ['INPUT_UNDECLARED:extra']]);
  assert.equal(st(RICE1, {...a, monitoring: {start: '2026-08-29', end: '2026-06-01'}})[0], 'INVALID_MONITORING_PERIOD');
  assert.equal(st(RICE1, {...a, monitoring: {start: '2026-02-30', end: '2026-06-01'}})[0], 'INVALID_MONITORING_PERIOD');
  assert.deepEqual(st(RICE1, {...a, monitoring: {start: '2026-06-01', end: '2026-06-20'}}), ['INVALID_MONITORING_PERIOD', ['MONITORING_DAYS_OUT_OF_RANGE:20']]);
  assert.deepEqual(st(RICE1, {...a, evidence: a.evidence.filter(e => e.type !== 'water_log')}), ['MISSING_EVIDENCE', ['EVIDENCE_MISSING:water_log']]);
  assert.deepEqual(st(RICE1, act('ACT-RICE-A3')), ['NOT_APPLICABLE', ['CONDITION_FAILED:baseline_flooded']]);
  // A missing input wins over an invalid period: the order is part of the contract.
  assert.equal(st(RICE1, {...a, inputs: {...a.inputs, area_ha: undefined}, monitoring: {start: 'x', end: 'y'}})[0], 'MISSING_INPUT');
  // Malformed records are refused, not scored.
  assert.equal(code(() => quantify(registry, RICE1, {...a, activity_id: 'bad'})), 'ACTIVITY_INVALID:ID');
  assert.equal(code(() => quantify(registry, RICE1, {...a, evidence: [{...a.evidence[0], sha256: 'zz'}]})), 'ACTIVITY_INVALID:EVIDENCE_ITEM');
  assert.equal(code(() => quantify(registry, RICE1, {...a, evidence: [a.evidence[0], a.evidence[0]]})), 'ACTIVITY_INVALID:EVIDENCE_ITEM');
});

test('quantification: the engineered version 2 adds an input and a rule; the diff lists every changed category', () => {
  const d = registry.diff('NFTM-RES-RICE-WM', '1', '2');
  assert.deepEqual(d.changed_categories.sort(), ['applicable_conditions', 'inputs', 'metadata', 'parameters']);
  assert.deepEqual(d.applicable_conditions.added, ['drainage_minimum']);
  assert.deepEqual(d.parameters, {added: ['min_drainage_days'], removed: [], changed: ['sf_project']});
  assert.deepEqual(d.metadata.sort(), ['supersedes', 'version_note']);
  const a1 = act('ACT-RICE-A1'), a2 = act('ACT-RICE-A2');
  assert.equal(quantify(registry, RICE2, a1).status, 'MISSING_INPUT', 'the added rule needs an input absent from the old record');
  assert.equal(quantify(registry, RICE2, {...a1, inputs: {...a1.inputs, drainage_days: '12'}}).quantity.value, '2.052');
  assert.deepEqual(quantify(registry, RICE2, {...a2, inputs: {...a2.inputs, drainage_days: '5'}}).reasons, ['CONDITION_FAILED:drainage_minimum']);
  assert.equal(quantify(registry, RICE1, a1).quantity.value, '2.565', 'the old version is kept and still gives its result');
});

test('registry: inconsistent packs are refused, never repaired', () => {
  const rice = readPacks().find(p => p.methodology_id === 'NFTM-RES-RICE-WM' && p.methodology_version === '1');
  const ag = readPacks().find(p => p.methodology_id === 'JCR-AG-005');
  const refuse = (pack, expect) => { const c = code(() => createMethodologyRegistry([pack])); assert.ok(c && c.includes(expect), expect + ' got ' + c); };
  refuse({...ag, status: 'EXECUTABLE'}, 'FORMULA_REQUIRED');
  const cfg = structuredClone(rice); cfg.parameters.ef_baseline = {...cfg.parameters.ef_baseline, value: null, status: 'CONFIG_REQUIRED'};
  refuse(cfg, 'EXECUTABLE_WITH_CONFIG_REQUIRED:ef_baseline');
  assert.equal(createMethodologyRegistry([{...cfg, status: 'CONFIG_REQUIRED', status_reason: 'Emission factor not verified.'}]).list()[0].config_required[0], 'ef_baseline');
  const pub = structuredClone(rice); pub.provenance = 'PUBLIC_METHODOLOGY'; pub.source_reference = {...ag.source_reference};
  refuse(pub, 'PARAMETER_PROVENANCE_MIXED');
  const pinned = structuredClone(pub); for (const d of Object.values(pinned.parameters)) d.status = 'SOURCE_VERIFIED';
  refuse(pinned, 'PUBLIC_SOURCE_NOT_PINNED');
  const cyc = structuredClone(rice); cyc.formulas.baseline_emissions = {op: 'mul', args: [{ref: 'project_emissions'}, {const: '1'}]};
  refuse(cyc, 'FORMULA_CYCLE');
  const unk = structuredClone(rice); unk.formulas.leakage = {op: 'pow', args: [{const: '2'}, {const: '3'}]};
  refuse(unk, 'FORMULA_OPERATOR_UNSUPPORTED');
  const code1 = structuredClone(rice); code1.formulas.leakage = {const: 'process.exit(1)'};
  refuse(code1, 'FORMULA_CONST_INVALID');
  const undeclared = structuredClone(rice); undeclared.formulas.leakage = {input: 'secret_input'};
  refuse(undeclared, 'FORMULA_INPUT_UNDECLARED');
  const floaty = structuredClone(rice); floaty.parameters.ef_baseline.value = 1.3;
  assert.ok(code(() => createMethodologyRegistry([floaty])));
  const noReason = structuredClone(ag); delete noReason.status_reason;
  refuse(noReason, 'STATUS_REASON_REQUIRED');
  const changed = structuredClone(rice); changed.parameters.sf_project.value = '0.4';
  assert.equal(code(() => createMethodologyRegistry([rice, changed])), 'PACK_VERSION_CONFLICT:NFTM-RES-RICE-WM@1');
  const orphan = readPacks().find(p => p.methodology_version === '2');
  assert.equal(code(() => createMethodologyRegistry([orphan])), 'PACK_SUPERSEDES_UNKNOWN:NFTM-RES-RICE-WM@2');
  assert.equal(createMethodologyRegistry([rice, structuredClone(rice)]).size, 1, 'an identical pack is the same version');
});

test('rational arithmetic and rounding are exact; malformed numbers are refused', () => {
  const r = parseRational('-2.5');
  assert.deepEqual([toDecimal(r, 0, 'FLOOR'), toDecimal(r, 0, 'CEIL'), toDecimal(r, 0, 'DOWN'), toDecimal(r, 0, 'HALF_EVEN')], ['-3', '-2', '-2', '-2']);
  assert.equal(toDecimal(parseRational('3.5'), 0, 'HALF_EVEN'), '4');
  assert.equal(toDecimal(parseRational('44/12'), 6, 'FLOOR'), '3.666666');
  assert.equal(toDecimal(mul(parseRational('1/3'), rat(3n)), 2, 'FLOOR'), '1.00');
  for (const bad of ['1e3', '.5', 'NaN', 'Infinity', '01', '1/0', ' 1', '0x10', '']) assert.ok(code(() => parseRational(bad)), bad);
  assert.equal(code(() => parseRational('1/0')), 'INVALID_NUMBER');
  let big = parseRational('9'.repeat(40));
  assert.equal(code(() => { for (let i = 0; i < 40; i++) big = mul(big, big); }), 'RATIONAL_OUT_OF_RANGE');
});

test('Merkle tree (RFC 6962 shape): every audit path verifies for sizes 1–17; a changed leaf or path does not', () => {
  assert.equal(merkleRoot([]), EMPTY_ROOT);
  for (let n = 1; n <= 17; n++) {
    const leaves = Array.from({length: n}, (_, i) => sha('leaf' + i)), root = merkleRoot(leaves);
    for (let i = 0; i < n; i++) {
      const path = merkleProof(leaves, i);
      assert.ok(verifyMerkleProof(leaves[i], i, n, path, root), n + ':' + i);
      assert.equal(verifyMerkleProof(sha('other'), i, n, path, root), false);
      if (path.length) assert.equal(verifyMerkleProof(leaves[i], i, n, path.slice(0, -1), root), false);
      if (n > 1) assert.equal(verifyMerkleProof(leaves[i], (i + 1) % n, n, path, root), false);
    }
    if (n > 1) assert.notEqual(merkleRoot(leaves.slice().reverse()), root, 'order matters');
  }
  assert.equal(code(() => merkleRoot(['nothex'])), 'MERKLE_LEAF_NOT_SHA256');
});

test('oracle: an independent Python implementation (fractions.Fraction) gives the same status, components and quantity', t => {
  if (spawnSync('python3', ['--version']).status !== 0) { if (process.env.NFTM_REQUIRE_ORACLE === '1') assert.fail('python3 is required'); t.skip('python3 not available'); return; }
  const cases = fixtures.map(a => ({ref: a.methodology, activity: a}));
  const a1 = act('ACT-RICE-A1'), a2 = act('ACT-RICE-A2');
  cases.push({ref: RICE2, activity: {...a1, inputs: {...a1.inputs, drainage_days: '12'}}}, {ref: RICE2, activity: {...a2, inputs: {...a2.inputs, drainage_days: '5'}}}, {ref: RICE2, activity: a1});
  // Seeded variations of every executable fixture (deterministic linear congruential generator).
  let s = 12345; const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 60; i++) {
    const base = structuredClone(fixtures[i % fixtures.length]);
    for (const k of Object.keys(base.inputs)) if (/^[0-9]/.test(base.inputs[k])) base.inputs[k] = (Math.floor(rnd() * 500000) / 1000).toFixed(3);
    cases.push({ref: base.methodology, activity: base});
  }
  const out = spawnSync('python3', ['-I', '-B', fileURLToPath(new URL('../oracle/quantification_oracle.py', import.meta.url))], {input: JSON.stringify({packs: readPacks(), cases})});
  assert.equal(out.status, 0, String(out.stderr));
  const oracle = JSON.parse(String(out.stdout));
  let computed = 0;
  cases.forEach((c, i) => {
    const r = quantify(registry, c.ref, c.activity), o = oracle[i];
    assert.equal(r.status, o.status, 'case ' + i + ' ' + c.activity.activity_id);
    if (r.status === 'COMPUTED') {
      computed++;
      assert.equal(r.quantity.value, o.quantity); assert.equal(r.quantity.exact, o.quantity_exact); assert.equal(r.monitoring.days, o.days);
      for (const k of Object.keys(o.components)) assert.equal(r.components[k].exact, o.components[k], k);
    }
  });
  assert.ok(computed >= 40, 'most cases are computed: ' + computed);
});
