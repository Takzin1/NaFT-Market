// Carbon Exchange, Phase II: fixed-price purchase, RFQ and bilateral trade, registry-confirmed retirement,
// the asset profile, the audit export, and the invariants and replay that hold across all of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {newMarket, A, T0, codeOf} from '../helpers.mjs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemorySnapshotStore, stateHash} from '../../packages/market-core/snapshot.mjs';
import {Tx} from '../../packages/market-core/transaction.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {TENANTS} from '../../apps/market-api/sandbox-config.mjs';
import {mockRetirementDecision} from '../../adapters/registry/synthetic-registry.mjs';

const MIN = 60 * 1000;
const units = (m, actor, asset, account = 'available') => m.market.s.ledger.balance('TENANT:' + actor.tenant_id + (account === 'available' ? ':AVAILABLE' : ':RESERVED'), 'ASSET:' + asset);
const ok = m => { const inv = m.market.invariants(); assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); return inv; };
const registry = (m, body) => m.ex(A.relay, 'INGEST_REGISTRY_EVENT', {body});

test('fixed price: a buyer takes part of a listing at its price; DvP settles and the listing keeps the rest', () => {
  const m = newMarket();
  const r = m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '10', expected_price: '14.2'});
  assert.equal(r.venue, 'FIXED_PRICE');
  assert.equal(r.trade.price, '14.2');
  assert.equal(r.trade.settlement_status, 'SETTLED');
  assert.equal(units(m, A.buyer, 'AST-000001'), 10n);
  assert.equal(m.market.listListings({asset_id: 'AST-000001'})[0].remaining, '50');
  const mine = m.market.portfolio(A.buyer).orders.find(o => o.order_id === r.subject);
  assert.equal(mine.venue, 'LISTING');
  assert.equal(mine.status, 'FILLED');
  // The seller's book order keeps no venue field, so order-book results are unchanged.
  assert.equal(m.market.orderView(m.market.orderOfListing('LST-000001')).venue, undefined);
  ok(m);
});

test('fixed price: refusals for a changed price, too much, own listing, partial indivisible lot, unknown listing, halt and funds', () => {
  const m = newMarket();
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '14.1'})), 'LISTING_PRICE_CHANGED');
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '61', expected_price: '14.2'})), 'QUANTITY_EXCEEDS_LISTING');
  assert.equal(codeOf(() => m.ex(A.seller, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '14.2'})), 'SELF_TRADE_PREVENTED');
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000002', quantity: '10', expected_price: '56'})), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY');
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-999999', quantity: '1', expected_price: '1'})), 'LISTING_NOT_AVAILABLE');
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '14.2', extra: 1})), 'INVALID_INPUT:payload.extra:UNKNOWN_FIELD');
  m.ex(A.admin, 'HALT_MARKET', {reason: 'Synthetic halt for the test run'});
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '14.2'})), 'MARKET_HALTED');
  m.ex(A.admin, 'RESUME_MARKET', {reason: 'Synthetic resume for the test run'});
  m.ex(A.buyer2, 'BUY_LISTING', {listing_id: 'LST-000002', quantity: '40', expected_price: '56'});   // the whole indivisible lot
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000002', quantity: '40', expected_price: '56'})), 'LISTING_NOT_AVAILABLE');
  const poor = newMarket();
  // A resting bid with no ask to meet reserves 19 859.4 of the buyer's 20 000 SIM-USDC.
  poor.ex(A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000003', side: 'BUY', currency: 'SIM-USDC', price: '600', quantity: '33'});
  assert.equal(codeOf(() => poor.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '60', expected_price: '14.2'})), 'INSUFFICIENT_FUNDS');
  ok(m); ok(poor);
});

test('fixed price: a stopped asset has no listing to take, and every rejection is audited', () => {
  const m = newMarket();
  m.ingestNode(m.nodeEvent('S01-withdraw'));                                     // AST-000001 stops; its orders are cancelled
  assert.equal(m.market.s.assets.get('AST-000001').market_status, 'SUSPENDED');
  assert.equal(codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '14.2'})), 'LISTING_NOT_AVAILABLE');
  assert.ok(m.market.s.audit.entries.some(e => e.action === 'REJECTED:BUY_LISTING' && e.payload.code === 'LISTING_NOT_AVAILABLE'));
  assert.equal(m.market.listListings({asset_id: 'AST-000001'}).length, 0);
  ok(m);
});

