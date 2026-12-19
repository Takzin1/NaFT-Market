// Phase IV environmental value: evidence dependency graph and differential re-verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {loadMethodologyRegistry} from '../../packages/quantification-engine/packs.mjs';
import {quantify} from '../../packages/quantification-engine/quantify.mjs';
import {deepFreeze} from '../../packages/shared/canonical.mjs';
import {buildCarbonDag, NODE_TYPES, EDGE_TYPES} from '../../packages/evidence-graph/carbon-dag.mjs';
import {syntheticProgram, prng} from '../../packages/evidence-graph/synthetic-program.mjs';

const code = fn => { try { fn(); return null; } catch (e) { return e.code; } };
const registry = loadMethodologyRegistry();
const read = name => JSON.parse(readFileSync(new URL('../../fixtures/carbon/' + name, import.meta.url), 'utf8'));
const RICE1 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, RICE2 = {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '2'};

function fixtureProgram() {
  const activities = read('activities.synthetic.json').activities, evidence = read('evidence.synthetic.json').evidence;
  const verifications = [], credits = [], trades = [];
  for (const a of activities) {
    const q = quantify(registry, a.methodology, a);
    if (q.status !== 'COMPUTED') continue;
    const n = a.activity_id.slice(4);
    verifications.push({verification_id: 'VER-' + n, activity_id: a.activity_id, verifier: 'SYNTHETIC-VERIFIER-ROLE', attested_result_hash: q.result_hash, attested_on: '2026-10-01'});
    credits.push({credit_id: 'CRD-' + n, activity_id: a.activity_id, verification_id: 'VER-' + n, declared_quantity: '1', unit: 'tCO2e', issued_against_result_hash: q.result_hash});
    trades.push({trade_id: 'TRD-' + n, credit_id: 'CRD-' + n, quantity: '1'});
  }
  return {registry, activities, evidence, verifications, credits, trades};
}
/** The DAG state must equal a full rebuild of the same program, and every result must equal quantify(). */
function assertConsistent(dag, label) {
  const full = buildCarbonDag(dag.program());
  assert.equal(dag.digest(), full.digest(), label + ': differential state equals a full rebuild');
  for (const a of dag.program().activities) {
    const q = quantify(registry, a.methodology, dag.effectiveActivity(a.activity_id));
    assert.deepEqual(dag.result(a.activity_id), q, label + ': result equals quantify() for ' + a.activity_id);
  }
}
const evidenceDoc = (program, id) => structuredClone(program.evidence.find(d => d.evidence_id === id));

test('carbon DAG: every result node equals quantify(), and a credit traces back to evidence, methodology and parameters', () => {
  const program = fixtureProgram();
  deepFreeze(program.activities); deepFreeze(program.evidence);
  const dag = buildCarbonDag(program);
  for (const a of program.activities) assert.deepEqual(dag.result(a.activity_id), quantify(registry, a.methodology, a), a.activity_id);
  assert.equal(dag.result('ACT-AG005-X1').status, 'CONFIG_REQUIRED');
  const types = new Set(Object.keys(dag.counts().by_type));
  for (const t of types) assert.ok(NODE_TYPES.includes(t), t);
  for (const t of ['RAW_EVIDENCE', 'ACTIVITY_RECORD', 'EMISSION_FACTOR', 'METHODOLOGY', 'CALCULATION_RESULT', 'VERIFICATION_RESULT', 'CREDIT', 'TRADE_RECORD']) assert.ok(types.has(t), t);
  const lin = dag.lineage('trd:TRD-RICE-A1');
  const ids = new Set(lin.nodes.map(n => n.id));
  for (const id of ['crd:CRD-RICE-A1', 'ver:VER-RICE-A1', 'res:ACT-RICE-A1', 'calc:ACT-RICE-A1:gross_reductions', 'act:ACT-RICE-A1', 'ev:EVD-RICE-A1-W', 'mth:NFTM-RES-RICE-WM@1', 'par:NFTM-RES-RICE-WM@1:ef_baseline']) assert.ok(ids.has(id), id);
  assert.ok(lin.edges.every(e => EDGE_TYPES.includes(e.type)));
  assert.ok(lin.edges.some(e => e.type === 'verified_by' && e.from === 'res:ACT-RICE-A1' && e.to === 'ver:VER-RICE-A1'));
  assert.equal(dag.value('par:NFTM-RES-RICE-WM@1:ef_baseline') !== undefined, true);
  assert.equal(dag.nodes.get('par:NFTM-RES-RICE-WM@1:ef_baseline').type, 'EMISSION_FACTOR');
  // A new methodology version supersedes the old one but does not re-verify results that still use it.
  assert.equal(dag.nodes.get('mth:NFTM-RES-RICE-WM@2').supersedes, 'mth:NFTM-RES-RICE-WM@1');
  assert.ok(!dag.impact(['mth:NFTM-RES-RICE-WM@2']).includes('res:ACT-RICE-A1'));
  assert.ok(dag.impact(['par:NFTM-RES-RICE-WM@1:sf_project']).includes('res:ACT-RICE-A1'));
  assert.ok(!dag.impact(['par:NFTM-RES-RICE-WM@1:sf_project']).includes('res:ACT-BIOCHAR-B1'));
  for (const v of program.verifications) assert.equal(dag.value('ver:' + v.verification_id).status, 'CURRENT');
});

