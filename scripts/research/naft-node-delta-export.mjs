#!/usr/bin/env node
/**
 * Export a node-level delta bundle from a pinned NaFT Core checkout (P83-B, offline).
 *
 *   node scripts/research/naft-node-delta-export.mjs --naft ../NaFT \
 *     --out fixtures/naft/node-delta-bundle.synthetic.json --pins fixtures/naft/node-delta-pins.synthetic.json
 *
 * The bundle carries, for the same synthetic Claims as `evidence-bundle.synthetic.json`:
 *   - v1 Compiler Package Envelopes (byte-identical to the existing bundle for the same commit);
 *   - scenarios: one change each, with the node-level event the market consumes
 *     (`naft-node-delta-event/1`, from NaFT `eiApplyChange`), successor envelopes, NaFT's
 *     claim-level analysis (`analyzeImpact`) and an independent ground truth (full recompilation).
 * NaFT Core is read only; nothing is written into the checkout. Synthetic data only.
 */
import {writeFileSync, readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import * as L from './lib/naft-core.mjs';

function arg(name, fallback) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; }
const naftPath = arg('--naft', '../NaFT'), count = Number(arg('--claims', '8'));
if (!Number.isInteger(count) || count < 4 || count > 64) throw new Error('NODE_DELTA_EXPORT_CLAIMS_4_TO_64');
const {G, commit, dirty} = L.loadPinnedNaft(naftPath, {allowOtherCommit: process.argv.includes('--allow-other-commit')});
const sha = t => createHash('sha256').update(t).digest('hex');
const self = fileURLToPath(import.meta.url), selfHash = sha(readFileSync(self)), libHash = sha(readFileSync(new URL('./lib/naft-core.mjs', import.meta.url)));

const claims = L.makeClaims(G, count, {variants: L.VARIANTS_EXPORT});
const v1 = G.COMPILER_REGISTRY['NAFT-SYNTHETIC@1'];
const envelope = (input, pack, options) => JSON.parse(G.exportCompilerPackage(G.compileEvidence(input, pack, options), input, pack, options));
const packages = claims.map(c => ({claim_id: c.activity.id, methodology_key: G.compilerKey(c.activity), envelope: envelope(c, v1)}));
const prevHash = new Map(packages.map(p => [p.claim_id, p.envelope.package_hash]));
const ctx = G.eiDefaultContext(), state0 = G.eiBuild(claims, ctx), baseline = L.compileAll(G, claims, claims.map(c => G.compilerKey(c.activity)));

const EVENT_TYPE = {methodology: 'METHODOLOGY_CHANGED', parameter: 'PARAMETER_CHANGED', field: 'FIELD_IDENTITY_CHANGED', activity: 'ACTIVITY_CHANGED',
  evidence: 'EVIDENCE_UPDATED', evidence_add: 'EVIDENCE_UPDATED', evidence_withdraw: 'EVIDENCE_REVOKED'};
/** Market-facing description of a change: identifiers and hashes only, never raw evidence content. */
function publicChange(ch) {
  const out = {type: ch.type};
  for (const k of ['old_key', 'new_key', 'pack_key', 'parameter', 'field_id', 'activity_id', 'evidence_id']) if (ch[k] !== undefined) out[k] = ch[k];
  if (ch.type === 'parameter') out.value_hash = sha(JSON.stringify(ch.value));
  if (ch.patch) out.patched_keys = Object.keys(ch.patch).sort();
  if (ch.replacement) { out.replacement_content_hash = sha(ch.replacement.content); out.replacement_declared_hash = ch.replacement.expected_hash; }
  if (ch.evidence) { out.evidence_id = ch.evidence.id; out.added_content_hash = sha(ch.evidence.content); }
  return out;
}
/** Shortest dependency path from each changed leaf to the Claim's record node, from NaFT's own graph. */
function leafPaths(state, claimId, leaves) {
  const g = G.eiGraph(state, [claimId]), out = new Map();
  for (const e of g.edges) { if (!out.has(e.from)) out.set(e.from, []); out.get(e.from).push(e.to); }
  const record = state.claims[claimId].outputs.record;
  return leaves.slice(0, 6).map(leaf => {
    const parent = new Map([[leaf, null]]), q = [leaf];
    for (let i = 0; i < q.length; i++) for (const to of out.get(q[i]) || []) if (!parent.has(to)) { parent.set(to, q[i]); q.push(to); }
    if (!parent.has(record)) return [leaf];
    const p = []; for (let c = record; c !== null; c = parent.get(c)) p.unshift(c);
    return p.slice(0, 16);
  });
}

