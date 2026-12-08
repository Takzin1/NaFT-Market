// P83 fault tolerance: snapshots bound to journaled checkpoints, fallback on every kind of bad snapshot,
// and the property that matters most for the market: a stopped asset never becomes tradable by a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MarketService, CHECKPOINT_ACTOR} from '../../packages/market-core/market-service.mjs';
import {FileJournal, MemoryJournal, JOURNAL_GENESIS} from '../../packages/market-core/journal.mjs';
import {FileSnapshotStore, MemorySnapshotStore, encodeState, decodeState, stateHash} from '../../packages/market-core/snapshot.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, actorOf, RELAY_ACTOR} from '../../apps/market-api/sandbox-config.mjs';
import {toNodeDeltaEvent} from '../../adapters/naft-core/node-delta.mjs';

const fixtures = loadNaftFixtures();
const START = Date.parse('2026-12-01T01:00:00Z');
let seq = 0;
const key = p => p + '-' + String(++seq).padStart(8, '0');
const scenario = id => fixtures.nodeDelta.scenarios.find(s => s.scenario_id === id);
// Event sequence numbers are per market: a gap would (correctly) put the market on the safe side.
const relay = (m, id) => { m.eventSeq = (m.eventSeq || 0) + 1; return m.execute(RELAY_ACTOR, {type: 'INGEST_NODE_DELTA_EVENT', payload: {body: toNodeDeltaEvent(scenario(id), {sequence: m.eventSeq})}, idempotency_key: key('relay')}); };
const ex = (m, user, type, payload) => m.execute(actorOf(user), {type, payload, idempotency_key: key(type.toLowerCase())});
const status = (m, id) => m.s.assets.get(id).market_status;

/** A market on disk with two checkpoints and commands after each, including stops, a follow-up and trades. */
function build() {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-snap-')), clock = {now: START};
  const open = (snapshots = new FileSnapshotStore(join(dir, 'snapshots'))) => new MarketService({tenants: TENANTS, journal: new FileJournal(dir), clock: () => clock.now, snapshots});
  let m = open();
  seedSandbox(m, {level: 'demo', fixtures, keyPrefix: 'snapseed'});
  clock.now += 1000;
  relay(m, 'S01-withdraw');                                           // AST-000001 stops
  const first = m.checkpoint();
  clock.now += 1000;
  relay(m, 'S02-metadata');                                           // follow-up, no stop
  ex(m, 'u-buyer-food', 'PLACE_ORDER', {asset_id: 'AST-000003', side: 'BUY', currency: 'SIM-JPYC', price: '2800', quantity: '2'});
  relay(m, 'S06-field-area');                                          // AST-000002 stops
  const second = m.checkpoint();
  clock.now += 1000;
  ex(m, 'u-buyer-trade', 'PLACE_ORDER', {asset_id: 'AST-000003', side: 'BUY', currency: 'SIM-JPYC', price: '2800', quantity: '1.5'});
  const expected = {hash: stateHash(m.s), records: m.journal.count};
  m.journal.close();
  return {dir, open, first, second, expected, clock, close: () => rmSync(dir, {recursive: true, force: true})};
}
const reopen = (w, snapshots) => { const m = w.open(snapshots); try { return {hash: stateHash(m.s), recovery: m.recovery, a1: status(m, 'AST-000001'), a2: status(m, 'AST-000002'), inv: m.invariants().ok, m}; } finally { m.journal.close(); } };