test('carbon DAG: an evidence change re-verifies one activity; quantity unchanged, verification STALE, credit and trade flagged, never edited', () => {
  const program = fixtureProgram(), dag = buildCarbonDag(program);
  const other = dag.nodes.get('res:ACT-BIOCHAR-B1'), otherValue = other.value;
  const doc = evidenceDoc(program, 'EVD-RICE-A1-W');
  doc.content.entries = 13;
  const rep = dag.apply([{kind: 'EVIDENCE_UPDATE', evidence_id: 'EVD-RICE-A1-W', document: doc}], {trace: true});
  assert.equal(rep.activities, 1);
  assert.deepEqual(rep.result_changes, {UNCHANGED: 0, PROVENANCE: 1, SEMANTIC: 0});
  assert.equal(rep.results[0].before.quantity, rep.results[0].after.quantity);
  assert.notEqual(rep.results[0].before.result_hash, rep.results[0].after.result_hash, 'the evidence root is part of the result');
  assert.deepEqual(rep.verifications, [{verification_id: 'VER-RICE-A1', activity_id: 'ACT-RICE-A1', status: 'STALE'}]);
  assert.deepEqual(rep.credits[0].flags, ['VERIFICATION_STALE', 'RESULT_CHANGED_SINCE_ISSUANCE']);
  assert.equal(rep.credits[0].declared_quantity, '1');
  assert.equal(program.credits.find(c => c.credit_id === 'CRD-RICE-A1').declared_quantity, '1');
  assert.equal(rep.trades[0].status, 'FLAGGED');
  assert.equal(rep.integrity[0].after, 'MISMATCH');
  assert.deepEqual(rep.integrity[0].detail.hash_mismatch, ['EVD-RICE-A1-W'], 'the stored evidence no longer matches the hash declared in the record');
  // Scope and cutoff: the inputs bound to the water log were checked again and their values did not change.
  assert.ok(rep.recomputed_ids.includes('in:ACT-RICE-A1:water_management'));
  assert.ok(!rep.recomputed_ids.some(id => id.startsWith('calc:')), 'no formula was evaluated again');
  assert.ok(rep.recomputed < 15 && rep.nodes_total > 150, JSON.stringify([rep.recomputed, rep.nodes_total]));
  assert.ok(rep.recomputed_ids.every(id => id.includes('RICE-A1')));
  assert.equal(dag.nodes.get('res:ACT-BIOCHAR-B1'), other); assert.equal(other.value, otherValue);
  assertConsistent(dag, 'evidence update');
  // The same bytes again change nothing.
  const again = dag.apply([{kind: 'EVIDENCE_UPDATE', evidence_id: 'EVD-RICE-A1-W', document: structuredClone(doc)}]);
  assert.deepEqual([again.recomputed, again.result_changes.UNCHANGED], [0, 1]);
  assert.equal(dag.history.length, 2, 'every applied change is kept in the history');
});

