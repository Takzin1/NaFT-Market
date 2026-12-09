#!/usr/bin/env node
// Checks the repository rules in lib/solidity-lint.mjs on src/ and test-fixtures/, and the contracts/ tree for secret
// files. Exit 0: no finding; exit 1: findings (listed); exit 2: the script itself could not run.
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {lintSolidity, lintRepositoryFiles} from '../lib/solidity-lint.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'artifacts', '.git']);
function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    if (SKIP.has(name)) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

try {
  const files = walk(ROOT).map(p => relative(ROOT, p)).sort();
  const sol = files.filter(f => f.endsWith('.sol'));
  const findings = [
    ...sol.flatMap(f => lintSolidity(f, readFileSync(join(ROOT, f), 'utf8'), {kind: f.startsWith('src/') ? 'src' : 'fixture'})),
    ...lintRepositoryFiles(files),
  ];
  for (const x of findings) console.log(`${x.file}:${x.line}: ${x.rule}: ${x.message}`);
  console.log(`solidity lint: ${sol.length} files, ${findings.length} finding(s)`);
  process.exit(findings.length ? 1 : 0);
} catch (e) {
  console.error('solidity lint could not run: ' + e.message);
  process.exit(2);
}
