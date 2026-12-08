#!/usr/bin/env node
'use strict';
/**
 * NaFT-side timing for Benchmark B, executed against a local NaFT checkout (not vendored):
 *   node scripts/bench/naft-side-timing.cjs <naft-path> <claims>
 * FULL: recompile every Claim under the new Pack (what a full re-verification needs).
 * SELECTIVE: NaFT analyzeImpact (selective analysis with successors for affected Claims).
 */
const path = require('node:path');
const [naft, nText] = process.argv.slice(2), n = Number(nText);
require(path.join(path.resolve(naft), 'scripts/lib/evidence-intel-load.cjs')).loadEvidenceIntel();
const G = globalThis, variants = ['standard', 'standard', 'intensive', 'intensive_complete'];
const claims = Array.from({length: n}, (_, i) => G.syntheticClaim('NFTM-CLM-' + String(i + 1).padStart(4, '0'), variants[i % 4]));
const v1 = G.COMPILER_REGISTRY['NAFT-SYNTHETIC@1'], v2 = G.COMPILER_REGISTRY['NAFT-SYNTHETIC@2'];
const msSince = t => Number(process.hrtime.bigint() - t) / 1e6;
function median(fn, runs) { const xs = []; for (let i = 0; i < runs; i++) { const t = process.hrtime.bigint(); fn(); xs.push(msSince(t)); } xs.sort((a, b) => a - b); return +xs[Math.floor(xs.length / 2)].toFixed(2); }
const runs = n >= 1000 ? 3 : 5;
const full = median(() => claims.forEach(c => { const x = structuredClone(c); x.activity.methodology_version = '2'; x.evidence.forEach(e => { e.methodology_version = '2'; }); G.compileEvidence(x, v2); G.compileEvidence(c, v1); }), runs);
const selective = median(() => G.analyzeImpact(claims, {type: 'methodology', old_key: 'NAFT-SYNTHETIC@1', new_key: 'NAFT-SYNTHETIC@2'}), runs);
const impact = G.analyzeImpact(claims, {type: 'methodology', old_key: 'NAFT-SYNTHETIC@1', new_key: 'NAFT-SYNTHETIC@2'});
process.stdout.write(JSON.stringify({claims: n, runs, statistic: 'median', full_recompile_old_and_new_ms: full, analyze_impact_ms: selective,
  requires_reverification: impact.claims.filter(r => r.requires_reverification).length, previous_package_stale: impact.claims.filter(r => r.previous_package_stale).length,
  note: 'NaFT legacy analyzeImpact also recompiles every baseline; see NaFT docs/evidence-intelligence-measurements-ja.md for the node-level engine.'}));
