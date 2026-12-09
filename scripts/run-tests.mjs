#!/usr/bin/env node
// Runs every tests/**/*.test.mjs with node:test (Node 20 has no built-in glob for --test).
import {readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
const skip = new Set(process.argv.includes('--include-e2e') ? [] : ['e2e']);
function walk(dir) { return readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? (skip.has(n) ? [] : walk(p)) : /\.test\.mjs$/.test(n) ? [p] : []; }); }
const files = walk('tests').sort();
const r = spawnSync(process.execPath, ['--test', ...files], {stdio: 'inherit'});
process.exit(r.status ?? 1);
