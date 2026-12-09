// Evidence revocation and other asset-level changes racing fills and settlements.
// Every scenario checks the full invariant set (ledger, reservations, DvP clearing, books, fees,
// retirements, journal/audit alignment) at each step, not only the final state.
import test from 'node:test';
import assert from 'node:assert/strict';
import {newMarket, A, fixtures, codeOf, successorOf} from '../helpers.mjs';
import {DEFAULT_SANDBOX_FEEDS} from '../../adapters/fx/assumption-fx.mjs';
import {ACCOUNTS} from '../../packages/ledger-engine/ledger.mjs';

const pkg = i => fixtures.bundle.packages[i];
const REASON = 'Risk review in the synthetic sandbox: decision recorded for the test.';
const ok = market => { const inv = market.invariants(); assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); };
const buy = (ex, actor, asset, price, quantity, currency = 'SIM-USDC') => ex(actor, 'PLACE_ORDER', {asset_id: asset, side: 'BUY', currency, price, quantity});
const openRequest = (market, assetId) => [...market.s.reverifications.values()].find(r => r.asset_id === assetId && r.status === 'OPEN');

/** A trade on AST-000001 whose settlement failed once and is waiting for a retry, then NaFT revokes the evidence. */
function heldAfterRevocation() {
  const m = newMarket();
  m.ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const trade = buy(m.ex, A.buyer, 'AST-000001', '14.20', '5').trades[0];
  assert.equal(m.market.s.settlements.get(trade.settlement_id).status, 'FAILED_RETRYABLE');
  ok(m.market);
  const evt = m.ingest(m.event(1));                                          // EVIDENCE_REVOKED for claim 1 → AST-000001
  assert.deepEqual(evt.affected_assets, ['AST-000001']);
  assert.deepEqual(evt.held_settlements, [trade.settlement_id]);
  return Object.assign(m, {trade});
}

test('revocation while a settlement waits for retry: held with both legs in clearing; no retry, no release, no new fill', () => {
  const {market, ex, trade} = heldAfterRevocation();
  const st = market.s.settlements.get(trade.settlement_id);
  assert.equal(st.status, 'ON_HOLD');
  assert.equal(market.s.ledger.balance(ACCOUNTS.clearing(st.settlement_id), 'SIM-USDC'), st.buyer_pays);
  assert.equal(market.s.ledger.balance(ACCOUNTS.clearing(st.settlement_id), 'ASSET:AST-000001'), st.quantity);
  ok(market);
  assert.equal(codeOf(() => ex(A.buyer, 'RETRY_SETTLEMENT', {settlement_id: st.settlement_id})), 'SETTLEMENT_NOT_RETRYABLE');
  assert.equal(codeOf(() => ex(A.admin, 'RETRY_SETTLEMENT', {settlement_id: st.settlement_id})), 'SETTLEMENT_NOT_RETRYABLE');
  assert.equal(codeOf(() => ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action: 'RELEASE', reason: REASON})), 'ASSET_STILL_SUSPENDED');
  assert.equal(codeOf(() => ex(A.buyer, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action: 'UNWIND', reason: REASON})), 'ROLE_BLOCKED');
  assert.equal(codeOf(() => buy(ex, A.buyer2, 'AST-000001', '20', '1')), 'ASSET_NOT_TRADABLE');
  assert.equal(market.heldSettlements().map(s => s.settlement_id).join(), st.settlement_id);
  ok(market);
});

test('held settlement unwound: both legs return, the trade record stays, fees are not charged', () => {
  const {market, ex, trade} = heldAfterRevocation();
  const funds = () => market.s.ledger.balance(ACCOUNTS.available('T-FOOD'), 'SIM-USDC'), units = () => market.s.ledger.balance(ACCOUNTS.available('T-FARM'), 'ASSET:AST-000001');
  const [fundsBefore, unitsBefore, tradeBefore] = [funds(), units(), JSON.stringify(market.s.trades.get(trade.trade_id), (k, v) => typeof v === 'bigint' ? String(v) : v)];
  const st = market.s.settlements.get(trade.settlement_id);
  ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action: 'UNWIND', reason: REASON});
  assert.equal(market.s.settlements.get(st.settlement_id).status, 'UNWOUND');
  assert.equal(funds() - fundsBefore, st.buyer_pays, 'buyer receives the full payment leg including the fee');
  assert.equal(units() - unitsBefore, st.quantity, 'seller receives the delivery leg');
  assert.equal(market.s.ledger.balance(ACCOUNTS.fees, 'SIM-USDC'), 0n);
  assert.equal(JSON.stringify(market.s.trades.get(trade.trade_id), (k, v) => typeof v === 'bigint' ? String(v) : v), tradeBefore);
  assert.equal(codeOf(() => ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action: 'UNWIND', reason: REASON})), 'SETTLEMENT_NOT_ON_HOLD');
  ok(market);
});

