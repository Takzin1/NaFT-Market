#!/usr/bin/env node
/**
 * Judge demo for PROJECT VERITAS Phase I (Gate H).
 *
 * 1. Builds the eight synthetic buyer decision scenarios (packages/buyer-decision/scenarios.mjs). Every change goes
 *    through MarketService.execute.
 * 2. Writes each signed package and the material the buyer gathered (trust anchors, the market's trust bundle, the
 *    registry statement, the original documents, the verification statement) as plain files.
 * 3. Copies the two offline verifiers (tools/credit-verifier/, tools/trust-verifier/) out of the repository and runs the
 *    version 3 command on every package in a separate process, with those files only.
 * 4. Fails unless every command report equals the report computed inside the market's process.
 *
 *   node scripts/demo/veritas-judge-demo.mjs [--out <dir>] [--check <dir>]
 *
 * --out writes the data set to <dir> (default: a new temporary folder, removed at the end). --check <dir> runs the copied
 * command again on the files in <dir> as they are, and requires its report to equal the report stored there; it then
 * rebuilds the data set and compares every file with <dir>, except trust-bundle.json: the market draws the key
 * authorization ids at random, so a rebuild writes other ids and hashes there (the reports do not change). The committed
 * copy is examples/veritas-buyer-packages/.
 *
 * Everything is synthetic. The package keys are derived from public labels (see packages/buyer-decision/scenario-world.mjs),
 * protect nothing and are never written. A status here is not a purchase decision, a certification, a registry holding or
 * a legal right: a person decides. Times are the simulated clock of the scenarios; no trusted timestamp exists.
 */
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, cpSync, rmSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {buildScenarios} from '../../packages/buyer-decision/scenarios.mjs';
import {DIMENSIONS} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';

export const DATA_SET_SCHEMA = 'nftm-veritas-judge-demo/1';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const json = v => JSON.stringify(v, null, 2) + '\n';
const sha256 = b => createHash('sha256').update(b).digest('hex');

/** Files for one item, and the command arguments that read them (paths relative to the item folder). */
function itemFiles(pkg, ctx) {
  const files = {'package.json': json(pkg), 'trust.json': json(ctx.trust)}, argv = ['package.json', '--trust', 'trust.json'];
  if (ctx.bundle) { files['trust-bundle.json'] = json(ctx.bundle); argv.push('--trust-bundle', 'trust-bundle.json'); }
  if (ctx.pins && Object.keys(ctx.pins).length) { files['pins.json'] = json(ctx.pins); argv.push('--pins', 'pins.json'); }
  if (ctx.registryStatement) { files['registry-statement.json'] = json(ctx.registryStatement); argv.push('--registry-statement', 'registry-statement.json'); }
  if (ctx.originals) {
    for (const [id, doc] of Object.entries(ctx.originals).sort(([a], [b]) => a < b ? -1 : 1)) {
      if (doc.evidence_id !== id) throw new Error(`original ${id} does not carry its own evidence_id`);
      files[`originals/${id}.json`] = json(doc);
    }
    argv.push('--originals', 'originals', '--originals-channel', ctx.originalsChannel || 'UNDECLARED');
  }
  if (ctx.verificationStatement) { files['verification-statement.txt'] = Buffer.from(ctx.verificationStatement); argv.push('--verification-statement', 'verification-statement.txt', '--statement-channel', ctx.statementChannel || 'UNDECLARED'); }
  if (ctx.policy) { files['policy.json'] = json(ctx.policy); argv.push('--policy', 'policy.json'); }
  argv.push('--now', String(ctx.nowMs), '--out', 'report.json');
  return {files, argv};
}

