#!/usr/bin/env node
/**
 * Compiles src/*.sol and test-fixtures/*.sol with the pinned solc-js and writes artifacts/<Name>.json
 * (abi, bytecode, deployed bytecode, method identifiers) plus artifacts/build-info.json.
 *
 *   node scripts/build.mjs           write artifacts
 *   node scripts/build.mjs --check   recompile and fail if the committed artifacts differ (CI)
 *
 * Any compiler warning or error fails the build. Nothing here touches a network or a key.
 */
import {readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const solc = require('solc');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'artifacts');
const check = process.argv.includes('--check');
export const EVM_VERSION = 'prague';

const sources = {};
for (const dir of ['src', 'test-fixtures']) for (const f of readdirSync(join(ROOT, dir)).filter(f => f.endsWith('.sol')).sort()) sources[dir + '/' + f] = {content: readFileSync(join(ROOT, dir, f), 'utf8')};
const input = {language: 'Solidity', sources, settings: {optimizer: {enabled: true, runs: 200}, evmVersion: EVM_VERSION, viaIR: false,
  metadata: {bytecodeHash: 'none', appendCBOR: false},
  outputSelection: {'*': {'*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.methodIdentifiers']}}}};
function findImports(path) {
  const file = path.startsWith('@openzeppelin/') ? join(ROOT, 'node_modules', path) : join(ROOT, path);
  return existsSync(file) ? {contents: readFileSync(file, 'utf8')} : {error: 'not found: ' + path};
}
const output = JSON.parse(solc.compile(JSON.stringify(input), {import: findImports}));
const problems = (output.errors || []).filter(e => e.severity !== 'info');
if (problems.length) {
  for (const e of problems) process.stderr.write(e.formattedMessage + '\n');
  process.stderr.write(problems.length + ' compiler warning(s) or error(s); the build requires none.\n');
  process.exit(1);
}
const sha = text => createHash('sha256').update(text).digest('hex');
const files = {};
for (const [file, contracts] of Object.entries(output.contracts)) {
  if (!file.startsWith('src/') && !file.startsWith('test-fixtures/')) continue;
  for (const [name, c] of Object.entries(contracts)) {
    files[name + '.json'] = JSON.stringify({contract: name, source: file, test_fixture: file.startsWith('test-fixtures/'), abi: c.abi, bytecode: '0x' + c.evm.bytecode.object,
      deployedBytecode: '0x' + c.evm.deployedBytecode.object, methodIdentifiers: c.evm.methodIdentifiers}, null, 1) + '\n';
  }
}
const ozVersion = JSON.parse(readFileSync(join(ROOT, 'node_modules/@openzeppelin/contracts/package.json'), 'utf8')).version;
files['build-info.json'] = JSON.stringify({compiler: 'solc-js ' + solc.version(), evm_version: EVM_VERSION, optimizer_runs: 200, openzeppelin_contracts: ozVersion,
  sources: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, sha(v.content)])),
  boundary: 'Research mocks compiled for an in-process EVM. Not audited. Not deployed anywhere.'}, null, 1) + '\n';
if (check) {
  const differ = Object.entries(files).filter(([name, text]) => !existsSync(join(OUT, name)) || readFileSync(join(OUT, name), 'utf8') !== text).map(([n]) => n);
  const stale = existsSync(OUT) ? readdirSync(OUT).filter(n => !(n in files)) : [];
  if (differ.length || stale.length) { process.stderr.write('artifacts differ from a fresh build: ' + differ.concat(stale.map(s => s + ' (stale)')).join(', ') + '\n'); process.exit(1); }
  process.stdout.write('artifacts match a fresh build (' + Object.keys(files).length + ' files, ' + solc.version() + ')\n');
} else {
  mkdirSync(OUT, {recursive: true});
  for (const [name, text] of Object.entries(files)) writeFileSync(join(OUT, name), text);
  process.stdout.write('wrote ' + Object.keys(files).length + ' artifacts with ' + solc.version() + '\n');
}