test('snapshot: restoring the newest snapshot and replaying the tail gives exactly the full-replay state', () => {
  const w = build();
  try {
    const snap = reopen(w), full = reopen(w, null);
    assert.equal(snap.recovery.mode, 'SNAPSHOT');
    assert.equal(snap.recovery.snapshot_seq, w.second.journal_seq);
    assert.equal(snap.recovery.replayed, w.expected.records - w.second.journal_seq);
    assert.ok(snap.recovery.replayed < w.expected.records / 4, 'only the tail is replayed');
    assert.equal(full.recovery.mode, 'FULL_REPLAY');
    assert.equal(snap.hash, w.expected.hash);
    assert.equal(full.hash, w.expected.hash);
    assert.deepEqual([snap.a1, snap.a2, snap.inv], ['SUSPENDED', 'SUSPENDED', true]);
    // Generations: a third and fourth checkpoint leave the newest three files.
    const m = w.open();
    m.checkpoint(); m.checkpoint();
    m.journal.close();
    assert.equal(readdirSync(join(w.dir, 'snapshots')).filter(f => f.endsWith('.json')).length, 3);
  } finally { w.close(); }
});

test('fault injection: a snapshot edited to make a stopped asset tradable is refused even with a recomputed hash', () => {
  const w = build();
  try {
    const store = join(w.dir, 'snapshots'), file = join(store, readdirSync(store).filter(f => f.endsWith('.json')).sort().pop());
    const snap = JSON.parse(readFileSync(file, 'utf8'));
    const text = JSON.stringify(snap.state);
    assert.ok(text.includes('"market_status":"SUSPENDED"'));
    snap.state = JSON.parse(text.split('"market_status":"SUSPENDED"').join('"market_status":"LISTABLE"'));
    snap.state_hash = hashObject(snap.state);                          // the attacker re-hashes the edited content
    writeFileSync(file, JSON.stringify(snap));
    const r = reopen(w);
    assert.deepEqual(r.recovery.refused.map(x => x.code), ['SNAPSHOT_NOT_CHECKPOINTED'], 'the journaled checkpoint hash does not match');
    assert.equal(r.recovery.snapshot_seq, w.first.journal_seq, 'the older snapshot is used');
    assert.equal(r.hash, w.expected.hash);
    assert.deepEqual([r.a1, r.a2], ['SUSPENDED', 'SUSPENDED'], 'the stopped assets stay stopped after the restart');
  } finally { w.close(); }
});

test('fault injection: unreadable, re-hashed-but-unedited, stale-fork and ahead-of-journal snapshots all fall back safely', () => {
  const w = build();
  try {
    const store = join(w.dir, 'snapshots'), files = readdirSync(store).filter(f => f.endsWith('.json')).sort();
    // 1. The newest file is cut short (a crash outside the rename protocol, or disk damage).
    const newest = join(store, files[1]), good = readFileSync(newest, 'utf8');
    writeFileSync(newest, good.slice(0, Math.floor(good.length / 2)));
    let r = reopen(w);
    assert.deepEqual(r.recovery.refused, [{snapshot: files[1], code: 'SNAPSHOT_UNREADABLE'}]);
    assert.equal(r.hash, w.expected.hash);
    // 2. One bit of state changed but the hash left alone.
    const snap = JSON.parse(good); snap.state.counters.order += 1;
    writeFileSync(newest, JSON.stringify(snap));
    assert.deepEqual(reopen(w).recovery.refused.map(x => x.code), ['SNAPSHOT_HASH_MISMATCH']);
    // 3. Both files broken: full replay, same state.
    const olderGood = readFileSync(join(store, files[0]), 'utf8');
    writeFileSync(join(store, files[0]), '{');
    r = reopen(w);
    assert.equal(r.recovery.mode, 'FULL_REPLAY');
    assert.deepEqual(r.recovery.refused.map(x => x.code), ['SNAPSHOT_HASH_MISMATCH', 'SNAPSHOT_UNREADABLE']);
    assert.deepEqual([r.hash, r.a1], [w.expected.hash, 'SUSPENDED']);
    writeFileSync(newest, good); writeFileSync(join(store, files[0]), olderGood);
    // 4. A snapshot from another history (a different journal with the same length up to that point) is stale.
    const other = build();
    try {
      const otherFiles = readdirSync(join(other.dir, 'snapshots')).filter(f => f.endsWith('.json')).sort();
      const forked = JSON.parse(readFileSync(join(other.dir, 'snapshots', otherFiles[1]), 'utf8'));
      assert.equal(forked.journal_seq, w.second.journal_seq, 'same position in a different history');
      writeFileSync(newest, JSON.stringify(forked));
      assert.deepEqual(reopen(w).recovery.refused.map(x => x.code), ['SNAPSHOT_JOURNAL_MISMATCH'], 'the other market used other idempotency keys, so its journal differs');
    } finally { other.close(); }
    // 5. A snapshot that claims a position the journal has not reached (e.g. the journal lost its tail).
    const ahead = JSON.parse(good); ahead.journal_seq = w.expected.records + 5;
    writeFileSync(join(store, 'snapshot-' + String(ahead.journal_seq).padStart(12, '0') + '.json'), JSON.stringify(ahead));
    r = reopen(w);
    assert.equal(r.recovery.refused[0].code, 'SNAPSHOT_AHEAD_OF_JOURNAL');
    assert.equal(r.recovery.mode, 'SNAPSHOT');
    assert.equal(r.hash, w.expected.hash);
  } finally { w.close(); }
});

