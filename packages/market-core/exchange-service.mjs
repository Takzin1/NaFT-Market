/**
 * Carbon Exchange, Phase II — trading forms for a market with little liquidity, installed on
 * MarketService.prototype. Every state change still runs inside MarketService.execute (one
 * transaction, audit entry, idempotency record, journal line).
 *
 *   BUY_LISTING            fixed-price purchase of one listing (a resting SELL order) at its price.
 *   CREATE_RFQ ... ACCEPT  request for quote. A seller's answer is a firm quote backed by reserved
 *                          units (an off-book SELL order, venue RFQ), so the same units cannot be sold
 *                          twice. Inviting exactly one seller makes it a bilateral (relative) trade.
 *   REQUEST_RETIREMENT     units move to a per-request pending account; only a registry event
 *                          (INGEST_REGISTRY_EVENT, internal source) confirms or rejects the retirement.
 *
 * Both purchase forms end in MarketService.applyFill: the same DvP clearing, fees, settlement attempt
 * and eligibility checks as the order book. Eligibility is checked when a request is accepted, again
 * right before the fill, and again by every settlement attempt. A quote made under an earlier
 * eligibility epoch is refused, like an expired one.
 */
import {DeadlineIndex} from './deadline-index.mjs';
import {Tx} from './transaction.mjs';
import {fail, ensure} from '../shared/errors.mjs';
import {makeId} from '../shared/ids.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {S} from '../shared/schema.mjs';
import {SETTLEMENT_CURRENCIES, parseAmount, parseScaled, formatAmount, formatScaled} from '../shared/money.mjs';
import {ACCOUNTS} from '../ledger-engine/ledger.mjs';
import {buyReservation} from '../settlement-engine/settlement.mjs';
import {pricingHealth, PRICING_DEFAULTS} from '../pricing-engine/pricing.mjs';
import {assetProfile} from '../market-domain/asset-profile.mjs';

