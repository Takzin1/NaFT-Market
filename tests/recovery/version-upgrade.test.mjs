// Upgrade compatibility: a journal and a snapshot written by the version before the Carbon Exchange
// Phase II state parts (commit 324482b, fixture in fixtures/pre-cx2-journal) still recover with this
// version. Its RECORD_CHECKPOINT lines carry state hashes computed without those parts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal} from '../../packages/market-core/journal.mjs';
import {FileSnapshotStore, stateHash} from '../../packages/market-core/snapshot.mjs';
import {TENANTS, actorOf} from '../../apps/market-api/sandbox-config.mjs';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pre-cx2-journal');
const clock = () => Date.parse('2026-12-01T02:00:00Z');
function copy() { const d = mkdtempSync(join(tmpdir(), 'nftm-upgrade-')); cpSync(join(FIXTURE, 'journal.jsonl'), join(d, 'journal.jsonl')); cpSync(join(FIXTURE, 'snapshots'), join(d, 'snapshots'), {recursive: true}); return d; }

test('upgrade: an earlier version\'s journal with checkpoints replays in full and every checkpoint still verifies', () => {
  const d = copy();
  try {
    const m = new MarketService({tenants: TENANTS, journal: new FileJournal(d), clock});
    assert.equal(m.recovery.mode, 'FULL_REPLAY');
    assert.equal(m.recovery.replayed, 33);
    assert.equal(m.invariants().ok, true);
    assert.equal(m.s.rfqs.size, 0);
  } finally { rmSync(d, {recursive: true, force: true}); }
});

test('upgrade: an earlier version\'s snapshot is used, its missing later parts decode as empty, and new commands work after it', () => {
  const d = copy();
  try {
    const fromSnap = new MarketService({tenants: TENANTS, journal: new FileJournal(d), clock, snapshots: new FileSnapshotStore(join(d, 'snapshots'))});
    assert.equal(fromSnap.recovery.mode, 'SNAPSHOT');
    assert.deepEqual(fromSnap.recovery.refused, []);
    const rfq = fromSnap.execute(actorOf('u-buyer-food'), {type: 'CREATE_RFQ', payload: {asset_id: 'AST-000003', currency: 'SIM-JPYC', quantity: '2', expires_in_ms: 3600000}, idempotency_key: 'upgrade-rfq-0001'}).rfq;
    fromSnap.execute(actorOf('u-seller-farm'), {type: 'RESPOND_RFQ', payload: {rfq_id: rfq.rfq_id, price: '2700', valid_for_ms: 600000}, idempotency_key: 'upgrade-rsp-0001'});
    const cp = fromSnap.checkpoint();
    assert.ok(cp.snapshot);
    fromSnap.journal.close();
    const again = new MarketService({tenants: TENANTS, journal: new FileJournal(d), clock});    // full replay over old and new checkpoints
    assert.equal(again.recovery.mode, 'FULL_REPLAY');
    assert.equal(stateHash(again.s), stateHash(fromSnap.s));
    assert.equal(again.invariants().ok, true);
  } finally { rmSync(d, {recursive: true, force: true}); }
});
