// Crash, restart and journal-replay recovery. The first test kills a real server process with
// SIGKILL while requests are in flight; the others damage the journal or its storage on purpose.
// Each check is about safety: nothing acknowledged is lost, nothing is applied twice, nothing
// damaged is accepted, and the recovered state satisfies every invariant.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync, appendFileSync, readdirSync, existsSync, statSync, openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync} from 'node:fs';
import {tmpdir, hostname} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal} from '../../packages/market-core/journal.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {TENANTS, seedSandbox, actorOf} from '../../apps/market-api/sandbox-config.mjs';
import {fixtures} from '../helpers.mjs';

const MAIN = fileURLToPath(new URL('../../apps/market-api/main.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'nftm-recovery-'));
const buyer = actorOf('u-buyer-food');
let keyN = 0;
const order = (market, price = '14.20', quantity = '1') => market.execute(buyer, {type: 'PLACE_ORDER', payload: {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', price, quantity}, idempotency_key: 'rec-key-' + String(++keyN).padStart(6, '0')});
const open = (dir, io) => {
  const journal = new FileJournal(dir, io ? {io} : {});
  try { return {journal, market: new MarketService({tenants: TENANTS, journal})}; } catch (error) { journal.close(); throw error; }   // as main.mjs does
};
/** Everything a restart must reproduce exactly, including the audit chain head. */
const digest = market => hashObject(JSON.parse(JSON.stringify({b: [...market.s.ledger.balances], o: [...market.s.orders], s: [...market.s.settlements], t: [...market.s.trades], a: [...market.s.assets],
  i: [...market.s.idempotency.keys()], audit: market.s.audit.head, c: market.s.counters}, (k, v) => typeof v === 'bigint' ? v.toString() : v)));
const healthy = market => { const inv = market.invariants(); assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); assert.equal(inv.checks.journal_audit_aligned, true); };
function seeded() { const dir = tmp(), {journal, market} = open(dir); seedSandbox(market, {level: 'demo', fixtures}); return {dir, journal, market}; }

// ------------------------------------------------------------------ real process, SIGKILL under load
function startServer(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, '--port', '0', '--data-dir', dir, '--seed', 'demo'], {stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('server start timeout: ' + out + err)); }, 20000);
    child.stdout.on('data', d => { out += d; const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(out); if (m) { clearTimeout(timer); resolve({child, port: Number(m[1]), out: () => out}); } });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', code => { clearTimeout(timer); reject(new Error('server exited ' + code + ': ' + out + err)); });
  });
}
function request(port, method, path, body, {token, key} = {}) {
  return new Promise(resolve => {
    const text = body === undefined ? null : JSON.stringify(body);
    const headers = Object.assign({host: '127.0.0.1:' + port}, text ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(text)} : {}, token ? {authorization: 'Bearer ' + token} : {}, key ? {'idempotency-key': key} : {});
    const r = http.request({host: '127.0.0.1', port, method, path, headers, agent: false}, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {} resolve({status: res.statusCode, json}); });
      res.on('error', error => resolve({status: 0, error: error.code || String(error)}));
    });
    r.on('error', error => resolve({status: 0, error: error.code || String(error)}));
    if (text) r.write(text);
    r.end();
  });
}
const exited = child => new Promise(r => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });

