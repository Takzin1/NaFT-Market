import {generateKeyPairSync} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {availableParallelism, cpus, platform, release} from 'node:os';
import {performance} from 'node:perf_hooks';
import {isDeepStrictEqual} from 'node:util';
import {sha} from '../buyer/src/verify.mjs';
import {bytesOf, ensure, issuerKey, signManifest, trustAnchor} from './src/manifest.mjs';
import {draftEvidence, methodDescriptor} from './src/evidence.mjs';
import {EvidenceObjects, ReverificationEngine} from './src/reverify.mjs';

const data = JSON.parse(readFileSync(new URL('./fixtures/benchmark.json', import.meta.url), 'utf8'));
const quick = process.argv.includes('--quick');
const {privateKey} = generateKeyPairSync('ed25519');
const issuerId = 'SYN-NAFT-BENCHMARK';
const issuer = issuerKey(issuerId, privateKey);
const fixture = name => readFileSync(new URL('../ingestion/fixtures/' + name, import.meta.url));
const source = fixture('rice-source.json'), mapping = fixture('rice-mapping.json');
const header = fixture('rice-intake.csv').toString().split('\n')[0];

function signed(inputs, row, lotId, version = 1, predecessor = null) {
  const draft = draftEvidence(inputs, {row, lotId, version, predecessor, issuerId, issuedOn: data.issued_on});
  const envelope = signManifest(draft.manifest, privateKey);
  return {entry: {envelope, anchor: trustAnchor(envelope, issuer)}, objects: draft.objects};
}
function dataset(size) {
  let seed = data.seed;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const entries = [], objects = new EvidenceObjects();
  for (let start = 0; start < size; start += data.rows_per_source) {
    const lines = Array.from({length: Math.min(data.rows_per_source, size - start)}, (_, i) =>
      `SYN-RICE-BENCH-${start + i},${1 + next() % 19},tCO2e,${2700 + next() % 900},9700,100,25,2026-12-10,ALLOWED`);
    const raw = Buffer.from([header, ...lines].join('\n') + '\n');
    for (const [index, line] of lines.entries()) {
      const {entry, objects: set} = signed({raw, source, mapping}, index + 2, line.split(',')[0]);
      entries.push(entry);
      objects.add(set);
    }
  }
  const first = entries[0], refs = first.envelope.manifest.artifacts;
  const fix = signed({source, mapping, raw: Buffer.from(header + '\nSYN-RICE-BENCH-0,21,tCO2e,3150,9700,100,25,2026-12-10,ALLOWED\n')},
    2, 'SYN-RICE-BENCH-0', 2, first.anchor.manifest_sha256);
  objects.add(fix.objects);
  const updated = bytesOf(methodDescriptor('synthetic-research-2'));
  objects.add([[sha(updated), updated]]);
  return {entries, objects, changes: [
    [{type: 'CORRECTION', envelope: fix.entry.envelope}, fix.entry.anchor],
    [{type: 'REVOCATION', sha256: refs.raw_csv}, undefined],
    [{type: 'METHODOLOGY_UPDATE', previous_sha256: refs.methodology, replacement_sha256: sha(updated)}, undefined]
  ]};
}
function sample(input, event, anchor, mode) {
  const engine = new ReverificationEngine(input.entries, input.objects, {python: false});
  ensure(engine.full().every(r => r.status === 'REPRODUCED'), 'BENCHMARK_BASELINE_INVALID');
  const start = performance.now();
  const trial = engine.apply(event, {anchor, recompute: mode});
  const ms = performance.now() - start;
  return {ms, affected: trial.affected.length, recomputed: trial.recomputed, result: engine.snapshot()};
}
function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const reports = [];
for (const size of quick ? [data.sizes[0]] : data.sizes) {
  const input = dataset(size);
  for (const [event, anchor] of input.changes) {
    const samples = {full: [], incremental: []};
    let affected;
    for (let trial = 0; trial < (quick ? 1 : data.trials); trial++) {
      // Alternate order to distribute startup and warm-cache effects.
      const [a, b] = trial % 2 ? ['incremental', 'full'] : ['full', 'incremental'];
      const first = sample(input, event, anchor, a), second = sample(input, event, anchor, b);
      ensure(isDeepStrictEqual(first.result, second.result), 'BENCHMARK_RESULT_DIVERGED');
      affected = first.affected;
      samples[a].push(first.ms);
      samples[b].push(second.ms);
    }
    const full = median(samples.full), incremental = median(samples.incremental);
    reports.push({lots: size, event: event.type, affected, full_recomputed: size, incremental_recomputed: affected,
      full_p50_ms: +full.toFixed(3), incremental_p50_ms: +incremental.toFixed(3), median_ratio: +(full / incremental).toFixed(2), samples_ms: samples});
  }
}
console.log(JSON.stringify({schema: 'naft-provenance-benchmark-report/1', dataset: data, trials: quick ? 1 : data.trials,
  environment: {node: process.version, os: platform(), kernel: release(), cpu: cpus()[0]?.model, available_logical_cpus: availableParallelism()},
  measured_scope: 'Same object and signature checks, exact JS normalization, buyer computation when applicable, and status comparison after every event. Baselines, process start, Python and file I/O are excluded.',
  reports}, null, 2));