test('order book as an add-on: disabled, BUY limit orders are refused while listings and fixed-price purchase work', () => {
  const m = newMarket({level: 'empty', config: {order_book_enabled: false}});
  const asset = [...m.market.s.assets.keys()][0];
  assert.ok(asset, 'the empty seed registers assets');
  assert.equal(codeOf(() => m.ex(A.buyer, 'PLACE_ORDER', {asset_id: asset, side: 'BUY', currency: 'SIM-USDC', price: '10', quantity: '1'})), 'ORDER_BOOK_DISABLED');
  const sell = m.ex(A.seller, 'PLACE_ORDER', {asset_id: asset, side: 'SELL', currency: 'SIM-USDC', price: '10', quantity: '5'});
  const r = m.ex(A.buyer, 'BUY_LISTING', {listing_id: sell.order.listing_id, quantity: '5', expected_price: '10'});
  assert.equal(r.trade.quantity, '5');
  const status = m.market.marketStatus();
  assert.equal(status.order_book_enabled, false);
  assert.deepEqual(status.trading_forms, ['FIXED_PRICE_LISTING', 'RFQ', 'BILATERAL_RFQ']);
  ok(m);
});

test('RFQ: a firm quote reserves the seller\'s units, acceptance fills at the quoted price, the RFQ closes', () => {
  const m = newMarket();
  const rfq = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '20', expires_in_ms: 60 * MIN, note: 'synthetic test RFQ'}).rfq;
  assert.equal(rfq.mode, 'RFQ');
  const before = units(m, A.seller, 'AST-000001');
  const resp = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '13.5', valid_for_ms: 30 * MIN}).response;
  assert.equal(units(m, A.seller, 'AST-000001'), before - 20n, 'quoted units leave the available balance');
  ok(m);
  const acc = m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '13.5'});
  assert.equal(acc.trade.price, '13.5');
  assert.equal(acc.trade.settlement_status, 'SETTLED');
  assert.equal(acc.venue, 'RFQ');
  assert.equal(units(m, A.buyer, 'AST-000001'), 20n);
  const after = m.market.listRfqs(A.buyer).find(x => x.rfq_id === rfq.rfq_id);
  assert.equal(after.status, 'FILLED');
  assert.equal(after.responses[0].status, 'ACCEPTED');
  assert.equal(codeOf(() => m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '13.5'})), 'RFQ_NOT_OPEN');
  ok(m);
});

test('RFQ: competing quotes stay private to their sellers; accepting one lapses the other and releases its units', () => {
  const m = newMarket();
  m.ex(A.buyer2, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '30', expected_price: '14.2'});   // a second holder
  const rfq = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '10', expires_in_ms: 60 * MIN}).rfq;
  const a = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '13.9', valid_for_ms: 30 * MIN}).response;
  const b = m.ex(A.buyer2, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '13.7', valid_for_ms: 30 * MIN}).response;
  assert.equal(codeOf(() => m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '13.0', valid_for_ms: 30 * MIN})), 'RFQ_RESPONSE_ALREADY_OPEN');
  const sellerSees = m.market.listRfqs(A.seller).find(x => x.rfq_id === rfq.rfq_id);
  assert.deepEqual(sellerSees.responses.map(r => r.response_id), [a.response_id], 'a seller sees only its own quote');
  assert.equal(sellerSees.invited_tenants, null);
  assert.equal(m.market.listRfqs(A.buyer).find(x => x.rfq_id === rfq.rfq_id).responses.length, 2);
  const sellerAvail = units(m, A.seller, 'AST-000001');
  m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: b.response_id, expected_price: '13.7'});
  assert.equal(m.market.s.rfqResponses.get(a.response_id).status, 'LAPSED');
  assert.equal(units(m, A.seller, 'AST-000001'), sellerAvail + 10n, 'the lapsed quote released its units');
  ok(m);
});

