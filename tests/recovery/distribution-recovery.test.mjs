// P82 recovery: the distribution state after a crash at any point equals a deterministic replay,
// satisfies every invariant, and never applies a payout twice. Failure points: between any two
// commands (every journal prefix), inside a ledger update, inside the journal append, and a real
// SIGKILL of a process that is running payout commands.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync, mkdirSync, openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal} from '../../packages/market-core/journal.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {TENANTS, seedSandbox, actorOf} from '../../apps/market-api/sandbox-config.mjs';
import {fixtures, A, REASON, T0} from '../helpers.mjs';

const WORKER = fileURLToPath(new URL('./fixtures/distribution-worker.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'nftm-p82-recovery-'));
// Fixed clock (Monday 09:00 JST, before the assumed cutoff) so T+0 payouts are due; replay uses the recorded times anyway.
const open = (dir, io) => { const journal = new FileJournal(dir, io ? {io} : {}); try { return {journal, market: new MarketService({tenants: TENANTS, journal, clock: () => T0})}; } catch (e) { journal.close(); throw e; } };
const digest = market => hashObject(JSON.parse(JSON.stringify({b: [...market.s.ledger.balances], runs: [...market.s.runs], allocations: [...market.s.allocations], payouts: [...market.s.payouts],
  adjustments: [...market.s.adjustments], policies: [...market.s.policies], producers: [...market.s.producers], st: [...market.s.settlements], c: market.s.counters, audit: market.s.audit.head,
  keys: [...market.s.idempotency.keys()]}, (k, v) => typeof v === 'bigint' ? v.toString() : v)));
const healthy = market => { const inv = market.invariants(); assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); };
let k = 0;
const exec = (market, actor, type, payload, key) => market.execute(actor, {type, payload, idempotency_key: key || 'p82-rec-' + String(++k).padStart(6, '0')});

/** A journal with the whole P82 flow: policy, trades, payouts, revocation, recall, resume, holdback, adjustment. */
function buildFlow(market) {
  seedSandbox(market, {level: 'demo', fixtures});
  const refs = ['A', 'B', 'C'].map(x => exec(market, A.coop, 'REGISTER_PRODUCER', {display_name: '合成 生産者 ' + x, account_tenant: 'T-PRD-' + x}).producer.producer_ref);
  const pol = exec(market, A.coop, 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001', 'AST-000003'], deductions: {mrv_cost_bps: 300, coop_fee_bps: 200, holdback_bps: 500},
    shares: [{producer_ref: refs[0], bps: 5000}, {producer_ref: refs[1], bps: 3000}, {producer_ref: refs[2], bps: 2000}], hold_period_days: 0, value_date_rule: 'T0'}).policy;
  exec(market, A.approver, 'APPROVE_DISTRIBUTION_POLICY', {policy_id: pol.policy_id, reason: REASON});
  exec(market, A.seller, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2100', quantity: '30'});
  for (let i = 0; i < 6; i++) exec(market, i % 2 ? A.buyer : A.buyer2, 'PLACE_ORDER', {asset_id: i % 3 ? 'AST-000001' : 'AST-000003', side: 'BUY', currency: 'SIM-JPYC', price: i % 3 ? '2100' : '2800', quantity: '2'});
  exec(market, A.coop, 'PREPARE_PAYOUTS', {});
  const sent = exec(market, A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results;
  exec(market, A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: sent[0].payout_id});
  exec(market, A.relay, 'INGEST_IMPACT_EVENT', {body: {event_id: 'p82-rights-1', source: 'nftm-synthetic-registry', sequence: 1, type: 'OWNERSHIP_VERIFICATION_EXPIRED', reason: 'rights window ended', subject: {asset_ids: ['AST-000001']}}});
  const inFlight = sent.map(r => market.s.payouts.get(r.payout_id)).find(p => p.status === 'SENT_AWAITING_ARRIVAL' && p.asset_id === 'AST-000001');
  if (inFlight) exec(market, A.coop, 'RETURN_PAYOUT', {payout_id: inFlight.payout_id, reason: REASON});
  exec(market, A.seller, 'RECONFIRM_RIGHTS', {asset_id: 'AST-000001'});
  const req = [...market.s.reverifications.values()].find(r => r.status === 'OPEN');
  exec(market, A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'RESUME', reason: REASON});
  const run = [...market.s.runs.values()].find(r => r.status === 'ACTIVE' && r.holdback_state === 'HELD');
  exec(market, A.coop, 'RELEASE_HOLDBACK', {run_id: run.run_id, reason: REASON});
  exec(market, A.coop, 'PREPARE_PAYOUTS', {});
  for (const r of exec(market, A.coop, 'EXECUTE_DUE_PAYOUTS', {}).results) exec(market, A.coop, 'CONFIRM_PAYOUT_ARRIVAL', {payout_id: r.payout_id});
  return refs;
}

