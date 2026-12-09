#!/usr/bin/env node
/**
 * Runs Slither on src/ with the pinned solc-js (through scripts/solc-js-cli.mjs) and compares every result with
 * slither-triage.json. Exit 0: every result is triaged as accepted and no fixed result came back; exit 1: an
 * untriaged or regressed result; exit 2: Slither is not installed or the analysis itself failed.
 *
 * Slither is a Python tool and is not a dependency of this package. CI installs the versions named in the triage
 * file. Set SLITHER to the executable when it is not on PATH. The report is written to SLITHER_REPORT if set, and
 * SLITHER_TRIAGE points at another triage file (used to check that an untriaged result fails the run).
 */
import {readFileSync, writeFileSync, mkdtempSync, chmodSync, rmSync} from 'node:fs';
import {join, dirname, delimiter} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const triage = JSON.parse(readFileSync(process.env.SLITHER_TRIAGE || join(ROOT, 'slither-triage.json'), 'utf8'));
const slither = process.env.SLITHER || 'slither';
const work = mkdtempSync(join(tmpdir(), 'nftm-slither-'));
const fail = (code, msg) => { console.error(msg); rmSync(work, {recursive: true, force: true}); process.exit(code); };

const version = spawnSync(slither, ['--version'], {encoding: 'utf8'});
if (version.error || version.status !== 0) fail(2, 'slither is not installed (set SLITHER or install slither-analyzer ' + triage.slither + ')');
if (version.stdout.trim() !== triage.slither) console.log(`note: slither ${version.stdout.trim()} differs from the triaged ${triage.slither}`);

// crytic-compile calls `solc` from PATH; this one runs the pinned solc-js.
const shim = join(work, 'solc');
writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, 'scripts', 'solc-js-cli.mjs')}" "$@"\n`);
chmodSync(shim, 0o755);
const report = process.env.SLITHER_REPORT || join(work, 'report.json');
const run = spawnSync(slither, ['src', '--solc-standard-json', '--solc-remaps', '@openzeppelin/=node_modules/@openzeppelin/',
  '--filter-paths', 'node_modules', '--exclude-dependencies', '--json', report], {
  cwd: ROOT, encoding: 'utf8', env: {...process.env, PATH: work + delimiter + process.env.PATH}, maxBuffer: 64 << 20,
});
let parsed;
try { parsed = JSON.parse(readFileSync(report, 'utf8')); } catch { fail(2, 'slither produced no report:\n' + (run.stderr || '').slice(-4000)); }
if (!parsed.success) fail(2, 'slither failed: ' + parsed.error);

const elementOf = d => {
  const e = d.elements[0], parent = e.type_specific_fields?.parent;
  if (e.type === 'variable' && parent?.type === 'function') return parent.type_specific_fields.parent.name + '.' + parent.name;
  return (parent?.name ? parent.name + '.' : '') + e.name;
};
const results = (parsed.results?.detectors || []).map(d => ({check: d.check, element: elementOf(d), impact: d.impact, confidence: d.confidence}));
const entryOf = r => triage.entries.find(x => x.check === r.check && x.element === r.element);
let bad = 0;
for (const r of results) {
  const t = entryOf(r);
  const state = !t ? 'UNTRIAGED' : t.decision === 'accepted' ? 'accepted' : 'REGRESSED (' + t.decision + ')';
  if (state !== 'accepted') bad++;
  console.log(`${state.padEnd(10)} ${r.check} ${r.element} [${r.impact}/${r.confidence}]`);
}
for (const t of triage.entries.filter(x => x.decision === 'fixed')) console.log(`fixed      ${t.check} ${t.element} (not reported)`);
const stale = triage.entries.filter(t => t.decision === 'accepted' && !results.some(r => r.check === t.check && r.element === t.element));
for (const t of stale) console.log(`stale      ${t.check} ${t.element} (accepted, no longer reported: remove the entry)`);
console.log(`slither: ${results.length} result(s), ${bad} not accepted, ${stale.length} stale triage entr${stale.length === 1 ? 'y' : 'ies'}`);
rmSync(work, {recursive: true, force: true});
process.exit(bad || stale.length ? 1 : 0);