const iso = ms => new Date(ms).toISOString();
const compareId = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
const live = o => o && (o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED');
export const RFQ_LIMITS = Object.freeze({min_ttl_ms: 60 * 1000, max_ttl_ms: 7 * 24 * 3600 * 1000, max_invited: 10});

export function exchangeState() { return {rfqs: new Map(), rfqResponses: new Map(), retirementRequests: new Map(), registryEvents: new Map()}; }
export const EXCHANGE_COUNTERS = Object.freeze({rfq: 0, rfq_response: 0, retirement_request: 0});

export const exchangeMethods = {
  /** Checks shared by every way of buying: market open, asset tradable now, pricing healthy. */
  assertCanTrade(asset, currency, now) {
    ensure(!this.s.market.halted, 'MARKET_HALTED', 409);
    const t = this.tradabilityOf(asset, now);
    if (!t.tradable) fail('ASSET_NOT_TRADABLE', 409, t.reasons);
    const health = pricingHealth(this.s.pricing, currency, now, PRICING_DEFAULTS);
    if (health.status !== 'OK') fail('PRICING_HALTED', 409, health.reasons);
  },
  /** A taker BUY order that never rests in the book: reserve funds, fill against one maker, close. */
  takeAgainst(tx, actor, asset, maker, quantity, venue, now) {
    const price = maker.price, reserved = buyReservation(price, quantity, asset.quantity_decimals, this.config.buyer_fee_bps);
    const id = makeId('order_id', this.next(tx, 'order')), seq = this.next(tx, 'orderSeq');
    try { this.s.ledger.transfer(tx, {at: iso(now), ref: id, memo: 'reserve funds for ' + venue.toLowerCase() + ' purchase', from: ACCOUNTS.available(actor.tenant_id), to: ACCOUNTS.reserved(actor.tenant_id), instrument: maker.currency, amount: reserved}); }
    catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_FUNDS', 409); throw e; }
    this.addOrder(tx, {order_id: id, listing_id: null, asset_id: asset.asset_id, currency: maker.currency, side: 'BUY', price, quantity, remaining: quantity, tenant: actor.tenant_id, user_id: actor.user_id,
      seq, status: 'OPEN', cancel_reason: null, created_at_ms: now, reserved, spent: 0n, cum_notional: 0n, fees_charged: 0n, trade_ids: [], asset_epoch: this.epochOf(asset.asset_id), venue});
    const trade = this.applyFill(tx, asset, id, {maker_order_id: maker.order_id, price, quantity}, now);
    return {order_id: id, trade};
  },

  // ------------------------------------------------------------------ fixed price
  orderOfListing(listingId) {
    const orderId = this.orderIndexes.listings.get(listingId);
    return orderId ? this.s.orders.get(orderId) : null;
  },
  buyListing(tx, actor, p, now) {
    const maker = this.orderOfListing(p.listing_id);
    if (!maker || !live(maker) || (maker.venue || 'BOOK') !== 'BOOK') fail('LISTING_NOT_AVAILABLE', 404);
    ensure(maker.tenant !== actor.tenant_id, 'SELF_TRADE_PREVENTED', 409);
    const asset = this.getAssetOr404(maker.asset_id);
    ensure(parseAmount(p.expected_price, maker.currency) === maker.price, 'LISTING_PRICE_CHANGED', 409);
    const qty = parseScaled(p.quantity, asset.quantity_decimals, 'INVALID_QUANTITY');
    ensure(qty > 0n && qty <= maker.remaining, 'QUANTITY_EXCEEDS_LISTING', 409);
    if (!asset.divisible) ensure(qty === maker.remaining, 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY', 409);
    this.assertCanTrade(asset, maker.currency, now);
    const {order_id, trade} = this.takeAgainst(tx, actor, asset, maker, qty, 'LISTING', now);
    return {subject: order_id, listing_id: p.listing_id, trade, venue: 'FIXED_PRICE', audit_summary: {asset_id: asset.asset_id, listing_id: p.listing_id, quantity: p.quantity}};
  },

  // ------------------------------------------------------------------ request for quote
  createRfq(tx, actor, p, now) {
    const asset = this.getAssetOr404(p.asset_id);
    const qty = parseScaled(p.quantity, asset.quantity_decimals, 'INVALID_QUANTITY');
    ensure(qty > 0n, 'INVALID_QUANTITY', 400);
    if (!asset.divisible) ensure(qty === BigInt(asset.quantity_total) - BigInt(asset.retired_quantity), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY', 409);
    const invited = p.invited_tenants ? [...new Set(p.invited_tenants)].sort() : null;
    if (invited) for (const t of invited) { ensure(this.tenants.has(t), 'UNKNOWN_TENANT', 404); ensure(t !== actor.tenant_id, 'SELF_TRADE_PREVENTED', 409); }
    this.assertCanTrade(asset, p.currency, now);
    const id = makeId('rfq_id', this.next(tx, 'rfq'));
    tx.put(this.s.rfqs, id, {rfq_id: id, asset_id: asset.asset_id, currency: p.currency, quantity: qty, buyer_tenant: actor.tenant_id, buyer_user: actor.user_id,
      invited_tenants: invited, mode: invited && invited.length === 1 ? 'BILATERAL' : 'RFQ', status: 'OPEN', created_at_ms: now, expires_at_ms: now + p.expires_in_ms,
      note: p.note || null, response_ids: [], accepted_response_id: null, closed_at_ms: null, close_reason: null});
    this.rfqExpiry.requests.update(tx, id, now + p.expires_in_ms + 1);
    return {subject: id, rfq: this.rfqView(this.s.rfqs.get(id), actor), audit_summary: {asset_id: asset.asset_id, mode: invited && invited.length === 1 ? 'BILATERAL' : 'RFQ'}};
  },
  respondRfq(tx, actor, p, now) {
    const rfq = this.s.rfqs.get(p.rfq_id);
    if (!rfq || !this.rfqVisibleTo(rfq, actor)) fail('RFQ_NOT_FOUND', 404);
    ensure(rfq.status === 'OPEN' && now <= rfq.expires_at_ms, 'RFQ_NOT_OPEN', 409);
    ensure(rfq.buyer_tenant !== actor.tenant_id, 'SELF_TRADE_PREVENTED', 409);
    ensure(!this.openRfqResponses.byRequest.get(rfq.rfq_id)?.has(actor.tenant_id), 'RFQ_RESPONSE_ALREADY_OPEN', 409);
    const asset = this.s.assets.get(rfq.asset_id), price = parseAmount(p.price, rfq.currency);
    ensure(price > 0n, 'INVALID_PRICE_OR_QUANTITY', 400);
    if (!asset.divisible) ensure(rfq.quantity === BigInt(asset.quantity_total) - BigInt(asset.retired_quantity), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY', 409);
    const validUntil = Math.min(rfq.expires_at_ms, now + p.valid_for_ms);
    this.assertCanTrade(asset, rfq.currency, now);
    if (this.executionVersion === 2) this.assertParticipant({tenant_id: rfq.buyer_tenant, user_id: rfq.buyer_user}, 'TRADE', now);
    // Firm quote: the units leave the seller's available balance now (no double commitment).
    const orderId = makeId('order_id', this.next(tx, 'order')), seq = this.next(tx, 'orderSeq');
    try { this.s.ledger.transfer(tx, {at: iso(now), ref: orderId, memo: 'reserve asset for rfq response', from: ACCOUNTS.available(actor.tenant_id), to: ACCOUNTS.reserved(actor.tenant_id), instrument: 'ASSET:' + asset.asset_id, amount: rfq.quantity}); }
    catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_ASSET_BALANCE', 409); throw e; }
    this.addOrder(tx, {order_id: orderId, listing_id: null, asset_id: asset.asset_id, currency: rfq.currency, side: 'SELL', price, quantity: rfq.quantity, remaining: rfq.quantity,
      tenant: actor.tenant_id, user_id: actor.user_id, seq, status: 'OPEN', cancel_reason: null, created_at_ms: now, reserved: rfq.quantity, spent: 0n, cum_notional: 0n, fees_charged: 0n, trade_ids: [],
      asset_epoch: this.epochOf(asset.asset_id), venue: 'RFQ'});
    const id = makeId('rfq_response_id', this.next(tx, 'rfq_response'));
    tx.put(this.s.rfqResponses, id, {response_id: id, rfq_id: rfq.rfq_id, seller_tenant: actor.tenant_id, seller_user: actor.user_id, price, order_id: orderId, status: 'OPEN',
      created_at_ms: now, valid_until_ms: validUntil, asset_epoch: this.epochOf(asset.asset_id), closed_reason: null});
    this.indexOpenRfqResponse(tx, this.s.rfqResponses.get(id), asset.asset_id);
    tx.update(this.s.rfqs, rfq.rfq_id, {response_ids: rfq.response_ids.concat([id])});
    return {subject: id, response: this.rfqResponseView(this.s.rfqResponses.get(id), actor), audit_summary: {rfq_id: rfq.rfq_id, asset_id: asset.asset_id}};
  },
  /** Close one open response and release its reserved units. */
  closeRfqResponse(tx, responseId, status, reason, now) {
    const r = this.s.rfqResponses.get(responseId);
    if (!r || r.status !== 'OPEN') return;
    this.unindexRfqResponse(tx, r);
    if (live(this.s.orders.get(r.order_id))) this.closeOrder(tx, r.order_id, 'CANCELLED', 'RFQ_' + status, now);
    tx.update(this.s.rfqResponses, responseId, {status, closed_reason: reason, closed_at_ms: now});
  },
  closeRfq(tx, rfqId, status, reason, now, keepResponse = null) {
    const rfq = this.s.rfqs.get(rfqId);
    if (!rfq || rfq.status !== 'OPEN') return;
    this.rfqExpiry.requests.remove(tx, rfqId);
    const active = this.openRfqResponses.byRequest.get(rfqId);
    for (const rid of [...(active?.values() ?? [])].sort(compareId)) {
      if (rid !== keepResponse) this.closeRfqResponse(tx, rid, 'LAPSED', reason, now);
    }
    tx.update(this.s.rfqs, rfqId, {status, closed_at_ms: now, close_reason: reason});
  },
  acceptRfqResponse(tx, actor, p, now) {
    const r = this.s.rfqResponses.get(p.response_id), rfq = r && this.s.rfqs.get(r.rfq_id);
    if (!r || rfq.buyer_tenant !== actor.tenant_id) fail('RFQ_RESPONSE_NOT_FOUND', 404);
    ensure(rfq.status === 'OPEN' && now <= rfq.expires_at_ms, 'RFQ_NOT_OPEN', 409);
    ensure(r.status === 'OPEN', 'RFQ_RESPONSE_NOT_OPEN', 409);
    ensure(now <= r.valid_until_ms, 'RFQ_RESPONSE_EXPIRED', 409);
    const maker = this.s.orders.get(r.order_id);
    ensure(live(maker), 'RFQ_RESPONSE_NOT_OPEN', 409);
    ensure(parseAmount(p.expected_price, rfq.currency) === r.price, 'RFQ_PRICE_MISMATCH', 409);
    // Fence: a firm quote given under an earlier eligibility basis is not honoured.
    ensure(r.asset_epoch === this.epochOf(rfq.asset_id), 'RFQ_RESPONSE_STALE_EPOCH', 409);
    const asset = this.s.assets.get(rfq.asset_id);
    this.assertCanTrade(asset, rfq.currency, now);
    const {order_id, trade} = this.takeAgainst(tx, actor, asset, maker, rfq.quantity, 'RFQ', now);
    this.unindexRfqResponse(tx, r);
    tx.update(this.s.rfqResponses, r.response_id, {status: 'ACCEPTED', closed_at_ms: now, closed_reason: 'ACCEPTED'});
    tx.update(this.s.rfqs, rfq.rfq_id, {accepted_response_id: r.response_id});
    this.closeRfq(tx, rfq.rfq_id, 'FILLED', 'ANOTHER_RESPONSE_ACCEPTED', now, r.response_id);
    return {subject: rfq.rfq_id, rfq_id: rfq.rfq_id, response_id: r.response_id, order_id, trade, venue: rfq.mode, audit_summary: {asset_id: rfq.asset_id, response_id: r.response_id, mode: rfq.mode}};
  },
  indexOpenRfqResponse(tx, response, assetId) {
    this.rfqExpiry.responses.update(tx, response.response_id, response.valid_until_ms + 1);
    for (const [index, group, key] of [
      [this.openRfqResponses.byAsset, assetId, response.response_id],
      [this.openRfqResponses.byRequest, response.rfq_id, response.seller_tenant]
    ]) {
      let groupMap = index.get(group);
      if (!groupMap) {
        groupMap = new Map();
        tx.put(index, group, groupMap);
      }
      tx.put(groupMap, key, response.response_id);
    }
  },
  unindexRfqResponse(tx, response) {
    const request = this.s.rfqs.get(response.rfq_id);
    this.rfqExpiry.responses.remove(tx, response.response_id);
    for (const [index, group, key] of [
      [this.openRfqResponses.byAsset, request.asset_id, response.response_id],
      [this.openRfqResponses.byRequest, request.rfq_id, response.seller_tenant]
    ]) {
      const groupMap = index.get(group);
      tx.delete(groupMap, key);
      if (groupMap.size === 0) tx.delete(index, group);
    }
  },
  rebuildRfqExpiryIndex() {
    this.rfqExpiry = {requests: new DeadlineIndex(), responses: new DeadlineIndex()};
    this.openRfqResponses = {byAsset: new Map(), byRequest: new Map()};
    const tx = new Tx();
    for (const rfq of this.s.rfqs.values()) {
      if (rfq.status === 'OPEN') this.rfqExpiry.requests.update(tx, rfq.rfq_id, rfq.expires_at_ms + 1);
    }
    for (const response of this.s.rfqResponses.values()) {
      if (response.status === 'OPEN') this.indexOpenRfqResponse(tx, response, this.s.rfqs.get(response.rfq_id).asset_id);
    }
    tx.commit();
  },
  hasExpiredRfqs(now) {
    return this.rfqExpiry.requests.due(now) || this.rfqExpiry.responses.due(now);
  },
  /** Phase II treated the deadline itself as valid. Expiry starts at deadline + 1 ms. */
  sweepExpiredRfqs(tx, now) {
    const due = index => index.takeDue(tx, now)
      .sort(compareId);
    const closed = {rfqs: [], responses: []};
    for (const id of due(this.rfqExpiry.requests)) {
      this.closeRfq(tx, id, 'EXPIRED', 'RFQ_EXPIRED', now);
      closed.rfqs.push(id);
    }
    for (const id of due(this.rfqExpiry.responses)) {
      this.closeRfqResponse(tx, id, 'LAPSED', 'RESPONSE_EXPIRED', now);
      closed.responses.push(id);
    }
    return closed;
  },
  /** Called from suspendAsset: responses on a stopped asset lapse (their orders were just cancelled). */
  lapseRfqResponsesForAsset(tx, assetId, reason, now) {
    const active = this.openRfqResponses.byAsset.get(assetId);
    if (!active) return;
    for (const id of [...active.keys()].sort(compareId)) this.closeRfqResponse(tx, id, 'LAPSED', reason, now);
  },
  rfqVisibleTo(rfq, actor) {
    if (this.rfqVisibleStaff(actor) || rfq.buyer_tenant === actor.tenant_id) return true;
    return !rfq.invited_tenants || rfq.invited_tenants.includes(actor.tenant_id);
  },
  rfqView(rfq, actor) {
    const asset = this.s.assets.get(rfq.asset_id), own = rfq.buyer_tenant === actor.tenant_id;
    const responses = rfq.response_ids.map(id => this.s.rfqResponses.get(id)).filter(r => own || r.seller_tenant === actor.tenant_id || this.rfqVisibleStaff(actor)).map(r => this.rfqResponseView(r, actor));
    return {rfq_id: rfq.rfq_id, asset_id: rfq.asset_id, currency: rfq.currency, quantity: formatScaled(rfq.quantity, asset.quantity_decimals), mode: rfq.mode, status: rfq.status,
      created_at: iso(rfq.created_at_ms), expires_at: iso(rfq.expires_at_ms), own, invited_tenants: own || this.rfqVisibleStaff(actor) ? rfq.invited_tenants : null,
      responses, accepted_response_id: rfq.accepted_response_id, close_reason: rfq.close_reason, note: own ? rfq.note : null};
  },
  rfqVisibleStaff(actor) { return actor.roles.includes('MARKET_ADMIN') || actor.roles.includes('RISK_OFFICER'); },
  rfqResponseView(r, actor) {
    const rfq = this.s.rfqs.get(r.rfq_id);
    return {response_id: r.response_id, rfq_id: r.rfq_id, price: formatAmount(r.price, rfq.currency), currency: rfq.currency, status: r.status, valid_until: iso(r.valid_until_ms),
      own: r.seller_tenant === actor.tenant_id, evidence_epoch: r.asset_epoch, closed_reason: r.closed_reason};
  },
  listRfqs(actor) { return [...this.s.rfqs.values()].filter(r => this.rfqVisibleTo(r, actor)).map(r => this.rfqView(r, actor)).reverse(); },

  // ------------------------------------------------------------------ retirement through the registry
  requestRetirement(tx, actor, p, now) {
    const a = this.getAssetOr404(p.asset_id), t = this.tradabilityOf(a, now), blocking = t.reasons.filter(r => r !== 'MARKET_HALTED');
    if (blocking.length) fail('RETIREMENT_BLOCKED', 409, blocking);
    const qty = parseScaled(p.quantity, a.quantity_decimals, 'INVALID_QUANTITY');
    ensure(qty > 0n, 'INVALID_QUANTITY', 400);
    if (!a.divisible) ensure(qty === BigInt(a.quantity_total), 'INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY', 409);
    const id = makeId('retirement_request_id', this.next(tx, 'retirement_request'));
    try { this.s.ledger.transfer(tx, {at: iso(now), ref: id, memo: 'units held for registry retirement', from: ACCOUNTS.available(actor.tenant_id), to: ACCOUNTS.retirementPending(id), instrument: 'ASSET:' + a.asset_id, amount: qty}); }
    catch (e) { if (e.code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_ASSET_BALANCE', 409); throw e; }
    tx.put(this.s.retirementRequests, id, {request_id: id, asset_id: a.asset_id, tenant: actor.tenant_id, user_id: actor.user_id, quantity: qty, beneficiary_note: p.beneficiary_note,
      purpose: p.purpose || null, status: 'PENDING_REGISTRY', created_at_ms: now, history: [{at: iso(now), status: 'PENDING_REGISTRY', by: actor.user_id}]});
    return {subject: id, retirement_request: this.retirementRequestView(this.s.retirementRequests.get(id)), audit_summary: {asset_id: a.asset_id, quantity: p.quantity}};
  },
  closeRetirementRequest(tx, r, status, now, note, extra = {}) {
    if (status === 'REGISTRY_CONFIRMED') {
      const a = this.s.assets.get(r.asset_id), retired = BigInt(a.retired_quantity) + r.quantity, retId = makeId('retirement_id', this.next(tx, 'retirement'));
      this.s.ledger.transfer(tx, {at: iso(now), ref: r.request_id, memo: 'retirement confirmed by registry (mock)', from: ACCOUNTS.retirementPending(r.request_id), to: ACCOUNTS.retired, instrument: 'ASSET:' + a.asset_id, amount: r.quantity});
      tx.update(this.s.assets, a.asset_id, {retired_quantity: retired.toString(), retirement_status: retired === BigInt(a.quantity_total) ? 'RETIRED' : 'PARTIALLY_RETIRED'});
      tx.put(this.s.retirements, retId, {retirement_id: retId, asset_id: a.asset_id, tenant: r.tenant, quantity: r.quantity, beneficiary_note: r.beneficiary_note, at_ms: now,
        request_id: r.request_id, registry_reference: extra.registry_reference});
      extra.retirement_id = retId;
    } else {
      this.s.ledger.transfer(tx, {at: iso(now), ref: r.request_id, memo: 'retirement ' + status.toLowerCase() + ': units returned', from: ACCOUNTS.retirementPending(r.request_id), to: ACCOUNTS.available(r.tenant), instrument: 'ASSET:' + r.asset_id, amount: r.quantity});
    }
    tx.update(this.s.retirementRequests, r.request_id, Object.assign({status, closed_at_ms: now, history: r.history.concat([{at: iso(now), status, note}])}, extra));
  },
  ingestRegistryEvent(tx, actor, p, now) {
    const b = p.body, bodyHash = hashObject(b), known = this.s.registryEvents.get(b.event_id);
    if (known) {
      // Same id, same content: a redelivery. Same id, other content: refused, never applied twice or merged.
      ensure(known.body_hash === bodyHash, 'REGISTRY_EVENT_CONFLICT', 409);
      return {subject: b.event_id, status: 'DUPLICATE_EVENT_IGNORED', audit_summary: {duplicate: true}};
    }
    let outcome;
    if (b.type === 'RETIREMENT_CONFIRMED' || b.type === 'RETIREMENT_REJECTED') {
      const r = this.s.retirementRequests.get(b.retirement_request_id);
      ensure(r, 'RETIREMENT_REQUEST_NOT_FOUND', 404);
      ensure(r.status === 'PENDING_REGISTRY', 'RETIREMENT_REQUEST_NOT_PENDING', 409);
      if (b.type === 'RETIREMENT_CONFIRMED') {
        if (this.executionVersion === 2) this.assertParticipant({user_id: r.user_id, tenant_id: r.tenant}, 'RETIRE', now);
        ensure(typeof b.registry_reference === 'string', 'REGISTRY_REFERENCE_REQUIRED', 400); this.closeRetirementRequest(tx, r, 'REGISTRY_CONFIRMED', now, 'Mock registry confirmation', {registry_reference: b.registry_reference}); }
      else this.closeRetirementRequest(tx, r, 'REGISTRY_REJECTED', now, b.reason || 'Rejected by the registry (mock)');
      outcome = {retirement_request: this.retirementRequestView(this.s.retirementRequests.get(r.request_id))};
    } else outcome = this.applyRegistryStatusEvent?.(tx, b, now) ?? fail('UNKNOWN_REGISTRY_EVENT_TYPE', 400);
    tx.put(this.s.registryEvents, b.event_id, {event_id: b.event_id, type: b.type, body_hash: bodyHash, received_at: iso(now)});
    return Object.assign({subject: b.event_id, status: 'APPLIED', type: b.type}, outcome, {audit_summary: {type: b.type}});
  },
  retirementRequestView(r) {
    const a = this.s.assets.get(r.asset_id);
    return {request_id: r.request_id, asset_id: r.asset_id, quantity: formatScaled(r.quantity, a.quantity_decimals), beneficiary_note: r.beneficiary_note, purpose: r.purpose, status: r.status,
      created_at: iso(r.created_at_ms), closed_at: r.closed_at_ms ? iso(r.closed_at_ms) : null, registry_reference: r.registry_reference || null, retirement_id: r.retirement_id || null,
      registry: 'MOCK_SYNTHETIC_REGISTRY', note: 'Confirmed only by a registry event. In this sandbox the registry is a mock; no real retirement happens.'};
  },
  listRetirementRequests(actor) {
    const staff = this.rfqVisibleStaff(actor);
    return [...this.s.retirementRequests.values()].filter(r => staff || r.tenant === actor.tenant_id).map(r => this.retirementRequestView(r)).reverse();
  },

  // ------------------------------------------------------------------ read-only views
  assetProfileOf(id, now = this.clock()) {
    const a = this.getAssetOr404(id), rec = this.s.evidence.get(a.evidence.package_hash);
    const inst = 'ASSET:' + a.asset_id, total = BigInt(a.quantity_total), registrant = this.s.ledger.balance(ACCOUNTS.available(a.owner_tenant), inst) + this.s.ledger.balance(ACCOUNTS.reserved(a.owner_tenant), inst);
    // Public view: whether units left the registrant, never another tenant's balance.
    const retired = BigInt(a.retired_quantity), settled = [...this.s.settlements.values()].filter(s => s.asset_id === a.asset_id && s.status === 'SETTLED').length;
    return assetProfile(a, {tradability: this.tradabilityOf(a, now),
      evidence: rec ? Object.assign(this.evidenceFor(a), {evaluation_status: rec.evaluation_status, lineage_root: rec.lineage_root}) : null,
      openRequests: [...this.s.reverifications.values()].filter(r => r.asset_id === a.asset_id && r.status === 'OPEN').map(r => ({request_id: r.request_id, follow_up: r.suspending === false})),
      epochs: {eligibility: this.epochOf(a.asset_id), provenance: this.provenanceEpochOf(a.asset_id)},
      ownership: {units_outside_registrant: registrant + retired < total, settled_trades: settled},
      quantityText: {total: formatScaled(total, a.quantity_decimals), retired: formatScaled(retired, a.quantity_decimals)}});
  },
  /** Listings a fixed-price buyer can take (resting SELL orders in the book). */
  listListings({asset_id} = {}) {
    const out = [];
    const ids = asset_id ? this.orderIndexes.byAsset.get(asset_id)?.keys() ?? [] : this.orderIndexes.liveListings.values();
    const candidates = [...ids].map(id => this.s.orders.get(id)).sort((a, b) => a.seq - b.seq);
    for (const o of candidates) {
      if (!o.listing_id) continue;
      const listingId = o.listing_id;
      const a = this.s.assets.get(o.asset_id);
      out.push({listing_id: listingId, asset_id: o.asset_id, title: a.title, currency: o.currency, price: formatAmount(o.price, o.currency), remaining: formatScaled(o.remaining, a.quantity_decimals),
        divisible: a.divisible, seller_display_name: (this.tenants.get(o.tenant) || {}).display_name || null, tradable: this.tradabilityOf(a, this.clock()).tradable});
    }
    return out;
  },
  /** Full hash-chained audit trail as one document (staff). The chain is verified as it is exported. */
  auditExport() {
    const verification = this.s.audit.verify();
    return {schema: 'nftm-audit-export/1', exported_entries: this.s.audit.entries.length, verification, head: this.s.audit.head, genesis_note: 'previous_hash of entry 1 is the genesis hash',
      entries: this.s.audit.entries, journal: {records: this.journal.count, head: this.journal.head}, note: 'Sandbox audit trail. The chain detects partial modification; it is not a signature or an independent witness.'};
  },
  exchangeInvariants(problems) {
    let open = 0;
    for (const r of this.s.rfqResponses.values()) {
      const o = this.s.orders.get(r.order_id);
      if (!o || o.venue !== 'RFQ' || o.side !== 'SELL') { problems.push('RFQ_RESPONSE_ORDER_INVALID:' + r.response_id); continue; }
      if (r.status === 'OPEN') { open++; if (!live(o)) problems.push('RFQ_OPEN_RESPONSE_WITHOUT_LIVE_ORDER:' + r.response_id); }
      else if (live(o)) problems.push('RFQ_CLOSED_RESPONSE_STILL_RESERVES:' + r.response_id);
    }
    const L = this.s.ledger;
    let pending = 0;
    for (const r of this.s.retirementRequests.values()) {
      const bal = L.balance(ACCOUNTS.retirementPending(r.request_id), 'ASSET:' + r.asset_id);
      if (r.status === 'PENDING_REGISTRY') { pending++; if (bal !== r.quantity) problems.push('RETIREMENT_PENDING_MISMATCH:' + r.request_id); }
      else if (bal !== 0n) problems.push('RETIREMENT_CLOSED_STILL_HOLDS:' + r.request_id);
    }
    for (const [k, v] of L.balances) { const account = k.split('|')[0]; if (account.startsWith('RETIREMENT-PENDING:') && v !== 0n && !this.s.retirementRequests.has(account.slice('RETIREMENT-PENDING:'.length))) problems.push('ORPHAN_RETIREMENT_PENDING:' + k); }
    return {open_rfq_responses: open, pending_retirements: pending};
  }
};

const ttl = {type: 'integer', minimum: RFQ_LIMITS.min_ttl_ms, maximum: RFQ_LIMITS.max_ttl_ms};
export const EXCHANGE_COMMANDS = {
  BUY_LISTING: {roles: ['TRADER'], schema: {type: 'object', required: ['listing_id', 'quantity', 'expected_price'], additionalProperties: false,
    properties: {listing_id: S.id('LST'), quantity: S.decimal(3), expected_price: S.decimal(18)}},
    run(tx, actor, p, now) { return this.buyListing(tx, actor, p, now); }},
  CREATE_RFQ: {roles: ['TRADER'], schema: {type: 'object', required: ['asset_id', 'currency', 'quantity', 'expires_in_ms'], additionalProperties: false,
    properties: {asset_id: S.id('AST'), currency: {type: 'string', enum: SETTLEMENT_CURRENCIES}, quantity: S.decimal(3), expires_in_ms: ttl,
      invited_tenants: {type: 'array', minItems: 1, maxItems: RFQ_LIMITS.max_invited, items: {type: 'string', maxLength: 40}}, note: {type: 'string', maxLength: 300}}},
    run(tx, actor, p, now) { return this.createRfq(tx, actor, p, now); }},
  RESPOND_RFQ: {roles: ['TRADER'], schema: {type: 'object', required: ['rfq_id', 'price', 'valid_for_ms'], additionalProperties: false,
    properties: {rfq_id: S.id('RFQ'), price: S.decimal(18), valid_for_ms: ttl}},
    run(tx, actor, p, now) { return this.respondRfq(tx, actor, p, now); }},
  WITHDRAW_RFQ_RESPONSE: {roles: ['TRADER'], schema: {type: 'object', required: ['response_id'], additionalProperties: false, properties: {response_id: S.id('RFR')}},
    run(tx, actor, p, now) {
      const r = this.s.rfqResponses.get(p.response_id);
      if (!r || r.seller_tenant !== actor.tenant_id) fail('RFQ_RESPONSE_NOT_FOUND', 404);
      ensure(r.status === 'OPEN', 'RFQ_RESPONSE_NOT_OPEN', 409);
      this.closeRfqResponse(tx, r.response_id, 'WITHDRAWN', 'SELLER_WITHDREW', now);
      return {subject: r.response_id, response: this.rfqResponseView(this.s.rfqResponses.get(r.response_id), actor)};
    }},
  ACCEPT_RFQ_RESPONSE: {roles: ['TRADER'], schema: {type: 'object', required: ['response_id', 'expected_price'], additionalProperties: false,
    properties: {response_id: S.id('RFR'), expected_price: S.decimal(18)}},
    run(tx, actor, p, now) { return this.acceptRfqResponse(tx, actor, p, now); }},
  CANCEL_RFQ: {roles: ['TRADER'], schema: {type: 'object', required: ['rfq_id'], additionalProperties: false, properties: {rfq_id: S.id('RFQ')}},
    run(tx, actor, p, now) {
      const rfq = this.s.rfqs.get(p.rfq_id);
      if (!rfq || rfq.buyer_tenant !== actor.tenant_id) fail('RFQ_NOT_FOUND', 404);
      ensure(rfq.status === 'OPEN', 'RFQ_NOT_OPEN', 409);
      this.closeRfq(tx, rfq.rfq_id, 'CANCELLED', 'BUYER_CANCELLED', now);
      return {subject: rfq.rfq_id, rfq: this.rfqView(this.s.rfqs.get(rfq.rfq_id), actor)};
    }},
  SWEEP_EXPIRED_RFQS: {roles: ['MARKET_ADMIN'], schema: {type: 'object', additionalProperties: false, properties: {}},
    run(tx, actor, p, now) { const closed = this.sweepExpiredRfqs(tx, now); return {subject: 'rfq-sweep', closed, audit_summary: {rfqs: closed.rfqs.length, responses: closed.responses.length}}; }},
  REQUEST_RETIREMENT: {roles: ['TRADER'], schema: {type: 'object', required: ['asset_id', 'quantity', 'beneficiary_note'], additionalProperties: false,
    properties: {asset_id: S.id('AST'), quantity: S.decimal(3), beneficiary_note: {type: 'string', minLength: 3, maxLength: 200}, purpose: {type: 'string', maxLength: 200}}},
    run(tx, actor, p, now) { return this.requestRetirement(tx, actor, p, now); }},
  CANCEL_RETIREMENT_REQUEST: {roles: ['TRADER'], schema: {type: 'object', required: ['request_id'], additionalProperties: false, properties: {request_id: S.id('RRQ')}},
    run(tx, actor, p, now) {
      const r = this.s.retirementRequests.get(p.request_id);
      if (!r || r.tenant !== actor.tenant_id) fail('RETIREMENT_REQUEST_NOT_FOUND', 404);
      ensure(r.status === 'PENDING_REGISTRY', 'RETIREMENT_REQUEST_NOT_PENDING', 409);
      this.closeRetirementRequest(tx, r, 'CANCELLED', now, 'Cancelled by the requester before registry confirmation');
      return {subject: r.request_id, retirement_request: this.retirementRequestView(this.s.retirementRequests.get(r.request_id))};
    }},
  INGEST_REGISTRY_EVENT: {roles: ['INTERNAL_EVENT_SOURCE'], schema: {type: 'object', required: ['body'], additionalProperties: false, properties: {body: {type: 'object', required: ['event_id', 'type'],
    properties: {event_id: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$'}, type: {type: 'string', maxLength: 60}, retirement_request_id: S.id('RRQ'),
      registry_reference: {type: 'string', pattern: '^SYN-REG-[A-Z0-9-]{1,60}$'}, reason: {type: 'string', maxLength: 500}}, additionalProperties: true}}},
    run(tx, actor, p, now) { return this.ingestRegistryEvent(tx, actor, p, now); }}
};