/** Builds the data set in dir and runs the copied command on every item. Returns the index. */
export async function buildDataSet(dir, {verifierDir}) {
  const captured = [];
  const set = await buildScenarios({onItem: x => captured.push(x)});
  const items = [];
  let n = 0;
  for (const s of set.scenarios) for (const it of s.items) {
    const c = captured[n++];
    if (!c || c.label !== it.label) throw new Error(`capture order differs at ${s.scenario_id} ${it.label}`);
    const name = `${String(n).padStart(2, '0')}-${s.scenario_id}-${it.label}`, folder = join(dir, name);
    const {files, argv} = itemFiles(c.pkg, c.ctx);
    for (const [f, body] of Object.entries(files)) { mkdirSync(join(folder, f, '..'), {recursive: true}); writeFileSync(join(folder, f), body); }
    // The command runs in its own process, from a copy outside the repository, on these files only.
    const r = spawnSync(process.execPath, [join(verifierDir, 'credit-verifier', 'verify-credit-package-v3.mjs'), ...argv], {cwd: folder, encoding: 'utf8'});
    if (r.status !== 0 && r.status !== 1) throw new Error(`${name}: the command exited with ${r.status}: ${r.stderr}`);
    const fromCommand = JSON.parse(r.stdout), inProcess = JSON.parse(JSON.stringify(c.report));
    if (JSON.stringify(fromCommand) !== JSON.stringify(inProcess)) throw new Error(`${name}: the command's report differs from the market process's report`);
    items.push({scenario_id: s.scenario_id, label: it.label, folder: name, command: ['node', 'verify-credit-package-v3.mjs', ...argv], exit_code: r.status,
      report_sha256: sha256(readFileSync(join(folder, 'report.json'))),
      dimensions: Object.fromEntries(DIMENSIONS.map(d => [d, fromCommand.dimensions[d].status])),
      market_eligibility: fromCommand.market_eligibility.status, human_review_required: fromCommand.human_review_required,
      material: {registry_statement: Boolean(c.ctx.registryStatement), originals: c.ctx.originals ? Object.keys(c.ctx.originals).length : 0, verification_statement: Boolean(c.ctx.verificationStatement)}});
  }
  const index = {schema: DATA_SET_SCHEMA, data_origin: 'synthetic', real_market_validation: false, jurisdiction: 'synthetic', policy_status: 'experimental',
    time_basis: 'SIMULATED_CLOCK', verifier: 'tools/credit-verifier/verify-credit-package-v3.mjs (copied with tools/trust-verifier/)',
    boundary: 'Synthetic scenarios. A status is not a purchase decision, a certification, a registry holding or a legal right; a person decides. '
      + 'The package keys are derived from public labels and protect nothing. The originals were copied from the market\'s own evidence store: the channel names are labels.',
    reproduction: 'Every file except trust-bundle.json is the same on every rebuild. trust-bundle.json holds key authorization ids that the market draws at random; '
      + 'a rebuild writes other ids and hashes there, and the reports stay the same.',
    items};
  writeFileSync(join(dir, 'index.json'), json(index));
  writeFileSync(join(dir, 'README.md'), readme(index));
  return index;
}

function readme(index) {
  const first = index.items[0];
  return ['# Synthetic buyer packages (PROJECT VERITAS, Gate H)', '',
    'Written by `node scripts/demo/veritas-judge-demo.mjs --out examples/veritas-buyer-packages`. Do not edit by hand.', '',
    'Each folder holds one signed credit verification package from the eight synthetic buyer decision scenarios and the material',
    'the buyer gathered for it, as plain files. `report.json` is the report of the version 3 command on those files.', '',
    'To verify one folder with the offline command only, copy `tools/credit-verifier/` and `tools/trust-verifier/` anywhere,',
    'then run, from the folder:', '', '```',
    `node <copy>/credit-verifier/${first.command.slice(1).join(' ')}`, '```', '',
    'Every command is in `index.json`. The command exits with 1 when a dimension fails; that is expected for most folders.', '',
    '`npm run demo:veritas:check` runs the command again on every stored folder, requires the stored report, rebuilds the data set and',
    'compares the files. ' + index.reproduction, '',
    index.boundary, ''].join('\n');
}

const listFiles = dir => readdirSync(dir, {recursive: true}).map(String).filter(f => statSync(join(dir, f)).isFile()).sort();
const RANDOM_PER_BUILD = /(^|[\\/])trust-bundle\.json$/;

