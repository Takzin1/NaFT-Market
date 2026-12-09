#!/usr/bin/env node
/**
 * Japanese writing check (report only) with the vendored yomiyasu lint.
 *
 *   npm run lint:ja                     # README.md, docs/*.md and the UI display text
 *   node scripts/lint-ja.mjs FILE...    # selected Markdown files
 *   node scripts/lint-ja.mjs --strict   # exit 1 when any file has an error-level finding
 *
 * The lint lists review candidates; it does not judge meaning or readability, and a lower count
 * is not a goal. English files, generated files (docs/openapi.json) and code identifiers are not
 * checked. Without Python 3 the script says so and exits 0, so CI never fails because of it.
 */
import {spawnSync} from 'node:child_process';
import {readdirSync, existsSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LINT = join(ROOT, '.claude/skills/yomiyasu/scripts/yomiyasu_lint.py');
const args = process.argv.slice(2), strict = args.includes('--strict'), files = args.filter(a => !a.startsWith('--'));

function python() {
  for (const bin of ['python3', 'python']) { const r = spawnSync(bin, ['--version'], {encoding: 'utf8'}); if (r.status === 0) return bin; }
  return null;
}
/** UI display strings, one per line, so the lint sees them as text (codes and identifiers are not included). */
async function uiText() {
  const m = await import(join(ROOT, 'apps/market-web/messages-ja.js'));
  const out = [];
  for (const [name, table] of Object.entries(m)) for (const v of Object.values(table)) for (const s of [].concat(v)) if (typeof s === 'string') out.push(s.endsWith('。') ? s : s + '。');
  return out.join('\n') + '\n';
}
function lint(bin, file, input) {
  const r = spawnSync(bin, ['-I', '-B', LINT, '--json', input === undefined ? file : '-'], {cwd: ROOT, encoding: 'utf8', input, maxBuffer: 32 << 20});
  if (r.status !== 0 && !r.stdout) return {file, error: (r.stderr || '').trim().split('\n').pop()};
  const j = JSON.parse(r.stdout), rules = {};
  for (const f of j.findings) rules[f.rule] = (rules[f.rule] || 0) + 1;
  return {file, counts: j.counts, rules};
}

const bin = python();
if (!bin || !existsSync(LINT)) { console.log('lint:ja skipped: Python 3 or the yomiyasu skill is not available (report-only check, not a failure).'); process.exit(0); }
const targets = files.length ? files : ['README.md', ...readdirSync(join(ROOT, 'docs')).filter(f => f.endsWith('.md')).sort().map(f => 'docs/' + f)];
const results = targets.map(f => lint(bin, relative(ROOT, join(ROOT, f))));
if (!files.length) results.push(lint(bin, 'apps/market-web/messages-ja.js（表示文言）', await uiText()));
let errors = 0;
console.log('yomiyasu lint（見直し候補の件数。点数や合否ではありません）');
for (const r of results) {
  if (r.error) { console.log('  ' + r.file + '  実行できませんでした：' + r.error); continue; }
  errors += r.counts.error;
  const top = Object.entries(r.rules).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => k + ' ' + v).join(', ');
  console.log('  ' + r.file.padEnd(44) + ' error ' + r.counts.error + ' / warn ' + r.counts.warn + ' / info ' + r.counts.info + (top ? '   ' + top : ''));
}
console.log('候補は手がかりです。直すかどうかは、意味が変わらないことと読み手にとって分かりやすくなることを確かめてから決めてください。');
process.exit(strict && errors ? 1 : 0);