test('carbon DAG: revoking evidence and correcting a record are semantic changes; the state still equals a full rebuild', () => {
  const program = fixtureProgram(), dag = buildCarbonDag(program);
  const rv = dag.apply([{kind: 'EVIDENCE_REVOKE', evidence_id: 'EVD-BIOCHAR-B1-L', reason: 'synthetic test'}]);
  assert.equal(rv.results[0].after.status, 'MISSING_EVIDENCE');
  assert.equal(rv.results[0].change, 'SEMANTIC');
  assert.deepEqual(rv.credits[0].flags, ['VERIFICATION_STALE', 'RESULT_CHANGED_SINCE_ISSUANCE', 'RESULT_NOT_COMPUTED']);
  assert.deepEqual(rv.integrity[0].detail.revoked, ['EVD-BIOCHAR-B1-L']);
  assertConsistent(dag, 'revoke');
  assert.equal(code(() => dag.apply([{kind: 'EVIDENCE_REVOKE', evidence_id: 'EVD-BIOCHAR-B1-L'}])), 'DAG_EVIDENCE_REVOKE_INVALID:EVD-BIOCHAR-B1-L');

  const rec = structuredClone(program.activities.find(a => a.activity_id === 'ACT-SOIL-S1'));
  rec.inputs.soc_change_tc_per_ha = '0.05';
  const up = dag.apply([{kind: 'ACTIVITY_UPDATE', activity: rec}]);
  assert.equal(up.results[0].change, 'SEMANTIC');
  assert.ok(up.credits[0].flags.includes('ESTIMATE_BELOW_DECLARED'), JSON.stringify(up.credits[0]));
  assertConsistent(dag, 'activity update');
  // Dropping a piece of evidence from a record removes its node when nothing else declares it.
  const rec2 = structuredClone(program.activities.find(a => a.activity_id === 'ACT-RENEW-R1'));
  rec2.evidence = rec2.evidence.concat([{evidence_id: 'EVD-NOT-STORED', type: 'meter_reading', sha256: 'a'.repeat(64)}]);
  dag.apply([{kind: 'ACTIVITY_UPDATE', activity: rec2}]);
  assert.equal(dag.value('ev:EVD-NOT-STORED').state, 'ABSENT');
  assert.equal(dag.value('int:ACT-RENEW-R1').status, 'MISMATCH');
  assertConsistent(dag, 'absent evidence');
  rec2.evidence.pop();
  dag.apply([{kind: 'ACTIVITY_UPDATE', activity: rec2}]);
  assert.equal(dag.nodes.has('ev:EVD-NOT-STORED'), false);
  assertConsistent(dag, 'evidence dropped');
});

test('carbon DAG: a methodology version migration re-verifies only that methodology, with node-level reuse', () => {
  const program = fixtureProgram(), dag = buildCarbonDag(program);
  const rep = dag.apply([{kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: RICE2, supplements: {'ACT-RICE-A1': {drainage_days: '12'}, 'ACT-RICE-A2': {drainage_days: '5'}}}], {trace: true});
  assert.deepEqual(rep.results.map(r => r.activity_id), ['ACT-RICE-A1', 'ACT-RICE-A2', 'ACT-RICE-A3']);
  const by = Object.fromEntries(rep.results.map(r => [r.activity_id, r]));
  assert.equal(dag.result('ACT-RICE-A1').quantity.value, '2.052', 'the v2 hand calculation of the quantification tests');
  assert.equal(by['ACT-RICE-A2'].after.status, 'NOT_APPLICABLE', 'drainage below the v2 minimum');
  assert.equal(by['ACT-RICE-A3'].after.status, 'MISSING_INPUT', 'no drainage_days supplied');
  assert.ok(rep.results.every(r => r.change === 'SEMANTIC'));
  // The baseline formula, its inputs and parameters are the same in v2, so its node keeps its key.
  assert.ok(!rep.recomputed_ids.includes('calc:ACT-RICE-A1:baseline_emissions'));
  assert.ok(rep.recomputed_ids.includes('calc:ACT-RICE-A1:project_emissions'));
  assert.ok(rep.recomputed_ids.includes('cond:ACT-RICE-A1:drainage_minimum'), 'a rule added by the new version is evaluated');
  assert.ok(rep.reused > 0 && rep.recomputed < rep.affected_nodes);
  assert.ok(!rep.recomputed_ids.some(id => /BIOCHAR|SOIL|FOREST|RENEW|AG005/.test(id)));
  assert.equal(dag.history.filter(h => h.kind === 'METHODOLOGY_MIGRATION').length, 3);
  assertConsistent(dag, 'migration');
  assert.equal(code(() => dag.apply([{kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '9'}}])), 'DAG_MIGRATION_INVALID');
  assert.equal(code(() => dag.apply([{kind: 'METHODOLOGY_MIGRATION', from: RICE2, to: RICE1, supplements: {'ACT-SOIL-S1': {}}}])), 'DAG_MIGRATION_SUPPLEMENT_UNKNOWN:ACT-SOIL-S1');
});