const scenarios = [];
const occurredBase = Date.parse('2026-12-01T00:00:00Z');
function addScenario(id, family, description, changes) {
  const gt = L.groundTruth(G, claims, changes, baseline);
  const c = L.methodC(G, claims, changes);
  const d = L.methodD(G, state0, changes, ctx);
  // Successor envelopes for every Claim whose package changed (from the independently mutated inputs).
  let st = {inputs: claims, packKeys: claims.map(x => G.compilerKey(x.activity))};
  for (const ch of changes) st = L.applyToInputs(G, st.inputs, st.packKeys, ch);
  const successors = [];
  gt.labels.forEach((l, i) => {
    if (l.label === 'NONE' || l.label === 'UNKNOWN') return;
    const options = {supersedes: prevHash.get(l.claim_id)};
    successors.push({claim_id: l.claim_id, methodology_key: st.packKeys[i], supersedes: options.supersedes, envelope: envelope(st.inputs[i], G.COMPILER_REGISTRY[st.packKeys[i]], options)});
  });
  const successorOf = new Map(successors.map(s => [s.claim_id, s.envelope.package_hash]));
  const rows = [...d.rows.values()].sort((a, b) => a.claim_id < b.claim_id ? -1 : 1).map(r => ({
    claim_id: r.claim_id, classification: r.classification, previous_package_hash: prevHash.get(r.claim_id), successor_package_hash: r.classification === 'NO_OP' ? null : successorOf.get(r.claim_id) || null,
    status_before: r.status_before || null, status_after: r.status_after || null, human_decisions_stale: r.classification !== 'NO_OP',
    changed_leaves: r.changed_leaves || [], removed_nodes: r.removed_nodes || [], added_nodes: r.added_nodes || [], cutoff_nodes: (r.cutoff_nodes || []).length, recomputed_nodes: (r.recomputed_nodes || []).length,
    // Paths start at a changed leaf (new state) or at a removed node (previous state, e.g. withdrawn evidence).
    paths: r.classification === 'NO_OP' ? [] : leafPaths(d.state, r.claim_id, r.changed_leaves || []).concat(leafPaths(state0, r.claim_id, (r.removed_nodes || []).filter(n => /^evidence/.test(n))))}));
  const last = d.deltas[d.deltas.length - 1];
  const counts = d.deltas.reduce((acc, x) => { for (const [k, v] of Object.entries(x.counts)) acc[k] = k === 'total_claims' ? v : (acc[k] || 0) + v; return acc; }, {});
  const event = {schema: 'naft-node-delta-event/1', event_id: 'naft-nd:' + commit.slice(0, 12) + ':' + id, source: 'naft-core:Takzin1/NaFT',
    type: EVENT_TYPE[changes[0].type], reason: 'NaFT eiApplyChange: ' + family, occurred_at: new Date(occurredBase + scenarios.length * 60000).toISOString(),
    change: changes.length === 1 ? publicChange(changes[0]) : {type: 'batch', changes: changes.map(publicChange)},
    analysis: {method: 'eiApplyChange', engine_version: 'naft-ei-engine-1', source_commit: commit, change_hashes: d.deltas.map(x => x.change_hash), complete: true,
      covered_claim_ids: claims.map(x => x.activity.id).sort(), base_packages: claims.map(x => [x.activity.id, prevHash.get(x.activity.id)]).sort((p, q) => p[0] < q[0] ? -1 : 1), untouched_policy: 'NOT_REACHABLE_FROM_CHANGED_LEAVES', counts, claims: rows, semantics: last.semantics}};
  scenarios.push({scenario_id: id, family, description, event, successors,
    claim_level: {method: 'analyzeImpact', unsupported_changes: c.unsupported, rows: [...c.rows].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([claim_id, v]) => ({claim_id, classification: v === 'REVERIFY' ? 'SEMANTIC_CHANGE' : 'PROVENANCE_ONLY', requires_reverification: v === 'REVERIFY'}))},
    ground_truth: {method: 'compileEvidence full recompilation + decision projection', labels: gt.labels.map(l => ({claim_id: l.claim_id, label: l.label, strict: l.strict, status_before: l.status_before, status_after: l.status_after}))}});
}
const C = i => claims[i];
addScenario('S01-withdraw', 'EVIDENCE_WITHDRAW', 'Record evidence of the first Claim withdrawn (revocation).', [L.CLAIM_FAMILIES.EVIDENCE_WITHDRAW(C(0), G)]);
addScenario('S02-metadata', 'EVIDENCE_METADATA_ONLY', 'Evidence source URI of the second Claim relocated; content unchanged.', [L.CLAIM_FAMILIES.EVIDENCE_METADATA_ONLY(C(1), G)]);
addScenario('S03-content', 'EVIDENCE_CONTENT_CONSISTENT', 'Evidence content of the third Claim revised with a matching declared hash.', [L.CLAIM_FAMILIES.EVIDENCE_CONTENT_CONSISTENT(C(2), G)]);
addScenario('S04-tamper', 'EVIDENCE_CONTENT_TAMPERED', 'Evidence content of the third Claim altered without a matching declared hash.', [L.CLAIM_FAMILIES.EVIDENCE_CONTENT_TAMPERED(C(2), G)]);
addScenario('S05-field-note', 'FIELD_NOTE', 'A note on the second Claim\'s field record revised.', [L.CLAIM_FAMILIES.FIELD_NOTE(C(1), G)]);
addScenario('S06-field-area', 'FIELD_AREA', 'Field area of the second Claim corrected.', [L.CLAIM_FAMILIES.FIELD_AREA(C(1), G)]);
addScenario('S07-days', 'ACTIVITY_DAYS_BELOW_MINIMUM', 'Activity days of the fourth Claim corrected below the minimum.', [L.CLAIM_FAMILIES.ACTIVITY_DAYS_BELOW_MINIMUM(C(3), G)]);
addScenario('S08-unused-param', 'PARAMETER_UNUSED', 'An unused methodology parameter changed.', L.GLOBAL_FAMILIES.PARAMETER_UNUSED());
addScenario('S09-factor', 'PARAMETER_FACTOR', 'The calculation factor changed for every Claim.', L.GLOBAL_FAMILIES.PARAMETER_FACTOR());
addScenario('S10-methodology', 'METHODOLOGY_V1_TO_V2', 'Synthetic methodology v1 to v2 (not an official revision).', L.GLOBAL_FAMILIES.METHODOLOGY_V1_TO_V2());