test('bilateral trade: one invited counterparty; others cannot see or answer the RFQ', () => {
  const m = newMarket();
  const rfq = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000003', currency: 'SIM-JPYC', quantity: '2.5', expires_in_ms: 60 * MIN, invited_tenants: ['T-FARM']}).rfq;
  assert.equal(rfq.mode, 'BILATERAL');
  assert.equal(m.market.listRfqs(A.buyer2).some(x => x.rfq_id === rfq.rfq_id), false);
  assert.equal(codeOf(() => m.ex(A.buyer2, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '2700', valid_for_ms: 30 * MIN})), 'RFQ_NOT_FOUND');
  const resp = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '2750', valid_for_ms: 30 * MIN}).response;
  const acc = m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '2750'});
  assert.equal(acc.venue, 'BILATERAL');
  assert.equal(acc.trade.quantity, '2.5');
  ok(m);
});

test('RFQ: refusals for self trade, unknown tenant, wrong price, out-of-range TTL, oversized quote and cancel through the book path', () => {
  const m = newMarket();
  assert.equal(codeOf(() => m.ex(A.seller, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '1', expires_in_ms: 60 * MIN, invited_tenants: ['T-FARM']})), 'SELF_TRADE_PREVENTED');
  assert.equal(codeOf(() => m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '1', expires_in_ms: 60 * MIN, invited_tenants: ['T-NOPE']})), 'UNKNOWN_TENANT');
  assert.equal(codeOf(() => m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '1', expires_in_ms: 1000})), 'INVALID_INPUT:payload.expires_in_ms:MINIMUM');
  assert.equal(codeOf(() => m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000002', currency: 'SIM-USDC', quantity: '10', expires_in_ms: 60 * MIN})), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY');
  const own = m.ex(A.seller, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '1', expires_in_ms: 60 * MIN}).rfq;
  assert.equal(codeOf(() => m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: own.rfq_id, price: '10', valid_for_ms: 30 * MIN})), 'SELF_TRADE_PREVENTED');
  // 120 units, 60 rest in the listing: a 61-unit quote would commit units already offered.
  const big = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '61', expires_in_ms: 60 * MIN}).rfq;
  assert.equal(codeOf(() => m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: big.rfq_id, price: '13', valid_for_ms: 30 * MIN})), 'INSUFFICIENT_ASSET_BALANCE');
  const rfq = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '60', expires_in_ms: 60 * MIN}).rfq;
  const resp = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '13', valid_for_ms: 30 * MIN}).response;
  assert.equal(codeOf(() => m.ex(A.seller, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-USDC', price: '15', quantity: '1'})), 'INSUFFICIENT_ASSET_BALANCE');
  assert.equal(codeOf(() => m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '12.99'})), 'RFQ_PRICE_MISMATCH');
  assert.equal(codeOf(() => m.ex(A.buyer2, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '13'})), 'RFQ_RESPONSE_NOT_FOUND');
  const orderId = m.market.s.rfqResponses.get(resp.response_id).order_id;
  assert.equal(codeOf(() => m.ex(A.seller, 'CANCEL_ORDER', {order_id: orderId})), 'RFQ_RESPONSE_USE_WITHDRAW');
  m.ex(A.seller, 'WITHDRAW_RFQ_RESPONSE', {response_id: resp.response_id});
  assert.equal(m.market.s.rfqResponses.get(resp.response_id).status, 'WITHDRAWN');
  assert.equal(codeOf(() => m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '13'})), 'RFQ_RESPONSE_NOT_OPEN');
  m.ex(A.buyer, 'CANCEL_RFQ', {rfq_id: rfq.rfq_id});
  assert.equal(codeOf(() => m.ex(A.buyer, 'CANCEL_RFQ', {rfq_id: rfq.rfq_id})), 'RFQ_NOT_OPEN');
  ok(m);
});

test('RFQ: expiry refuses acceptance and the sweep releases reserved units; a second sweep changes nothing', () => {
  const m = newMarket();
  const rfq = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000003', currency: 'SIM-JPYC', quantity: '5', expires_in_ms: 20 * MIN}).rfq;
  const resp = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '2700', valid_for_ms: 60 * MIN}).response;
  assert.equal(m.market.s.rfqResponses.get(resp.response_id).valid_until_ms, T0 + 20 * MIN, 'a quote never outlives its RFQ');
  const avail = units(m, A.seller, 'AST-000003');
  m.clock.now += 21 * MIN;
  assert.equal(codeOf(() => m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '2700'})), 'RFQ_NOT_OPEN');
  const swept = m.ex(A.admin, 'SWEEP_EXPIRED_RFQS', {});
  assert.deepEqual(swept.closed.rfqs, [rfq.rfq_id]);
  assert.equal(units(m, A.seller, 'AST-000003'), avail + 50n, '5.0 units at one decimal place');
  assert.deepEqual(m.ex(A.admin, 'SWEEP_EXPIRED_RFQS', {}).closed, {rfqs: [], responses: []});
  assert.equal(codeOf(() => m.ex(A.buyer, 'SWEEP_EXPIRED_RFQS', {})), 'ROLE_BLOCKED');
  ok(m);
});