test('fault injection: storage that returns different content between the check and the use is caught by the tail replay', () => {
  const w = build();
  try {
    const disk = new FileSnapshotStore(join(w.dir, 'snapshots'));
    const newest = disk.list()[0], real = disk.read(newest);
    const swapped = JSON.parse(JSON.stringify(real.state).split('"market_status":"SUSPENDED"').join('"market_status":"LISTABLE"'));
    let reads = 0;
    // The first read of .state (the hash check) sees the real content; the second (the decode) sees the edit.
    const flaky = {list: () => disk.list(), read: name => name !== newest ? disk.read(name)
      : Object.defineProperty(Object.assign({}, real, {state: null}), 'state', {get() { return reads++ === 0 ? real.state : swapped; }})};
    const r = reopen(w, flaky);
    assert.equal(r.recovery.refused.length, 1);
    assert.match(r.recovery.refused[0].code, /^SNAPSHOT_TAIL_/);
    assert.equal(r.hash, w.expected.hash, 'fell back to the older snapshot and replayed to the same state');
    assert.equal(r.a1, 'SUSPENDED');
  } finally { w.close(); }
});

test('checkpoint command: only the process can record one, the hash is re-checked on every replay, and a rewritten journal is caught', () => {
  const journal = new MemoryJournal(), m = new MarketService({tenants: TENANTS, journal, clock: () => START});
  seedSandbox(m, {level: 'base', fixtures, keyPrefix: 'cpseed'});
  const wrong = '0'.repeat(64);
  assert.throws(() => m.execute(CHECKPOINT_ACTOR, {type: 'RECORD_CHECKPOINT', payload: {state_hash: wrong, after_seq: journal.count}, idempotency_key: 'checkpoint-wrong-1'}), /CHECKPOINT_STATE_MISMATCH/);
  assert.throws(() => m.execute(actorOf('u-admin'), {type: 'RECORD_CHECKPOINT', payload: {state_hash: wrong, after_seq: 1}, idempotency_key: 'checkpoint-admin-1'}), /ROLE_BLOCKED/);
  assert.throws(() => m.execute({user_id: 'u-admin', tenant_id: 'SYSTEM', roles: ['SYSTEM_CHECKPOINT']}, {type: 'RECORD_CHECKPOINT', payload: {state_hash: wrong, after_seq: 1}, idempotency_key: 'checkpoint-fake-1'}), /UNAUTHENTICATED/);
  const cp = m.checkpoint();
  assert.equal(cp.snapshot, null, 'no store: the snapshot is returned, not written');
  assert.equal(cp.snapshot_value.state_hash, cp.state_hash);
  assert.equal(stateHash(decodeState(JSON.parse(JSON.stringify(cp.snapshot_value.state)))), cp.state_hash);
  // Replay of the untouched journal passes every checkpoint.
  const again = new MarketService({tenants: TENANTS, journal: Object.assign(new MemoryJournal(), {records: journal.read(), count: journal.count, head: journal.head})});
  assert.equal(stateHash(again.s), stateHash(m.s));
  // Someone rewrites the checkpoint line and rebuilds the whole chain after it: replay re-checks the hash and stops.
  const records = journal.read().map(r => structuredClone(r));
  const i = records.findIndex(r => r.command.type === 'RECORD_CHECKPOINT' && !r.rejected);
  records[i].command.payload.state_hash = 'f'.repeat(64);
  let head = JOURNAL_GENESIS;
  for (const r of records) { delete r.line_hash; r.previous_hash = head; r.line_hash = hashObject(r); head = r.line_hash; }
  assert.throws(() => new MarketService({tenants: TENANTS, journal: Object.assign(new MemoryJournal(), {records, count: records.length, head})}), /JOURNAL_REPLAY_DIVERGED/);
});