const bundle = {
  schema: 'naft-node-delta-bundle/1', source_repository: 'Takzin1/NaFT', source_commit: commit, source_tree_dirty: dirty,
  generator: {script: 'scripts/research/naft-node-delta-export.mjs', script_sha256: selfHash, library_sha256: libHash, repository: 'Takzin1/Natural-Fungible-Token-Market'},
  naft_functions: ['syntheticClaim', 'compileEvidence', 'exportCompilerPackage', 'analyzeImpact', 'eiBuild', 'eiApplyChange', 'eiGraph'],
  license_notice: 'NaFT Core is MIT-licensed, Copyright (c) 2026 NaFT Project (PoC). Its code is executed from a local checkout and not copied here.',
  compiler_schema: 'naft-evidence-compiler-package-1', claim_count: count, variants: L.VARIANTS_EXPORT,
  boundary: {synthetic_only: true, formal_certification: false, certified_result: null, credits_issued: 0,
    statement: 'Research evidence packages and change analyses for a market sandbox. Hash consistency is not authenticity, scientific validity or legal rights. Synthetic version transitions are not official revisions.'},
  ground_truth_definition: 'SEMANTIC when the decision projection (evaluation status, check and rule outcomes, missing evidence, issues, calculation status and preview, exceptions, unresolved items) of the fully recompiled package differs; PROVENANCE when only the package hash differs; NONE when identical; strict additionally counts methodology identity.',
  packages, scenarios
};
const text = JSON.stringify(bundle);
const outPath = arg('--out'), pinsPath = arg('--pins');
if (outPath) writeFileSync(outPath, text + '\n'); else process.stdout.write(text + '\n');
if (pinsPath) {
  const all = packages.concat(scenarios.flatMap(s => s.successors));
  const seen = new Set(), list = [];
  for (const p of all) if (!seen.has(p.envelope.package_hash)) { seen.add(p.envelope.package_hash); list.push({package_hash: p.envelope.package_hash, claim_id: p.claim_id, methodology_key: p.methodology_key}); }
  writeFileSync(pinsPath, JSON.stringify({schema: 'nftm-trusted-evidence-pins/1', source_repository: 'Takzin1/NaFT', source_commit: commit, bundle_sha256: sha(text + '\n'),
    note: 'Produced by the same export run. A reviewer must confirm these values through an independent channel before trusting them.', packages: list}, null, 2) + '\n');
}
process.stderr.write(JSON.stringify({claims: count, scenarios: scenarios.length, successors: scenarios.reduce((n, s) => n + s.successors.length, 0), source_commit: commit, dirty, bundle_sha256: sha(text + '\n')}) + '\n');