test('version-aware: a stop on the asset lapses its firm quotes, other assets keep trading, the RFQ waits', () => {
  const m = newMarket();
  const r1 = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '5', expires_in_ms: 60 * MIN}).rfq;
  const r3 = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000003', currency: 'SIM-JPYC', quantity: '5', expires_in_ms: 60 * MIN}).rfq;
  const q1 = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: r1.rfq_id, price: '14', valid_for_ms: 30 * MIN}).response;
  const q3 = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: r3.rfq_id, price: '2700', valid_for_ms: 30 * MIN}).response;
  const out = m.ingestNode(m.nodeEvent('S01-withdraw'));                               // AST-000001 only
  assert.ok(out.affected_assets.includes('AST-000001') || m.market.s.assets.get('AST-000001').market_status === 'SUSPENDED');
  assert.equal(m.market.s.rfqResponses.get(q1.response_id).status, 'LAPSED');
  assert.match(m.market.s.rfqResponses.get(q1.response_id).closed_reason, /^ASSET_SUSPENDED:/);
  assert.equal(m.market.s.rfqs.get(r1.rfq_id).status, 'OPEN');
  assert.equal(codeOf(() => m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: q1.response_id, expected_price: '14'})), 'RFQ_RESPONSE_NOT_OPEN');
  assert.equal(codeOf(() => m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: r1.rfq_id, price: '14', valid_for_ms: 30 * MIN})), 'ASSET_NOT_TRADABLE');
  assert.equal(m.market.s.rfqResponses.get(q3.response_id).status, 'OPEN');
  assert.equal(m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: q3.response_id, expected_price: '2700'}).trade.settlement_status, 'SETTLED');
  ok(m);
});

test('version-aware: a firm quote made under an earlier eligibility epoch is refused (fence, white-box)', () => {
  const m = newMarket();
  const rfq = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000003', currency: 'SIM-JPYC', quantity: '5', expires_in_ms: 60 * MIN}).rfq;
  const resp = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '2700', valid_for_ms: 30 * MIN}).response;
  // No command path changes the epoch without also lapsing the quote; this bump bypasses it on purpose
  // to show that acceptance still checks the epoch itself.
  const tx = new Tx(); m.market.bumpEpoch(tx, 'AST-000003', 'ELIGIBILITY', 'TEST_ONLY', m.clock.now); tx.commit();
  assert.equal(codeOf(() => m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '2700'})), 'RFQ_RESPONSE_STALE_EPOCH');
});