test('SIGKILL during concurrent orders: restart replays, keeps every acknowledged order, never applies a retried request twice', async t => {
  const dir = tmp();
  const summary = [];
  for (let cycle = 0; cycle < 2; cycle++) {
    const srv = await startServer(dir);
    const login = async u => (await request(srv.port, 'POST', '/api/v1/session/demo-login', {user_id: u})).json.token;
    const tokens = {food: await login('u-buyer-food'), trade: await login('u-buyer-trade')};
    const ordersOf = async who => (await request(srv.port, 'GET', '/api/v1/portfolio', undefined, {token: tokens[who]})).json.orders;
    const before = {food: (await ordersOf('food')).length, trade: (await ordersOf('trade')).length};
    const reqs = Array.from({length: 160}, (_, i) => ({who: i % 2 ? 'trade' : 'food', key: 'crash-c' + cycle + '-' + String(i).padStart(4, '0'),
      body: {asset_id: i % 3 ? 'AST-000001' : 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: (i % 3 ? 14.2 + (i % 7) / 100 : 11.4 + (i % 5) / 100).toFixed(2), quantity: String(1 + (i % 2))}}));
    let answered = 0;
    const pending = reqs.map(q => request(srv.port, 'POST', '/api/v1/orders', q.body, {token: tokens[q.who], key: q.key}).then(res => { if (res.status) answered++; if (answered === 50) srv.child.kill('SIGKILL'); return res; }));
    const results = await Promise.all(pending);
    await exited(srv.child);
    assert.ok(existsSync(join(dir, 'journal.lock')), 'a killed writer leaves its lock behind');
    const acked = reqs.filter((q, i) => results[i].status === 200), unknown = reqs.filter((q, i) => results[i].status === 0), refused = reqs.filter((q, i) => results[i].status >= 400);
    assert.ok(acked.length >= 50 && unknown.length > 0, 'the kill happened while requests were in flight: ' + acked.length + '/' + unknown.length);

    const again = await startServer(dir);
    assert.match(again.out(), /Recovered a stale journal lock left by pid/);
    const tokens2 = {food: (await request(again.port, 'POST', '/api/v1/session/demo-login', {user_id: 'u-buyer-food'})).json.token, trade: (await request(again.port, 'POST', '/api/v1/session/demo-login', {user_id: 'u-buyer-trade'})).json.token};
    const admin = (await request(again.port, 'POST', '/api/v1/session/demo-login', {user_id: 'u-admin'})).json.token;
    const ackedOrderIds = new Set(acked.map(q => results[reqs.indexOf(q)].json.result.order.order_id));
    const after = {food: (await request(again.port, 'GET', '/api/v1/portfolio', undefined, {token: tokens2.food})).json.orders, trade: (await request(again.port, 'GET', '/api/v1/portfolio', undefined, {token: tokens2.trade})).json.orders};
    const present = new Set([...after.food, ...after.trade].map(o => o.order_id));
    for (const id of ackedOrderIds) assert.ok(present.has(id), 'acknowledged order lost: ' + id);
    // Retry every acknowledged and every unanswered request with its original key.
    let replayed = 0, executedNow = 0;
    for (const q of acked.concat(unknown)) {
      const res = await request(again.port, 'POST', '/api/v1/orders', q.body, {token: tokens2[q.who], key: q.key});
      if (acked.includes(q)) {
        assert.equal(res.status, 200); assert.equal(res.json.result.idempotent_replay, true);
        assert.equal(res.json.result.order.order_id, results[reqs.indexOf(q)].json.result.order.order_id);
      } else if (res.status === 200) { if (res.json.result.idempotent_replay) replayed++; else executedNow++; }
    }
    const final = {food: (await request(again.port, 'GET', '/api/v1/portfolio', undefined, {token: tokens2.food})).json.orders.length, trade: (await request(again.port, 'GET', '/api/v1/portfolio', undefined, {token: tokens2.trade})).json.orders.length};
    const accepted = acked.length + replayed + executedNow;
    assert.equal(final.food + final.trade - before.food - before.trade, accepted, 'one order per accepted idempotency key, none twice');
    const inv = (await request(again.port, 'GET', '/api/v1/admin/invariants', undefined, {token: admin})).json;
    assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); assert.equal(inv.checks.journal_audit_aligned, true);
    assert.equal((await request(again.port, 'GET', '/api/v1/health')).json.status, 'ok');
    summary.push({cycle, acked: acked.length, refused: refused.length, unanswered: unknown.length, unanswered_already_journaled: replayed, unanswered_executed_on_retry: executedNow});
    again.child.kill('SIGTERM');                                    // graceful stop releases the lock
    await exited(again.child);
    assert.ok(!existsSync(join(dir, 'journal.lock')), 'graceful stop releases the lock');
  }
  t.diagnostic('sigkill cycles: ' + JSON.stringify(summary));
});