test('encoding: lossless for the shapes in the state; refuses shapes it cannot restore faithfully', () => {
  const nul = Object.create(null); nul.k = 1n;
  const value = {m: new Map([['a', {x: 1n, y: undefined}], ['b', Object.freeze({z: Object.freeze([1, 2])})]]), s: new Set(['p']), nul, arr: [1, 'two', null], deep: {e: -0.5}};
  const back = decodeState(JSON.parse(JSON.stringify(encodeState(value))));
  assert.equal(back.m.get('a').x, 1n);
  assert.ok('y' in back.m.get('a') && back.m.get('a').y === undefined);
  assert.ok(Object.isFrozen(back.m.get('b')) && Object.isFrozen(back.m.get('b').z));
  assert.ok(back.s instanceof Set && back.s.has('p'));
  assert.equal(Object.getPrototypeOf(back.nul), null);
  assert.equal(stateHash(back), stateHash(value));
  const shared = {v: 1};
  assert.throws(() => encodeState({a: shared, b: shared}), /SNAPSHOT_SHARED_REFERENCE/, 'a mutable object reachable twice');
  const frozen = Object.freeze({v: 1});
  assert.doesNotThrow(() => encodeState({a: frozen, b: frozen}), 'a deeply frozen object may be shared');
  assert.throws(() => encodeState({d: new Date(0)}), /SNAPSHOT_UNSUPPORTED_VALUE/);
  assert.throws(() => encodeState({n: NaN}), /SNAPSHOT_UNSUPPORTED_VALUE/);
  assert.throws(() => encodeState({$m: 1}), /SNAPSHOT_UNSUPPORTED_VALUE/);
  assert.throws(() => encodeState({f: () => 1}), /SNAPSHOT_UNSUPPORTED_VALUE/);
  // The demo market's whole state round-trips.
  const m = new MarketService({tenants: TENANTS, journal: new MemoryJournal(), clock: () => START});
  seedSandbox(m, {level: 'demo', fixtures, keyPrefix: 'encseed'});
  assert.equal(stateHash(decodeState(JSON.parse(JSON.stringify(encodeState(m.s))))), stateHash(m.s));
  // Audit entries are frozen copies: a returned result cannot reach into the recorded log.
  const r = m.execute(actorOf('u-admin'), {type: 'SET_SETTLEMENT_FAILURE', payload: {currency: 'SIM-USDC', count: 0}, idempotency_key: 'enc-audit-0001'});
  const last = m.s.audit.entries.at(-1);
  assert.ok(Object.isFrozen(last) && Object.isFrozen(last.payload));
  if (r.audit_summary && typeof r.audit_summary === 'object') { r.audit_summary.changed = true; assert.ok(!('changed' in (last.payload.summary || {}))); }
  assert.equal(m.s.audit.verify().status, 'VALID');
});