test('held settlement released only after the successor is verified and a human resumes the asset', () => {
  const {market, ex, trade, importPackage} = heldAfterRevocation();
  const st = market.s.settlements.get(trade.settlement_id), rv = openRequest(market, 'AST-000001');
  assert.equal(codeOf(() => ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv.request_id, decision: 'RESUME', reason: REASON})), 'REVERIFICATION_PRECONDITIONS_UNMET');
  importPackage(successorOf(pkg(0).claim_id, 'NAFT-SYNTHETIC@1').envelope);
  ok(market);
  ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: rv.request_id, decision: 'RESUME', reason: REASON});
  assert.equal(market.s.assets.get('AST-000001').market_status, 'LISTABLE');
  assert.equal(market.s.settlements.get(st.settlement_id).status, 'ON_HOLD', 'resuming the asset does not settle held trades by itself');
  ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action: 'RELEASE', reason: REASON});
  assert.equal(market.s.settlements.get(st.settlement_id).status, 'SETTLED');
  assert.equal(market.s.ledger.balance(ACCOUNTS.fees, 'SIM-USDC'), st.fees);
  ok(market);
});

test('revocation with partially filled and resting orders: all cancelled, every reservation released exactly', () => {
  const {market, ex, ingest, event} = newMarket();
  buy(ex, A.buyer, 'AST-000001', '14.20', '5');                                   // seller's 60-lot ask becomes partially filled
  const bid = buy(ex, A.buyer2, 'AST-000001', '13.00', '7').order;                 // resting bid
  const quote = ex(A.buyer2, 'REQUEST_QUOTE', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', quantity: '3'});
  const ask = [...market.s.orders.values()].find(o => o.asset_id === 'AST-000001' && o.side === 'SELL');
  assert.equal(ask.status, 'PARTIALLY_FILLED');
  ok(market);
  const wallet2 = market.s.ledger.balance(ACCOUNTS.available('T-TRADE'), 'SIM-USDC'), reserved2 = market.s.ledger.balance(ACCOUNTS.reserved('T-TRADE'), 'SIM-USDC');
  const evt = ingest(event(1));
  assert.deepEqual(evt.cancelled_orders.sort(), [ask.order_id, bid.order_id].sort());
  for (const id of [ask.order_id, bid.order_id]) {
    const o = market.s.orders.get(id);
    assert.equal(o.status, 'CANCELLED'); assert.match(o.cancel_reason, /^ASSET_SUSPENDED:/); assert.equal(o.spent, o.reserved);
  }
  assert.equal(market.s.orders.get(ask.order_id).trade_ids.length, 1, 'fill history of the partially filled order is kept');
  assert.equal(market.s.ledger.balance(ACCOUNTS.reserved('T-TRADE'), 'SIM-USDC'), 0n);
  assert.equal(market.s.ledger.balance(ACCOUNTS.available('T-TRADE'), 'SIM-USDC') - wallet2, reserved2);
  assert.equal(market.s.ledger.balance(ACCOUNTS.reserved('T-FARM'), 'ASSET:AST-000001'), 0n);
  // A quote taken before the revocation cannot be used to trade after it, and the refusal reserves nothing.
  assert.equal(codeOf(() => ex(A.buyer2, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', price: '14.20', quantity: '3', quote_id: quote.quote_id})), 'ASSET_NOT_TRADABLE');
  assert.equal(market.s.ledger.balance(ACCOUNTS.reserved('T-TRADE'), 'SIM-USDC'), 0n);
  // Unaffected assets keep trading.
  assert.equal(buy(ex, A.buyer2, 'AST-000004', '11.40', '2').trades.length, 1);
  ok(market);
});

test('a retry cannot complete delivery after asset conditions lapse without any event (rights confirmation expired)', () => {
  const {market, ex, clock} = newMarket();
  ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const st0 = buy(ex, A.buyer, 'AST-000001', '14.20', '4').trades[0];
  clock.now = market.s.assets.get('AST-000001').rights_expires_at_ms + 1;          // mock rights confirmation lapses
  ex(A.admin, 'SET_FX', DEFAULT_SANDBOX_FEEDS.fx);                                 // fresh feeds, so pricing is not the reason
  for (const peg of DEFAULT_SANDBOX_FEEDS.pegs) ex(A.admin, 'SET_PEG', peg);
  ex(A.buyer, 'RETRY_SETTLEMENT', {settlement_id: st0.settlement_id});
  const st = market.s.settlements.get(st0.settlement_id);
  assert.equal(st.status, 'ON_HOLD', 'before the P81 audit fix this retry settled');
  assert.match(st.attempts[st.attempts.length - 1].reason, /^ASSET_NOT_SETTLEABLE:.*RIGHTS_CONFIRMATION_EXPIRED/);
  assert.ok([...market.s.alerts.values()].some(a => a.kind === 'SETTLEMENT_HELD' && a.settlement_id === st.settlement_id));
  ok(market);
  assert.equal(market.heldSettlements()[0].release_allowed, true);
  ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action: 'RELEASE', reason: REASON});
  assert.equal(market.s.settlements.get(st.settlement_id).status, 'ON_HOLD', 'released into the same check: still held while rights are expired');
  ex(A.seller, 'RECONFIRM_RIGHTS', {asset_id: 'AST-000001'});
  ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action: 'RELEASE', reason: REASON});
  assert.equal(market.s.settlements.get(st.settlement_id).status, 'SETTLED');
  ok(market);
});

