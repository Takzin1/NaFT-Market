#!/usr/bin/env node
/**
 * Writes the synthetic activity and evidence fixtures in fixtures/carbon/. Deterministic: the same code
 * gives the same bytes. Every record is synthetic: no real farmer, field, coordinate or measurement.
 *   node scripts/carbon/generate-fixtures.mjs [--check]
 */
import {writeFileSync, readFileSync} from 'node:fs';
import {hashObject} from '../../packages/shared/canonical.mjs';

const OUT = new URL('../../fixtures/carbon/', import.meta.url);
const NOTE = 'Synthetic engineering record. Not a real farm, field, plant, stand or measurement.';
const evidence = [], activities = [];
function activity(id, methodology, inputs, monitoring, docs) {
  const items = docs.map(([suffix, type, content]) => {
    const doc = {schema: 'nftm-synthetic-evidence/1', evidence_id: 'EVD-' + id.slice(4) + '-' + suffix, type, activity_id: id, synthetic: true, note: NOTE, content};
    evidence.push(doc);
    return {evidence_id: doc.evidence_id, type, sha256: hashObject(doc)};
  });
  activities.push({activity_id: id, synthetic: true, note: NOTE, methodology, inputs, monitoring, evidence: items});
}
const riceDocs = (area, wm, base, drain) => [['F', 'field_record', {area_ha: area}], ['W', 'water_log', {practice: wm, drainage_days: drain, entries: 12}], ['B', 'baseline_record', {regime: base, years: 2}]];
activity('ACT-RICE-A1', {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, {area_ha: '2.5', water_management: 'AWD', baseline_regime: 'CONTINUOUS_FLOODING'}, {start: '2026-06-01', end: '2026-08-29'}, riceDocs('2.5', 'AWD', 'CONTINUOUS_FLOODING', 12));
activity('ACT-RICE-A2', {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, {area_ha: '1.2', water_management: 'MIDSEASON_EXTENSION', baseline_regime: 'CONTINUOUS_FLOODING'}, {start: '2026-05-20', end: '2026-08-27'}, riceDocs('1.2', 'MIDSEASON_EXTENSION', 'CONTINUOUS_FLOODING', 5));
activity('ACT-RICE-A3', {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, {area_ha: '3.0', water_management: 'AWD', baseline_regime: 'INTERMITTENT'}, {start: '2026-06-01', end: '2026-08-29'}, riceDocs('3.0', 'AWD', 'INTERMITTENT', 10));
activity('ACT-BIOCHAR-B1', {methodology_id: 'NFTM-RES-BIOCHAR', methodology_version: '1'}, {biochar_dry_t: '12.0', carbon_fraction: '0.7', feedstock_type: 'CROP_RESIDUE', production_energy_mwh: '3.2'}, {start: '2026-01-01', end: '2026-06-30'},
  [['P', 'production_log', {dry_t: '12.0', feedstock: 'CROP_RESIDUE'}], ['L', 'lab_report', {carbon_fraction: '0.7', samples: 3}], ['E', 'energy_meter', {mwh: '3.2'}]]);
activity('ACT-SOIL-S1', {methodology_id: 'NFTM-RES-SOIL-C', methodology_version: '1'}, {area_ha: '8.0', soc_change_tc_per_ha: '0.6', practice: 'COVER_CROP'}, {start: '2024-04-01', end: '2026-03-31'},
  [['F', 'field_record', {area_ha: '8.0'}], ['S', 'soil_sample', {soc_change_tc_per_ha: '0.6', pairs: 8}], ['P', 'practice_log', {practice: 'COVER_CROP', seasons: 2}]]);
activity('ACT-FOREST-F1', {methodology_id: 'NFTM-RES-FOREST', methodology_version: '1'}, {area_ha: '20', increment_tdm_per_ha: '4.0', harvest_tdm: '6'}, {start: '2021-04-01', end: '2026-03-31'},
  [['S', 'stand_record', {area_ha: '20'}], ['I', 'inventory_plot', {increment_tdm_per_ha: '4.0', plots: 6}], ['H', 'harvest_record', {harvest_tdm: '6'}]]);
activity('ACT-RENEW-R1', {methodology_id: 'NFTM-RES-RENEWABLE', methodology_version: '1'}, {net_generation_mwh: '410.5', auxiliary_mwh: '6.5', grid_region: 'SYNTHETIC_GRID_A'}, {start: '2026-07-01', end: '2026-09-30'},
  [['M', 'meter_reading', {net_mwh: '410.5', auxiliary_mwh: '6.5'}], ['G', 'grid_contract', {grid: 'SYNTHETIC_GRID_A'}]]);
activity('ACT-AG005-X1', {methodology_id: 'JCR-AG-005', methodology_version: '3.1-reference'}, {extension_days: '10'}, {start: '2026-06-01', end: '2026-08-29'},
  [['P', 'production_record', {crop: 'rice'}], ['O', 'objective_start_end', {start: '2026-07-01', end: '2026-07-21'}]]);

const files = {'activities.synthetic.json': {schema: 'nftm-synthetic-activities/1', note: NOTE, activities}, 'evidence.synthetic.json': {schema: 'nftm-synthetic-evidence-set/1', note: NOTE, evidence}};
const check = process.argv.includes('--check');
let stale = 0;
for (const [name, body] of Object.entries(files)) {
  const text = JSON.stringify(body, null, 2) + '\n', url = new URL(name, OUT);
  if (check) { let cur = ''; try { cur = readFileSync(url, 'utf8'); } catch {} if (cur !== text) { stale++; console.error('stale: fixtures/carbon/' + name); } }
  else writeFileSync(url, text);
}
if (check && stale) process.exit(1);
console.log((check ? 'checked ' : 'wrote ') + Object.keys(files).length + ' fixture files: ' + activities.length + ' activities, ' + evidence.length + ' evidence records');
