#!/usr/bin/env node
/**
 * P84 stablecoin settlement research: score finality policies on simulated asynchronous external
 * settlement notices (late, repeated, reordered, reorganised, reverted, contradicted).
 *
 *   node scripts/research/external-settlement-experiment.mjs [--count 1000] [--seeds 10] [--out reports/continuum/external-settlement.json]
 *
 * Everything is synthetic: block ids, depths and fault rates are parameters of the simulator in
 * adapters/stablecoin/external-settlement-sim.mjs, not measurements of a chain, a token or an issuer.
 * Nothing is sent. "Notices to posting" counts notices delivered between the first notice of an
 * instruction and its posting; it is not a time.
 */
import {writeFileSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runExternalScenario, PROFILES, EXTERNAL_BOUNDARY} from '../../adapters/stablecoin/external-settlement-sim.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const count = Number(opt('--count', '1000')), seeds = Number(opt('--seeds', '10')), suspendedEvery = 10;
const out = resolve(ROOT, opt('--out', 'reports/continuum/external-settlement.json'));
const POLICIES = [{kind: 'EXPLICIT'}, {kind: 'DEPTH', depth: 3}, {kind: 'DEPTH', depth: 6}];

const rows = [];
for (const [profileName, profile] of Object.entries(PROFILES)) {
  for (const finality of POLICIES) {
    const runs = [];
    for (let seed = 1; seed <= seeds; seed++) runs.push(runExternalScenario({seed, count, profile, finality, suspendedEvery}));
    const sum = key => runs.reduce((a, r) => a + r[key], 0);
    const reasons = {};
    for (const r of runs) for (const [k, v] of Object.entries(r.reviews_by_reason)) reasons[k] = (reasons[k] || 0) + v;
    const p50s = runs.map(r => r.notices_to_posting ? r.notices_to_posting.p50 : null).filter(x => x !== null).sort((a, b) => a - b);
    const row = {profile: profileName, finality, seeds, instructions_per_seed: count, instructions: count * seeds, notices: sum('notices'),
      outcome_matches_truth: sum('outcome_matches_truth'), posted_on_reorganised_block: sum('posted_on_reorganised_block'),
      posted_outcome_differs_from_truth: sum('posted_outcome_differs_from_truth'), still_held_in_clearing: sum('still_held_in_clearing'),
      reviews_by_reason: reasons, invariant_problems: runs.reduce((a, r) => a + r.invariant_problems.length, 0),
      duplicate_notices_ignored: runs.reduce((a, r) => a + r.counts.DUPLICATE_IGNORED, 0), stale_notices_ignored: runs.reduce((a, r) => a + r.counts.STALE_IGNORED, 0),
      notices_to_posting_p50_median_over_seeds: p50s.length ? p50s[Math.floor(p50s.length / 2)] : null,
      notices_to_posting_max: Math.max(...runs.map(r => r.notices_to_posting ? r.notices_to_posting.max : 0)),
      digests: runs.map(r => r.digest)};
    rows.push(row);
    console.log(profileName.padEnd(12) + (finality.kind + (finality.depth ? '(' + finality.depth + ')' : '')).padEnd(10) +
      ' matches ' + String(row.outcome_matches_truth).padStart(5) + '  wrong outcome ' + String(row.posted_outcome_differs_from_truth).padStart(4) +
      '  reorganised block ' + String(row.posted_on_reorganised_block).padStart(4) + '  held ' + row.still_held_in_clearing +
      '  reviews ' + JSON.stringify(reasons) + '  notices-to-posting p50 ' + row.notices_to_posting_p50_median_over_seeds);
  }
}
mkdirSync(dirname(out), {recursive: true});
writeFileSync(out, JSON.stringify({schema: 'nftm-external-settlement-experiment/1', boundary: EXTERNAL_BOUNDARY,
  synthetic: true, note: 'Synthetic notices from a seeded simulator. Fault rates, depths and block ids are research parameters, not measurements of any chain, token or issuer.',
  parameters: {count, seeds, suspended_every: suspendedEvery, profiles: PROFILES, policies: POLICIES}, rows}, null, 2) + '\n');
console.log('wrote ' + out);