test('damaged journal: a torn final line is quarantined; any other damage refuses to start', () => {
  const {dir, journal, market} = seeded();
  order(market); order(market, '13.00', '2');
  const good = digest(market), path = join(dir, 'journal.jsonl'), size = statSync(path).size;
  journal.close();
  // Torn tail: an append that never returned (no newline). Bytes kept aside, state identical, writes continue.
  const torn = '{"seq":999,"previous_hash":"abc","at":17';
  appendFileSync(path, torn);
  const r1 = open(dir);
  assert.equal(r1.journal.status().recovery.torn_tail.bytes, Buffer.byteLength(torn));
  assert.equal(readFileSync(join(dir, r1.journal.status().recovery.torn_tail.quarantined_to), 'utf8'), torn);
  assert.equal(statSync(path).size, size);
  assert.equal(digest(r1.market), good);
  order(r1.market); healthy(r1.market);
  r1.journal.close();
  // A complete line with a newline is not a torn write: refuse to start, change nothing.
  const lines = readFileSync(path, 'utf8');
  appendFileSync(path, '{"seq":1000}\n');
  assert.throws(() => open(dir), {code: 'JOURNAL_CHAIN_BROKEN:' + (lines.split('\n').length)});
  writeFileSync(path, lines);
  // A changed byte inside a committed line: refuse, whichever line it is.
  const recs = lines.split('\n');
  recs[5] = recs[5].replace('"at":', '"at":1');
  writeFileSync(path, recs.join('\n'));
  assert.throws(() => open(dir), error => /^JOURNAL_(CHAIN_BROKEN|CORRUPT_LINE):6$/.test(error.code));
  recs[5] = lines.split('\n')[5]; recs.splice(7, 1);                  // a deleted line breaks the chain after it
  writeFileSync(path, recs.join('\n'));
  assert.throws(() => open(dir), {code: 'JOURNAL_CHAIN_BROKEN:8'});
  writeFileSync(path, lines);
  const r2 = open(dir); healthy(r2.market); r2.journal.close();
  // The same refusal through the real entry point: non-zero exit, clear reason.
  writeFileSync(path, recs.join('\n'));
  const p = spawnSync(process.execPath, [MAIN, '--port', '0', '--data-dir', dir], {encoding: 'utf8', timeout: 20000});
  assert.equal(p.status, 1); assert.match(p.stderr, /did not start: JOURNAL_CHAIN_BROKEN:8/);
});

test('lock: a dead writer\'s lock is taken over; a live, foreign or unreadable holder is refused; a lost lock stops writes', () => {
  const {dir, journal, market} = seeded();
  journal.close();
  const lock = join(dir, 'journal.lock');
  const dead = spawnSync(process.execPath, ['-e', 'process.pid'], {encoding: 'utf8'}).pid;        // has exited
  writeFileSync(lock, JSON.stringify({pid: dead, host: hostname()}));
  const r1 = open(dir);
  assert.equal(r1.journal.status().recovery.stale_lock.pid, dead);
  assert.ok(readdirSync(dir).some(f => f.startsWith('journal.lock.stale-' + dead + '-')), 'the stale lock is kept for inspection');
  assert.throws(() => new FileJournal(dir), {code: 'JOURNAL_LOCKED_BY_ANOTHER_PROCESS'}, 'live holder (this process)');
  r1.journal.close();
  writeFileSync(lock, JSON.stringify({pid: dead, host: 'another-host.example'}));
  assert.throws(() => new FileJournal(dir), {code: 'JOURNAL_LOCKED_BY_ANOTHER_PROCESS'}, 'a lock from another host is never presumed dead');
  writeFileSync(lock, 'garbage');
  assert.throws(() => new FileJournal(dir), {code: 'JOURNAL_LOCKED_BY_ANOTHER_PROCESS'});
  writeFileSync(lock, JSON.stringify({pid: dead, host: hostname()}));
  const r2 = open(dir), before = digest(r2.market);
  writeFileSync(lock, JSON.stringify({pid: 1, host: hostname(), token: 'someone-else'}));           // lock replaced under us
  assert.throws(() => order(r2.market), {code: 'JOURNAL_UNAVAILABLE'});
  assert.equal(r2.journal.status().failed.reason, 'JOURNAL_LOCK_LOST');
  assert.equal(digest(r2.market), before, 'the refused command left no trace in memory');
  assert.throws(() => order(r2.market), {code: 'JOURNAL_UNAVAILABLE'}, 'fail-stop: every later write is refused');
  assert.ok(r2.market.listAssets().length > 0, 'reads keep working');
  r2.journal.close();
  assert.ok(existsSync(lock), 'close never removes a lock it does not own');
});

