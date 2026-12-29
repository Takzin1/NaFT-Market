#!/usr/bin/env node
/**
 * Prints the Markdown tables of docs/veritas/BENCHMARK_REPORT.md from the JSON that
 * scripts/bench/veritas-reverification-bench.mjs wrote, so no number in the report is copied by hand.
 *
 *   node scripts/bench/reverification-tables.mjs reports/benchmarks/veritas-reverification-benchmarks.json [more.json ...]
 */
import {readFileSync} from 'node:fs';

const files = process.argv.slice(2);
if (!files.length) { console.error('usage: reverification-tables.mjs <report.json> [...]'); process.exit(2); }
const KEYS = ['A', 'B', 'C', 'D'];
const fmt = x => x === null || x === undefined ? '-' : x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
const label = r => r.type === 'single' ? '1件の変更 ' + r.kind : r.type === 'mixed' ? '混合 ' + (r.share * 100) + '%' : '移行 1→2';
const out = [];
for (const f of files) {
  const rep = JSON.parse(readFileSync(f, 'utf8'));
  out.push(`<!-- ${f}: checks ${rep.checks}, cost model ${JSON.stringify({key_ms: rep.cost_model.key_ms, recompute_ms: rep.cost_model.recompute_ms, full_item_ms: rep.cost_model.full_item_ms})} -->`);
  for (const s of rep.results) {
    const keys = KEYS.filter(k => s.scenarios[0].methods[k]);
    out.push('', `### ${s.items.toLocaleString('en-US')} 件`, '');
    out.push('入出力を含む時間の中央値（p95）、ミリ秒', '');
    out.push('| 変更 | バッチ数 | ' + keys.map(k => k).join(' | ') + ' | 最も速い方法 |');
    out.push('| --- | --- | ' + keys.map(() => '---').join(' | ') + ' | --- |');
    for (const r of s.scenarios) out.push(`| ${label(r)} | ${r.batches} | ` + keys.map(k => `${fmt(r.methods[k].total_with_io.p50_ms)}（${fmt(r.methods[k].total_with_io.p95_ms)}）`).join(' | ') + ` | ${r.fastest} |`);
    out.push('', '処理だけの時間の中央値（p95）と、読み込みと書き込み（fsync を含む）の中央値、ミリ秒', '');
    out.push('| 変更 | ' + keys.map(k => k + ' 処理').join(' | ') + ' | ' + keys.map(k => k + ' 入出力').join(' | ') + ' |');
    out.push('| --- | ' + keys.map(() => '---').join(' | ') + ' | ' + keys.map(() => '---').join(' | ') + ' |');
    for (const r of s.scenarios) out.push(`| ${label(r)} | ` + keys.map(k => `${fmt(r.methods[k].compute.p50_ms)}（${fmt(r.methods[k].compute.p95_ms)}）`).join(' | ') + ' | '
      + keys.map(k => fmt(r.methods[k].read_p50_ms + r.methods[k].write_p50_ms)).join(' | ') + ' |');
    out.push('', '保留の数（中央値）、誤った保留と見逃し（合計）、計算し直した項目の数（中央値）', '');
    out.push('| 変更 | A の保留 | B の保留 | B の誤った保留 | 見逃し（B、C、D） | A の再計算 | B の再計算 | C の再計算（ノード） | D の再計算 | D の経路（予測 部分 / 全件、ms） |');
    out.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of s.scenarios) {
      const m = r.methods, miss = keys.filter(k => k !== 'A').map(k => m[k].misses_total).join('、');
      const est = m.D.cost_model_estimate_median_ms;
      out.push(`| ${label(r)} | ${m.A.holds_median} | ${m.B.holds_median} | ${m.B.false_holds_total} | ${miss} | ${m.A.items_recomputed_median} | ${m.B.items_recomputed_median} | ${m.C ? m.C.items_recomputed_median + '（' + m.C.nodes_recomputed_median + '）' : '-'} | ${m.D.items_recomputed_median} | ${Object.entries(m.D.paths).map(([p, n]) => p + ' ' + n).join('、')}${est ? `（予測 ${fmt(est.scoped)} / ${fmt(est.full)}）` : ''} |`);
    }
    const mem = s.state_heap_bytes;
    out.push('', `生成 ${fmt(s.generation_ms)} ms、合成の記録 ${mem ? Math.round(s.program_heap_bytes / 1e6) + ' MB' : '-'}。状態の構築（ms）: ` + keys.map(k => `${k} ${fmt(s.build_ms[k])}`).join('、')
      + '。状態が保持するヒープ（MB）: ' + (mem ? keys.map(k => `${k} ${Math.round(mem[k] / 1e6)}`).join('、') : '-')
      + `。保存した記録からの A: ${fmt(s.full_from_storage.p50_ms)} ms（ファイル ${Math.round(s.full_from_storage.file_bytes / 1e6)} MB）。C: ${s.dag}`);
    const slow = s.scenarios.flatMap(r => r.slower_than_full.map(x => `${label(r)} の ${x.method}（${fmt(x.total_p50_ms)} ms、A は ${fmt(x.full_p50_ms)} ms）`));
    out.push('', 'A より遅かった条件: ' + (slow.length ? slow.join('、') : 'なし'));
  }
}
console.log(out.join('\n'));