/** Runs the copied command on the stored files of every item in dir and compares with the stored report. */
function reverifyStored(dir, verifierDir) {
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')), problems = [];
  for (const it of index.items) {
    const folder = join(dir, it.folder), argv = it.command.slice(2).filter((a, i, all) => a !== '--out' && all[i - 1] !== '--out');
    const r = spawnSync(process.execPath, [join(verifierDir, 'credit-verifier', 'verify-credit-package-v3.mjs'), ...argv], {cwd: folder, encoding: 'utf8'});
    if (r.status !== it.exit_code) problems.push(`${it.folder}: exit ${r.status}, stored ${it.exit_code}`);
    else if (r.stdout !== readFileSync(join(folder, 'report.json'), 'utf8') || sha256(r.stdout) !== it.report_sha256) problems.push(`${it.folder}: report differs from the stored one`);
  }
  return {count: index.items.length, problems};
}

function table(index) {
  const short = {PASS: 'PASS', FAIL: 'FAIL', UNKNOWN: 'UNKN', STALE: 'STALE', NOT_APPLICABLE: 'N/A'};
  const head = ['#', 'scenario', ...DIMENSIONS.map(d => d.slice(0, 5)), 'eligible', 'review'];
  const rows = index.items.map((it, i) => [String(i + 1), it.scenario_id, ...DIMENSIONS.map(d => short[it.dimensions[d]]), short[it.market_eligibility], it.human_review_required ? 'yes' : 'no']);
  const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  return [head, ...rows].map(r => r.map((v, i) => v.padEnd(w[i])).join('  ').trimEnd()).join('\n');
}

export async function main(argv) {
  const arg = n => { const i = argv.indexOf(n); return i === -1 ? null : argv[i + 1]; };
  const outArg = arg('--out'), checkArg = arg('--check');
  const work = mkdtempSync(join(tmpdir(), 'nftm-veritas-demo-')), verifierDir = join(work, 'verifier');
  try {
    cpSync(join(ROOT, 'tools', 'credit-verifier'), join(verifierDir, 'credit-verifier'), {recursive: true});
    cpSync(join(ROOT, 'tools', 'trust-verifier'), join(verifierDir, 'trust-verifier'), {recursive: true});
    const dir = outArg && !checkArg ? outArg : join(work, 'data');
    if (outArg && !checkArg) rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir, {recursive: true});
    const index = await buildDataSet(dir, {verifierDir});
    console.log('PROJECT VERITAS judge demo: eight synthetic scenarios, every package verified by the copied version 3 command in its own process.\n');
    console.log(table(index));
    console.log(`\n${index.items.length} packages; every command report equals the report computed in the market's process.`);
    console.log('Statuses are findings for a person. None is a purchase decision, a certification, a registry holding or a legal right.');
    if (checkArg) {
      const stored = reverifyStored(checkArg, verifierDir);
      if (stored.problems.length) { console.error(`stored data set ${checkArg}: ${stored.problems.join('; ')}`); return 1; }
      console.log(`stored data set: the copied command gives the stored report for all ${stored.count} packages`);
      const want = listFiles(checkArg), got = listFiles(dir), diff = [];
      let random = 0;
      for (const f of new Set([...want, ...got])) {
        if (!want.includes(f) || !got.includes(f)) diff.push(f);
        else if (RANDOM_PER_BUILD.test(f)) random++;
        else if (!readFileSync(join(checkArg, f)).equals(readFileSync(join(dir, f)))) diff.push(f);
      }
      if (diff.length) { console.error(`differs from ${checkArg}: ${diff.slice(0, 10).join(', ')}${diff.length > 10 ? ` and ${diff.length - 10} more` : ''}`); return 1; }
      console.log(`rebuild: ${got.length - random} files equal to ${checkArg}; ${random} trust bundles not compared (random authorization ids)`);
    } else if (outArg) console.log(`data set written to ${relative(process.cwd(), dir) || '.'}`);
    return 0;
  } finally { rmSync(work, {recursive: true, force: true}); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exitCode = await main(process.argv.slice(2));