test('randomised interleaving of orders, settlement failures, asset events, resumes and unwinds keeps every invariant', t => {
  const {market, ex, clock} = newMarket();
  let s = 0x2f6e2b1, n = 0, seq = 0;
  const rnd = k => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 16) % k; };
  const pick = list => list[rnd(list.length)];
  const traders = [A.buyer, A.buyer2, A.seller];
  const assets = [['AST-000001', 'SIM-USDC', 1420, 0], ['AST-000003', 'SIM-JPYC', 2800, 1], ['AST-000004', 'SIM-USDC', 1140, 0], ['AST-000005', 'SIM-JPYC', 3100, 0]];
  const counts = {ops: 0, refused: 0, trades: 0, events: 0, held: 0, unwound: 0, released: 0, resumed: 0};
  const settledBefore = () => new Set([...market.s.settlements.values()].filter(x => x.status === 'SETTLED').map(x => x.settlement_id));
  for (let i = 0; i < 700; i++) {
    clock.now += 1000;
    const listable = new Set([...market.s.assets.values()].filter(a => a.market_status === 'LISTABLE').map(a => a.asset_id)), settled = settledBefore();
    const r = rnd(100);
    try {
      if (r < 40) {
        const [id, cur, cents, dec] = pick(assets), side = pick(['BUY', 'SELL']), off = side === 'BUY' ? rnd(150) - 30 : 30 - rnd(150);   // biased to cross often
        const price = cur === 'SIM-USDC' ? ((cents + off) / 100).toFixed(2) : String(cents + off);
        const res = ex(pick(traders), 'PLACE_ORDER', {asset_id: id, side, currency: cur, price, quantity: dec ? (1 + rnd(30)) / 10 + '' : String(1 + rnd(4))});
        for (const t of res.trades) { assert.ok(listable.has(t.asset_id), 'fill on a stopped asset ' + t.asset_id); counts.trades++; }
      } else if (r < 50) {
        const actor = pick(traders), live = [...market.s.orders.values()].filter(o => o.tenant === actor.tenant_id && (o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED'));
        if (live.length) ex(actor, 'CANCEL_ORDER', {order_id: pick(live).order_id});
      } else if (r < 57) ex(A.admin, 'SET_SETTLEMENT_FAILURE', {currency: pick(['SIM-USDC', 'SIM-JPYC']), count: rnd(3)});
      else if (r < 64) {
        const failed = [...market.s.settlements.values()].filter(x => x.status === 'FAILED_RETRYABLE');
        if (failed.length) ex(A.admin, 'RETRY_SETTLEMENT', {settlement_id: pick(failed).settlement_id});
      } else if (r < 68) {
        const [id] = pick(assets), type = pick(['OWNERSHIP_VERIFICATION_EXPIRED', 'REGISTRY_STATUS_CHANGED']);
        const subject = type === 'REGISTRY_STATUS_CHANGED' ? {asset_ids: [id], new_registry_status: pick(['MOCK_CANCELLED', 'MOCK_ISSUED'])} : {asset_ids: [id]};
        ex(A.relay, 'INGEST_IMPACT_EVENT', {body: {event_id: 'prop-' + (++n), source: 'naft-core:prop-test', sequence: ++seq, type, reason: 'randomised interleaving', subject}});
        counts.events++;
      } else if (r < 80) {
        const [id] = pick(assets), rv = openRequest(market, id);
        if (rnd(4)) ex(A.seller, 'RECONFIRM_RIGHTS', {asset_id: id});            // sometimes the resume is tried without it
        if (rv && rv.event_type === 'REGISTRY_STATUS_CHANGED' && market.s.assets.get(id).registry_issuance_status !== 'MOCK_ISSUED') {
          ex(A.relay, 'INGEST_IMPACT_EVENT', {body: {event_id: 'prop-' + (++n), source: 'naft-core:prop-test', sequence: ++seq, type: 'REGISTRY_STATUS_CHANGED', reason: 'reissue', subject: {asset_ids: [id], new_registry_status: 'MOCK_ISSUED'}}});
        }
        for (const req of [...market.s.reverifications.values()].filter(x => x.asset_id === id && x.status === 'OPEN')) {
          ex(A.risk, 'DECIDE_REVERIFICATION', {request_id: req.request_id, decision: 'RESUME', reason: REASON}); counts.resumed++;
        }
      } else if (r < 88) {
        const held = [...market.s.settlements.values()].filter(x => x.status === 'ON_HOLD');
        if (held.length) {
          const st = pick(held), action = rnd(2) ? 'RELEASE' : 'UNWIND';
          ex(A.risk, 'RESOLVE_HELD_SETTLEMENT', {settlement_id: st.settlement_id, action, reason: REASON});
          counts[action === 'UNWIND' ? 'unwound' : 'released']++;
        }
      } else if (r < 93) {
        const [id, , , dec] = pick(assets);
        ex(pick(traders), 'RETIRE', {asset_id: id, quantity: dec ? '0.5' : '1', beneficiary_note: 'randomised retirement'});
      } else {
        const [id, cur] = pick(assets);
        ex(pick(traders), 'REQUEST_QUOTE', {asset_id: id, side: pick(['BUY', 'SELL']), currency: cur, quantity: '2'});
      }
    } catch (error) {
      if (!error.code || /^INTERNAL|^JOURNAL/.test(error.code)) throw error;      // business refusals are expected; internal errors are not
      counts.refused++;
    }
    counts.ops++;
    for (const st of market.s.settlements.values()) {
      if (st.status === 'SETTLED' && !settled.has(st.settlement_id)) assert.ok(listable.has(st.asset_id) && market.s.assets.get(st.asset_id).market_status === 'LISTABLE', 'delivery on a stopped asset ' + st.settlement_id);
    }
    const inv = market.invariants();
    assert.deepEqual(inv.problems, [], 'after op ' + i);
    assert.equal(inv.ok, true, 'after op ' + i);
  }
  counts.held = [...market.s.settlements.values()].filter(x => x.status === 'ON_HOLD').length;
  // The run must actually exercise the race: fills, events, and both outcomes of held settlements.
  assert.ok(counts.trades > 20 && counts.events > 20 && counts.resumed > 5, JSON.stringify(counts));
  assert.ok(counts.unwound + counts.released > 0 || counts.held > 0, JSON.stringify(counts));
  t.diagnostic('interleaving: ' + JSON.stringify(counts));
});
