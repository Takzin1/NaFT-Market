#!/usr/bin/env node
/**
 * A `solc`-compatible command for static analysers (Slither via crytic-compile) that runs the pinned solc-js.
 * Supports only what crytic-compile's standard-JSON mode uses: `--version` and `--standard-json` (input on stdin).
 * Source `urls` are read from disk and `@openzeppelin/` imports from node_modules, as the native compiler would with
 * --allow-paths. It exists because native solc binaries could not be downloaded in the development environment.
 */
import {readFileSync, existsSync} from 'node:fs';
import {join, dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url), solc = require('solc');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('solc, the solidity compiler commandline interface\nVersion: ' + solc.version().replace('.Emscripten.clang', '.Linux.g++') + '\n');
  process.exit(0);
}
if (!args.includes('--standard-json')) { process.stderr.write('only --version and --standard-json are supported\n'); process.exit(2); }
const input = JSON.parse(readFileSync(0, 'utf8'));
for (const [name, src] of Object.entries(input.sources || {})) {
  if (src.content === undefined && Array.isArray(src.urls)) input.sources[name] = {content: readFileSync(resolve(src.urls[0]), 'utf8')};
}
const find = path => {
  for (const base of [process.cwd(), ROOT, join(ROOT, 'node_modules')]) { const f = resolve(base, path); if (existsSync(f)) return {contents: readFileSync(f, 'utf8')}; }
  return {error: 'File not found: ' + path};
};
process.stdout.write(solc.compile(JSON.stringify(input), {import: find}));