test('retirement: units are held until the registry confirms; the market alone never confirms', () => {
  const m = newMarket();
  m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '10', expected_price: '14.2'});
  const req = m.ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: 'AST-000001', quantity: '4', beneficiary_note: 'Synthetic beneficiary', purpose: 'test'}).retirement_request;
  assert.equal(req.status, 'PENDING_REGISTRY');
  assert.equal(units(m, A.buyer, 'AST-000001'), 6n);
  assert.equal(m.market.s.assets.get('AST-000001').retired_quantity, '0', 'a request does not retire anything');
  assert.equal(ok(m).checks.exchange.pending_retirements, 1);
  assert.equal(codeOf(() => m.ex(A.buyer, 'INGEST_REGISTRY_EVENT', {body: mockRetirementDecision(req.request_id, 'CONFIRM')})), 'ROLE_BLOCKED');
  const body = mockRetirementDecision(req.request_id, 'CONFIRM');
  const done = registry(m, body);
  assert.equal(done.retirement_request.status, 'REGISTRY_CONFIRMED');
  assert.equal(done.retirement_request.registry_reference, 'SYN-REG-RET-' + req.request_id);
  assert.equal(m.market.s.assets.get('AST-000001').retired_quantity, '4');
  const view = m.market.portfolio(A.buyer).retirements.find(r => r.request_id === req.request_id);
  assert.equal(view.status, 'MOCK_REGISTRY_CONFIRMED_NOT_REAL_RETIREMENT');
  assert.equal(registry(m, body).status, 'DUPLICATE_EVENT_IGNORED', 'a redelivery is ignored');
  assert.equal(codeOf(() => registry(m, Object.assign({}, body, {registry_reference: 'SYN-REG-OTHER'}))), 'REGISTRY_EVENT_CONFLICT');
  assert.equal(codeOf(() => registry(m, Object.assign({}, body, {event_id: 'SYNREG-RET-OTHER-0001'}))), 'RETIREMENT_REQUEST_NOT_PENDING');
  // Retired units cannot be sold again: the buyer holds 6, and 4 are in RETIRED.
  assert.equal(codeOf(() => m.ex(A.buyer, 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-USDC', price: '15', quantity: '7'})), 'INSUFFICIENT_ASSET_BALANCE');
  ok(m);
});

test('retirement: rejection and cancellation return the units; refusals for balance, stopped asset and unknown event type', () => {
  const m = newMarket();
  m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000004', quantity: '10', expected_price: '11.4'});
  const a = m.ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: 'AST-000004', quantity: '3', beneficiary_note: 'Synthetic beneficiary'}).retirement_request;
  const b = m.ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: 'AST-000004', quantity: '2', beneficiary_note: 'Synthetic beneficiary'}).retirement_request;
  assert.equal(codeOf(() => m.ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: 'AST-000004', quantity: '6', beneficiary_note: 'Synthetic beneficiary'})), 'INSUFFICIENT_ASSET_BALANCE');
  assert.equal(registry(m, mockRetirementDecision(a.request_id, 'REJECT', 'Synthetic rejection')).retirement_request.status, 'REGISTRY_REJECTED');
  m.ex(A.buyer, 'CANCEL_RETIREMENT_REQUEST', {request_id: b.request_id});
  assert.equal(codeOf(() => m.ex(A.buyer2, 'CANCEL_RETIREMENT_REQUEST', {request_id: b.request_id})), 'RETIREMENT_REQUEST_NOT_FOUND');
  assert.equal(units(m, A.buyer, 'AST-000004'), 10n);
  assert.equal(m.market.s.assets.get('AST-000004').retired_quantity, '0');
  assert.equal(codeOf(() => registry(m, {event_id: 'SYNREG-UNKNOWN-0001', type: 'SOMETHING_ELSE'})), 'UNKNOWN_REGISTRY_EVENT_TYPE');
  assert.equal(codeOf(() => registry(m, {event_id: 'SYNREG-RET-MISSING', type: 'RETIREMENT_CONFIRMED', retirement_request_id: 'RRQ-999999', registry_reference: 'SYN-REG-X'})), 'RETIREMENT_REQUEST_NOT_FOUND');
  m.ingestNode(m.nodeEvent('S01-withdraw'));
  m.ex(A.buyer2, 'BUY_LISTING', {listing_id: 'LST-000003', quantity: '1', expected_price: '2800'});
  assert.equal(codeOf(() => m.ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: 'AST-000001', quantity: '1', beneficiary_note: 'Synthetic beneficiary'})), 'RETIREMENT_BLOCKED');
  ok(m);
});

test('asset profile: every attribute names its source; an internal PASS is labelled as not a certification; no balances leak', () => {
  const m = newMarket();
  const p = m.market.assetProfileOf('AST-000001');
  const by = Object.fromEntries(p.attributes.map(r => [r.key, r]));
  assert.equal(p.attributes.length, 20);
  for (const r of p.attributes) assert.ok(Object.prototype.hasOwnProperty.call(p.sources, r.source), r.key + ' has a known source');
  assert.equal(by.internal_evaluation.value, 'RESEARCH_PASS_NOT_CERTIFICATION');
  assert.equal(by.internal_evaluation.source, 'NAFT_INTERNAL_RESEARCH');
  assert.equal(by.verification_status.value, 'NOT_CERTIFIED');
  assert.equal(by.registry_status.source, 'SYNTHETIC_REGISTRY_MOCK');
  assert.equal(by.ownership_status.value, 'HELD_BY_REGISTRANT');
  assert.equal(by.reverification_status.value, 'NONE');
  m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '14.2'});
  assert.equal(Object.fromEntries(m.market.assetProfileOf('AST-000001').attributes.map(r => [r.key, r.value])).ownership_status, 'TRANSFERRED_IN_SANDBOX_LEDGER');
  m.ingestNode(m.nodeEvent('S01-withdraw'));
  const after = Object.fromEntries(m.market.assetProfileOf('AST-000001').attributes.map(r => [r.key, r]));
  assert.equal(after.reverification_status.value, 'SUSPENDED_PENDING_REVIEW');
  assert.equal(after.trading_eligibility.value, 'NOT_ELIGIBLE');
  assert.equal(after.rights_status.value, 'MOCK_RIGHTS_CONFIRMED', 'a stop is an internal measure; the rights row is unchanged');
  const text = JSON.stringify(m.market.assetProfileOf('AST-000001'));
  assert.doesNotMatch(text, /T-FARM|T-FOOD|registrant_holds|available/);
});

