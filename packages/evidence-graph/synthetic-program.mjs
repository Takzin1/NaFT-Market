/**
 * Deterministic synthetic dMRV programs for the evidence DAG tests and benchmarks.
 *
 * Every record is synthetic: no real farmer, field, coordinate, plant or measurement. The same options
 * give the same program. Verifications attest the result hash that quantify() gives at generation time
 * (a synthetic verifier role, not a verification body). Credit records carry a quantity declared by a
 * synthetic registrant, drawn independently of the estimate, so the estimate never becomes the quantity.
 */
import {hashObject} from '../shared/canonical.mjs';
import {quantify} from '../quantification-engine/quantify.mjs';

export const SYNTHETIC_NOTE = 'Synthetic engineering record. Not a real farm, field, plant, stand or measurement.';
export const SYNTHETIC_VERIFIER = 'SYNTHETIC-VERIFIER-ROLE';

/** mulberry32: a small deterministic PRNG (not for security). */
export function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pad = (i, w = 6) => String(i).padStart(w, '0');
const dec = (x, d = 1) => x.toFixed(d);
function addDays(start, days) { const t = Date.parse(start + 'T00:00:00Z') + (days - 1) * 86400000; return new Date(t).toISOString().slice(0, 10); }

const KINDS = [
  {share: 0.6, code: 'RICE', methodology: {methodology_id: 'NFTM-RES-RICE-WM', methodology_version: '1'}, make(r) {
    const area = dec(0.5 + r() * 4.5), wm = r() < 0.5 ? 'AWD' : 'MIDSEASON_EXTENSION', base = r() < 0.95 ? 'CONTINUOUS_FLOODING' : 'INTERMITTENT', drain = 3 + Math.floor(r() * 18);
    return {inputs: {area_ha: area, water_management: wm, baseline_regime: base}, days: 60 + Math.floor(r() * 100), start: '2026-05-01',
      docs: [['F', 'field_record', {area_ha: area}], ['W', 'water_log', {practice: wm, drainage_days: drain, entries: 12}], ['B', 'baseline_record', {regime: base, years: 2}]], extra: {drainage_days: String(drain)}};
  }},
  {share: 0.1, code: 'BIOCHAR', methodology: {methodology_id: 'NFTM-RES-BIOCHAR', methodology_version: '1'}, make(r) {
    const t = dec(2 + r() * 20), cf = dec(0.5 + r() * 0.3, 2), fs = r() < 0.5 ? 'CROP_RESIDUE' : 'WOOD_WASTE', mwh = dec(0.5 + r() * 5);
    return {inputs: {biochar_dry_t: t, carbon_fraction: cf, feedstock_type: fs, production_energy_mwh: mwh}, days: 90 + Math.floor(r() * 200), start: '2026-01-01',
      docs: [['P', 'production_log', {dry_t: t, feedstock: fs}], ['L', 'lab_report', {carbon_fraction: cf, samples: 3}], ['E', 'energy_meter', {mwh}]]};
  }},
  {share: 0.1, code: 'SOIL', methodology: {methodology_id: 'NFTM-RES-SOIL-C', methodology_version: '1'}, make(r) {
    const area = dec(1 + r() * 15), soc = dec(0.1 + r() * 0.8, 2), pr = ['COVER_CROP', 'REDUCED_TILLAGE', 'ORGANIC_AMENDMENT'][Math.floor(r() * 3)];
    return {inputs: {area_ha: area, soc_change_tc_per_ha: soc, practice: pr}, days: 400 + Math.floor(r() * 1000), start: '2023-04-01',
      docs: [['F', 'field_record', {area_ha: area}], ['S', 'soil_sample', {soc_change_tc_per_ha: soc, pairs: 8}], ['P', 'practice_log', {practice: pr, seasons: 2}]]};
  }},
  {share: 0.1, code: 'FOREST', methodology: {methodology_id: 'NFTM-RES-FOREST', methodology_version: '1'}, make(r) {
    const area = dec(5 + r() * 40), inc = dec(2 + r() * 4), h = dec(r() * 10);
    return {inputs: {area_ha: area, increment_tdm_per_ha: inc, harvest_tdm: h}, days: 400 + Math.floor(r() * 3000), start: '2018-04-01',
      docs: [['S', 'stand_record', {area_ha: area}], ['I', 'inventory_plot', {increment_tdm_per_ha: inc, plots: 6}], ['H', 'harvest_record', {harvest_tdm: h}]]};
  }},
  {share: 0.1, code: 'RENEW', methodology: {methodology_id: 'NFTM-RES-RENEWABLE', methodology_version: '1'}, make(r) {
    const net = dec(50 + r() * 800), aux = dec(r() * 10), g = r() < 0.5 ? 'SYNTHETIC_GRID_A' : 'SYNTHETIC_GRID_B';
    return {inputs: {net_generation_mwh: net, auxiliary_mwh: aux, grid_region: g}, days: 30 + Math.floor(r() * 300), start: '2026-01-01',
      docs: [['M', 'meter_reading', {net_mwh: net, auxiliary_mwh: aux}], ['G', 'grid_contract', {grid: g}]]};
  }},
];

/**
 * @param {object} o {registry, activities: count, seed, creditShare, tradeShare}
 * @returns the program for buildCarbonDag(), plus `drainage` (activity id -> drainage_days in the water log),
 *          used as the supplements of the rice version 1 -> 2 migration.
 */
export function syntheticProgram({registry, activities: count, seed = 1, creditShare = 0.5, tradeShare = 0.5}) {
  const r = prng(seed), activities = [], evidence = [], verifications = [], credits = [], trades = [], drainage = {};
  for (let i = 0; i < count; i++) {
    const x = r();
    let acc = 0, kind = KINDS[KINDS.length - 1];
    for (const k of KINDS) { acc += k.share; if (x < acc) { kind = k; break; } }
    const made = kind.make(r), aid = 'ACT-SYN-' + kind.code + '-' + pad(i);
    const items = made.docs.map(([suffix, type, content]) => {
      const doc = {schema: 'nftm-synthetic-evidence/1', evidence_id: 'EVD-SYN-' + pad(i) + '-' + suffix, type, activity_id: aid, synthetic: true, note: SYNTHETIC_NOTE, content};
      evidence.push(doc);
      return {evidence_id: doc.evidence_id, type, sha256: hashObject(doc)};
    });
    const a = {activity_id: aid, methodology: kind.methodology, inputs: made.inputs, monitoring: {start: made.start, end: addDays(made.start, made.days)}, evidence: items};
    activities.push(a);
    if (made.extra) drainage[aid] = made.extra;
    const q = quantify(registry, a.methodology, a);
    if (q.status !== 'COMPUTED') continue;
    const vid = 'VER-SYN-' + pad(i);
    verifications.push({verification_id: vid, activity_id: aid, verifier: SYNTHETIC_VERIFIER, attested_result_hash: q.result_hash, attested_on: '2026-10-01'});
    if (r() < creditShare) {
      const cid = 'CRD-SYN-' + pad(i);
      credits.push({credit_id: cid, activity_id: aid, verification_id: vid, declared_quantity: String(1 + Math.floor(r() * 2)), unit: 'tCO2e', issued_against_result_hash: q.result_hash, synthetic: true});
      if (r() < tradeShare) trades.push({trade_id: 'TRD-SYN-' + pad(i), credit_id: cid, quantity: '1', synthetic: true});
    }
  }
  return {registry, activities, evidence, verifications, credits, trades, drainage};
}
