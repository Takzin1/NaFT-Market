#!/usr/bin/env node
/**
 * P84-E recovery benchmark: restart time from the newest verified snapshot plus the journal tail,
 * against a full replay of the same journal.
 *
 *   node scripts/bench/recovery-bench.mjs [--sizes 500,2000,5000] [--runs 5] [--out reports/continuum/recovery.json]
 *
 * Workload (synthetic sandbox data only): the demo seed, then pairs of PLACE_ORDER (a resting buy
 * order) and CANCEL_ORDER on AST-000003 until the journal holds about `size` lines, one checkpoint
 * after 90 % of the commands, and the rest as the tail. Every restart is checked: the recovered
 * state hash equals the hash before the restart. Timing covers opening the journal and the snapshot
 * store, reading, verifying and replaying (the MarketService constructor). One warm-up restart per
 * mode and size is not counted. The file system cache is warm; the numbers are for this machine only.
 */
import {mkdtempSync, rmSync, statSync, readdirSync, writeFileSync, mkdirSync} from 'node:fs';
import {tmpdir, cpus} from 'node:os';
import {join, dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal} from '../../packages/market-core/journal.mjs';
import {FileSnapshotStore, stateHash} from '../../packages/market-core/snapshot.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, actorOf} from '../../apps/market-api/sandbox-config.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const sizes = opt('--sizes', '500,2000,5000').split(',').map(Number), runs = Number(opt('--runs', '5'));
const out = resolve(ROOT, opt('--out', 'reports/continuum/recovery.json'));
const fixtures = loadNaftFixtures();
const START = Date.parse('2026-12-01T01:00:00Z');

function build(size) {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-recovery-')), clock = {now: START};
  const open = snapshots => new MarketService({tenants: TENANTS, journal: new FileJournal(dir), clock: () => clock.now, snapshots});
  const m = open(new FileSnapshotStore(join(dir, 'snapshots')));
  seedSandbox(m, {level: 'demo', fixtures, keyPrefix: 'recseed'});
  let k = 0, checkpointed = null;
  const buyer = actorOf('u-buyer-food');
  while (m.journal.count < size) {
    clock.now += 1000;
    const placed = m.execute(buyer, {type: 'PLACE_ORDER', payload: {asset_id: 'AST-000003', side: 'BUY', currency: 'SIM-JPYC', price: '100', quantity: '1'}, idempotency_key: 'recbench-place-' + String(++k).padStart(6, '0')});
    m.execute(buyer, {type: 'CANCEL_ORDER', payload: {order_id: placed.order.order_id}, idempotency_key: 'recbench-cancel-' + String(k).padStart(6, '0')});
    if (!checkpointed && m.journal.count >= size * 0.9) checkpointed = m.checkpoint();
  }
  const expected = stateHash(m.s), records = m.journal.count;
  m.journal.close();
  return {dir, open, expected, records, checkpoint: checkpointed};
}

function restart(w, mode) {
  const snapshots = mode === 'SNAPSHOT' ? new FileSnapshotStore(join(w.dir, 'snapshots')) : null;
  const t0 = process.hrtime.bigint();
  const m = w.open(snapshots);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  try {
    if (stateHash(m.s) !== w.expected) throw new Error('recovered state differs (' + mode + ')');
    if (m.recovery.mode !== mode) throw new Error('expected recovery mode ' + mode + ', got ' + m.recovery.mode);
    return {ms, replayed: m.recovery.replayed};
  } finally { m.journal.close(); }
}
const median = xs => { const s = xs.slice().sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

const rows = [];
for (const size of sizes) {
  const w = build(size);
  try {
    const journalBytes = readdirSync(w.dir).filter(f => !f.startsWith('snapshot')).reduce((a, f) => { const st = statSync(join(w.dir, f)); return a + (st.isFile() ? st.size : 0); }, 0);
    const snapFile = readdirSync(join(w.dir, 'snapshots')).find(f => f.endsWith('.json'));
    const row = {target_lines: size, journal_lines: w.records, journal_bytes: journalBytes, snapshot_seq: w.checkpoint.journal_seq, snapshot_bytes: statSync(join(w.dir, 'snapshots', snapFile)).size};
    for (const mode of ['FULL_REPLAY', 'SNAPSHOT']) {
      restart(w, mode);                                     // warm-up, not counted
      const samples = [];
      let replayed = null;
      for (let i = 0; i < runs; i++) { const r = restart(w, mode); samples.push(r.ms); replayed = r.replayed; }
      row[mode.toLowerCase()] = {replayed_commands: replayed, ms_median: Number(median(samples).toFixed(1)), ms_min: Number(Math.min(...samples).toFixed(1)), ms_max: Number(Math.max(...samples).toFixed(1)), samples_ms: samples.map(x => Number(x.toFixed(1)))};
    }
    row.state_hash_equal = true;
    rows.push(row);
    console.log('lines ' + String(w.records).padStart(6) + '  full replay ' + String(row.full_replay.ms_median).padStart(8) + ' ms (' + row.full_replay.replayed_commands + ' cmds)' +
      '  snapshot+tail ' + String(row.snapshot.ms_median).padStart(8) + ' ms (' + row.snapshot.replayed_commands + ' cmds)  snapshot ' + Math.round(row.snapshot_bytes / 1024) + ' KiB');
  } finally { rmSync(w.dir, {recursive: true, force: true}); }
}
mkdirSync(dirname(out), {recursive: true});
writeFileSync(out, JSON.stringify({schema: 'nftm-recovery-bench/1', synthetic: true, node: process.version, cpu: cpus()[0] ? cpus()[0].model : 'unknown', cpus: cpus().length,
  method: 'Restart = MarketService constructor over a FileJournal (and a FileSnapshotStore in SNAPSHOT mode). One warm-up per mode and size, then ' + runs + ' counted restarts. Warm file system cache. Each restart checks that the recovered state hash equals the hash before the restart.',
  workload: 'Demo seed, then PLACE_ORDER/CANCEL_ORDER pairs on AST-000003; one checkpoint after 90 % of the lines.', rows}, null, 2) + '\n');
console.log('wrote ' + out);