test('every crash point between two commands (each journal prefix) replays to a state that satisfies every invariant', () => {
  const dir = tmp(), {journal, market} = open(dir);
  buildFlow(market);
  healthy(market);
  const full = digest(market);
  journal.close();
  const lines = readFileSync(join(dir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean);
  const firstP82 = lines.findIndex(l => /REGISTER_PRODUCER/.test(l));
  assert.ok(firstP82 > 0 && lines.length - firstP82 > 25);
  for (let n = firstP82; n <= lines.length; n++) {
    const d = tmp();
    writeFileSync(join(d, 'journal.jsonl'), lines.slice(0, n).join('\n') + '\n');
    const r = open(d);
    try { healthy(r.market); if (n === lines.length) assert.equal(digest(r.market), full, 'full replay reproduces the state exactly'); }
    finally { r.journal.close(); }
  }
});

test('a fault inside a ledger update rolls the whole payout instruction back; the same key then runs exactly once', () => {
  const dir = tmp(), {journal, market} = open(dir);
  buildFlow(market);
  exec(market, A.seller, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2100', quantity: '3'});
  exec(market, A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPYC', price: '2100', quantity: '3'});
  const before = digest(market), lines = journal.count, post = market.s.ledger.post;
  // PREPARE_PAYOUTS posts several ledger entries (promotion, then one per instruction); fail on the third.
  let calls = 0;
  market.s.ledger.post = function (...args) { if (++calls === 3) throw new Error('SIMULATED_PROCESS_FAULT_DURING_LEDGER_UPDATE'); return post.apply(this, args); };
  assert.throws(() => exec(market, A.coop, 'PREPARE_PAYOUTS', {}, 'p82-fault-ledger-01'), /SIMULATED_PROCESS_FAULT/);
  market.s.ledger.post = post;
  assert.equal(calls, 3);
  assert.equal(digest(market), before, 'the entries already posted by the command were rolled back too');
  assert.equal(journal.count, lines, 'nothing journaled');
  const res = exec(market, A.coop, 'PREPARE_PAYOUTS', {}, 'p82-fault-ledger-01');
  assert.equal(res.created.length, 3);
  assert.equal(exec(market, A.coop, 'PREPARE_PAYOUTS', {}, 'p82-fault-ledger-01').idempotent_replay, true);
  assert.equal(exec(market, A.coop, 'PREPARE_PAYOUTS', {}).created.length, 0, 'nothing is instructed twice');
  healthy(market);
  journal.close();
  const again = open(dir);
  assert.equal(digest(again.market), digest(market));
  again.journal.close();
});

test('a failed journal append stops writes; after restart the payout command runs exactly once', () => {
  const dir = tmp();
  {
    const {journal, market} = open(dir);
    buildFlow(market);
    exec(market, A.seller, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2100', quantity: '3'});
    exec(market, A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPYC', price: '2100', quantity: '3'});
    exec(market, A.coop, 'PREPARE_PAYOUTS', {});
    journal.close();
  }
  const real = {openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync};
  let armed = false;
  const io = Object.assign({}, real, {writeSync: (fd, b, o, l) => { if (armed) { real.writeSync(fd, b, o, Math.floor(l / 2)); throw Object.assign(new Error('EIO'), {code: 'EIO'}); } return real.writeSync(fd, b, o, l); }});
  const {journal, market} = open(dir, io), before = digest(market);
  armed = true;
  assert.throws(() => exec(market, A.coop, 'EXECUTE_DUE_PAYOUTS', {}, 'p82-fault-append-01'), e => e.code === 'JOURNAL_UNAVAILABLE');
  armed = false;
  assert.equal(digest(market), before, 'memory rolled back');
  assert.throws(() => exec(market, A.coop, 'PREPARE_PAYOUTS', {}), e => e.code === 'JOURNAL_UNAVAILABLE', 'write-stopped until restart');
  journal.close();
  const r = open(dir);
  assert.equal(digest(r.market), before, 'the unacknowledged command is not on disk');
  const sentBefore = [...r.market.s.payouts.values()].filter(p => p.executed_at_ms !== null).length;
  const res = exec(r.market, A.coop, 'EXECUTE_DUE_PAYOUTS', {}, 'p82-fault-append-01');
  assert.equal([...r.market.s.payouts.values()].filter(p => p.executed_at_ms !== null).length, sentBefore + res.results.filter(x => x.status !== 'FAILED_RETRYABLE').length);
  healthy(r.market);
  r.journal.close();
});

test('SIGKILL while a process runs trades and payouts: restart replays to a healthy state, and a second restart to the same state', async () => {
  for (const delay of [150, 400, 900]) {
    const dir = tmp();
    mkdirSync(dir, {recursive: true});
    const child = spawn(process.execPath, [WORKER, dir], {stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    await new Promise((resolve, reject) => { const t = setInterval(() => { if (/ready/.test(out)) { clearInterval(t); resolve(); } }, 10); child.on('exit', code => { clearInterval(t); reject(new Error('worker exited ' + code + ' ' + err)); }); });
    await new Promise(r => setTimeout(r, delay));
    child.kill('SIGKILL');
    await new Promise(r => child.exitCode !== null || child.signalCode ? r() : child.once('exit', r));
    const ops = (out.match(/^op /gm) || []).length;
    const first = open(dir);
    healthy(first.market);
    const d1 = digest(first.market), payouts = first.market.s.payouts.size, runs = first.market.s.runs.size;
    first.journal.close();
    const second = open(dir);
    assert.equal(digest(second.market), d1, 'replay is deterministic');
    second.journal.close();
    assert.ok(ops > 0 && runs > 0, 'the kill happened during work (ops ' + ops + ', runs ' + runs + ', payouts ' + payouts + ')');
  }
});
