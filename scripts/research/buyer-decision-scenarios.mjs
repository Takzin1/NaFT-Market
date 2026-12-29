#!/usr/bin/env node
// Builds the eight buyer decision scenarios (PROJECT VERITAS, Gate F) and writes them as JSON and as a Japanese
// Markdown report. All data is synthetic. --check rebuilds and compares with the files on disk (exit 1 if they differ).
//   node scripts/research/buyer-decision-scenarios.mjs [--out-dir reports/buyer-decision] [--check]
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {buildScenarios} from '../../packages/buyer-decision/scenarios.mjs';
import {renderMarkdown} from '../../packages/buyer-decision/render-markdown.mjs';
import {BUYER_DECISION_JA} from '../../apps/market-web/messages-ja.js';

const args = process.argv.slice(2), at = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const dir = at('--out-dir') || 'reports/buyer-decision', check = args.includes('--check');
const set = await buildScenarios();
const files = {'buyer-decision-scenarios.json': JSON.stringify(set, null, 2) + '\n', 'buyer-decision-scenarios.ja.md': renderMarkdown(set, BUYER_DECISION_JA)};
if (check) {
  const differ = Object.entries(files).filter(([name, text]) => !existsSync(join(dir, name)) || readFileSync(join(dir, name), 'utf8') !== text).map(([name]) => name);
  process.stdout.write(differ.length ? 'differ: ' + differ.join(', ') + '\n' : 'same: ' + Object.keys(files).join(', ') + '\n');
  process.exit(differ.length ? 1 : 0);
}
mkdirSync(dir, {recursive: true});
for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
const items = set.scenarios.flatMap(s => s.items);
process.stdout.write(`${set.scenario_count} scenarios, ${items.length} packages; eligibility ${JSON.stringify(Object.fromEntries([...new Set(items.map(i => i.market_eligibility.status))].map(s => [s, items.filter(i => i.market_eligibility.status === s).length])))}; written to ${dir}\n`);