test('carbon DAG: refusals for malformed programs and changes', () => {
  const p = fixtureProgram();
  assert.equal(code(() => buildCarbonDag({...p, activities: p.activities.concat(p.activities[0])})), 'DAG_DUPLICATE_ACTIVITY:ACT-RICE-A1');
  assert.equal(code(() => buildCarbonDag({...p, credits: [{...p.credits[0], verification_id: p.verifications[1].verification_id}]})), 'DAG_CREDIT_INVALID');
  assert.equal(code(() => buildCarbonDag({...p, verifications: [{...p.verifications[0], activity_id: 'ACT-NOPE'}]})), 'DAG_VERIFICATION_INVALID');
  assert.equal(code(() => buildCarbonDag({...p, trades: [{trade_id: 'TRD-X', credit_id: 'CRD-NOPE', quantity: '1'}]})), 'DAG_TRADE_INVALID');
  const dag = buildCarbonDag(p);
  assert.equal(code(() => dag.apply([])), 'DAG_CHANGES_INVALID');
  assert.equal(code(() => dag.apply([{kind: 'DELETE_TRADE'}])), 'DAG_CHANGE_KIND_UNKNOWN');
  assert.equal(code(() => dag.apply([{kind: 'EVIDENCE_UPDATE', evidence_id: 'EVD-RICE-A1-W', document: {evidence_id: 'EVD-OTHER', type: 'water_log'}}])), 'DAG_EVIDENCE_UPDATE_INVALID');
});

test('carbon DAG: property: random change sequences keep the differential state equal to a full rebuild', () => {
  for (const seed of [11, 12, 13]) {
    const program = syntheticProgram({registry, activities: 40, seed}), dag = buildCarbonDag(program), r = prng(seed * 7);
    const pick = xs => xs[Math.floor(r() * xs.length)];
    let migrated = false;
    for (let step = 0; step < 12; step++) {
      const x = r(), cur = dag.program();
      const changes = [];
      if (x < 0.4) {
        for (let k = 0; k < 1 + Math.floor(r() * 3); k++) {
          const d = structuredClone(pick(cur.evidence));
          if (cur.revoked.includes(d.evidence_id)) continue;
          d.content.revision = step * 10 + k;
          changes.push({kind: 'EVIDENCE_UPDATE', evidence_id: d.evidence_id, document: d});
        }
      } else if (x < 0.55) {
        const live = cur.evidence.filter(d => !cur.revoked.includes(d.evidence_id));
        changes.push({kind: 'EVIDENCE_REVOKE', evidence_id: pick(live).evidence_id});
      } else if (x < 0.85) {
        const a = structuredClone(pick(cur.activities));
        const name = pick(Object.keys(a.inputs));
        a.inputs[name] = /^[0-9.]+$/.test(a.inputs[name]) ? String((Number(a.inputs[name]) * (0.5 + r())).toFixed(2)) : a.inputs[name];
        if (r() < 0.2) a.monitoring.end = '2026-05-05';
        changes.push({kind: 'ACTIVITY_UPDATE', activity: a});
      } else if (!migrated) {
        changes.push({kind: 'METHODOLOGY_MIGRATION', from: RICE1, to: RICE2, supplements: program.drainage});
        migrated = true;
      }
      if (!changes.length) continue;
      const rep = dag.apply(changes);
      assert.ok(rep.recomputed <= rep.affected_nodes, 'recomputed nodes stay inside the affected set');
      assertConsistent(dag, 'seed ' + seed + ' step ' + step);
    }
  }
});