test('append failures: partial write, failed fsync and a foreign writer are rolled back and stop writes; restart reproduces the last acknowledged state', () => {
  const real = {openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync};
  const cases = [
    ['partial write then EIO', {writeSync: (fd, b, o, l) => { real.writeSync(fd, b, o, Math.floor(l / 2)); throw Object.assign(new Error('EIO'), {code: 'EIO'}); }}, 'JOURNAL_WRITE_FAILED'],
    ['full write, fsync fails', {fsyncSync: () => { throw Object.assign(new Error('EIO'), {code: 'EIO'}); }}, 'JOURNAL_WRITE_FAILED'],
    ['partial write and the undo also fails', {writeSync: (fd, b, o, l) => { real.writeSync(fd, b, o, Math.floor(l / 2)); throw Object.assign(new Error('ENOSPC'), {code: 'ENOSPC'}); }, ftruncateSync: () => { throw Object.assign(new Error('EIO'), {code: 'EIO'}); }}, 'JOURNAL_WRITE_FAILED_UNTRUNCATED']
  ];
  for (const [label, faults, reason] of cases) {
    const {dir, journal} = seeded();
    journal.close();
    let armed = false;
    const io = Object.assign({}, real, Object.fromEntries(Object.entries(faults).map(([k, f]) => [k, (...a) => armed ? f(...a) : real[k](...a)])));
    const r = open(dir, io);
    order(r.market);
    const ack = digest(r.market), size = statSync(join(dir, 'journal.jsonl')).size;
    armed = true;
    assert.throws(() => order(r.market, '14.20', '2'), {code: 'JOURNAL_UNAVAILABLE'}, label);
    assert.equal(r.journal.status().failed.reason, reason, label);
    assert.equal(digest(r.market), ack, label + ': memory rolled back to the last acknowledged command');
    healthy(r.market);
    if (reason === 'JOURNAL_WRITE_FAILED') assert.equal(statSync(join(dir, 'journal.jsonl')).size, size, label + ': file truncated back');
    armed = false;
    assert.throws(() => order(r.market), {code: 'JOURNAL_UNAVAILABLE'}, label + ': fail-stop until restart');
    r.journal.close();
    const back = open(dir);                                          // a torn remainder, if any, is quarantined here
    assert.equal(digest(back.market), ack, label + ': restart reproduces the acknowledged state');
    if (reason === 'JOURNAL_WRITE_FAILED_UNTRUNCATED') assert.ok(back.journal.status().recovery.torn_tail);
    order(back.market); healthy(back.market);
    back.journal.close();
  }
  // Another writer appended behind our back: stop without touching its bytes.
  const {dir, journal, market} = seeded();
  appendFileSync(join(dir, 'journal.jsonl'), 'x');
  assert.throws(() => order(market), {code: 'JOURNAL_UNAVAILABLE'});
  assert.equal(journal.status().failed.reason, 'JOURNAL_CHANGED_BY_ANOTHER_WRITER');
  assert.ok(readFileSync(join(dir, 'journal.jsonl'), 'utf8').endsWith('x'));
  journal.close();
});

test('replay is deterministic and fails closed when configuration that shaped past results changes', () => {
  const {dir, journal, market} = seeded();
  for (let i = 0; i < 5; i++) order(market, '14.20', String(1 + i));
  const d = digest(market);
  journal.close();
  const r = open(dir); assert.equal(digest(r.market), d); healthy(r.market); r.journal.close();
  const j = new FileJournal(dir);
  assert.throws(() => new MarketService({tenants: TENANTS, journal: j, config: {buyer_fee_bps: 31}}), error => /^JOURNAL_REPLAY_DIVERGED:\d+$/.test(error.code));
  j.close();
});