test('audit export: the whole chain verifies and matches the journal line count, including rejections', () => {
  const m = newMarket();
  codeOf(() => m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '1'}));
  m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '1', expected_price: '14.2'});
  const exp = m.market.auditExport();
  assert.equal(exp.verification.status, 'VALID');
  assert.equal(exp.exported_entries, exp.journal.records);
  assert.equal(exp.entries[exp.entries.length - 1].action, 'BUY_LISTING');
  assert.ok(exp.entries.some(e => e.action === 'REJECTED:BUY_LISTING'));
});

test('replay: a journal of fixed-price, RFQ and retirement commands rebuilds the same state; a snapshot with RFQ records cut out is refused', () => {
  const m = newMarket();
  m.ex(A.buyer, 'BUY_LISTING', {listing_id: 'LST-000001', quantity: '10', expected_price: '14.2'});
  const rfq = m.ex(A.buyer, 'CREATE_RFQ', {asset_id: 'AST-000003', currency: 'SIM-JPYC', quantity: '1.5', expires_in_ms: 60 * MIN}).rfq;
  const resp = m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: rfq.rfq_id, price: '2700', valid_for_ms: 30 * MIN}).response;
  m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '2700'});
  const open = m.ex(A.buyer2, 'CREATE_RFQ', {asset_id: 'AST-000001', currency: 'SIM-USDC', quantity: '2', expires_in_ms: 60 * MIN}).rfq;
  m.ex(A.seller, 'RESPOND_RFQ', {rfq_id: open.rfq_id, price: '13', valid_for_ms: 30 * MIN});
  const req = m.ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: 'AST-000001', quantity: '2', beneficiary_note: 'Synthetic beneficiary'}).retirement_request;
  registry(m, mockRetirementDecision(req.request_id, 'CONFIRM'));
  m.ex(A.buyer, 'REQUEST_RETIREMENT', {asset_id: 'AST-000001', quantity: '1', beneficiary_note: 'Synthetic beneficiary'});
  codeOf(() => m.ex(A.buyer, 'ACCEPT_RFQ_RESPONSE', {response_id: resp.response_id, expected_price: '2700'}));
  ok(m);
  const replayed = new MarketService({tenants: TENANTS, journal: m.market.journal, clock: () => m.clock.now});
  assert.equal(stateHash(replayed.s), stateHash(m.market.s));
  assert.equal(replayed.invariants().ok, true);
  // Removing the RFQ records from a snapshot (they hold data here) is refused, re-hashed or not; recovery replays in full.
  const cp = m.market.checkpoint(), snapshots = new MemorySnapshotStore();
  const cut = structuredClone(cp.snapshot_value);
  delete cut.state.rfqs;
  snapshots.write(cut);
  const rehashed = structuredClone(cut);
  rehashed.state_hash = hashObject(rehashed.state);
  const store2 = new MemorySnapshotStore();
  store2.write(rehashed);
  const rec = new MarketService({tenants: TENANTS, journal: m.market.journal, clock: () => m.clock.now, snapshots});
  assert.equal(rec.recovery.mode, 'FULL_REPLAY');
  assert.deepEqual(rec.recovery.refused.map(x => x.code), ['SNAPSHOT_HASH_MISMATCH']);
  const rec2 = new MarketService({tenants: TENANTS, journal: m.market.journal, clock: () => m.clock.now, snapshots: store2});
  assert.deepEqual(rec2.recovery.refused.map(x => x.code), ['SNAPSHOT_NOT_CHECKPOINTED']);
  assert.equal(stateHash(rec2.s), stateHash(m.market.s));
  assert.equal(stateHash(rec.s), stateHash(m.market.s));
});
