/**
 * Limit order book with price-time priority, one book per (asset, settlement currency).
 *
 * Environmental assets are not fungible across lots: every asset has its own book and
 * nothing aggregates different methodologies, regions, vintages or rights terms.
 * Partial fills happen only on lots explicitly registered as divisible; an indivisible
 * lot fills all-or-none against an opposite order of exactly the same quantity.
 *
 * The planner is pure: it reads the book and returns fills. The market service applies
 * them inside one transaction together with reservations, ledger postings and audit.
 */
export function bookKey(assetId, currencyCode) { return assetId + '|' + currencyCode; }
export function newBook(assetId, currencyCode) { return {asset_id: assetId, currency: currencyCode, bids: [], asks: []}; }

/** Comparator position: bids by price desc then seq asc; asks by price asc then seq asc. */
function before(side, a, b) {
  if (a.price !== b.price) return side === 'BUY' ? a.price > b.price : a.price < b.price;
  return a.seq < b.seq;
}
export function insertionIndex(list, side, entry) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (before(side, list[mid], entry)) lo = mid + 1; else hi = mid; }
  return lo;
}
export function sideList(book, side) { return side === 'BUY' ? book.bids : book.asks; }

/**
 * @param incoming {side, price: BigInt, remaining: BigInt, tenant}
 * @param book     resting entries {order_id, price, seq}
 * @param getOrder order_id -> {remaining: BigInt, tenant}
 * @param divisible whether partial fills are allowed for this asset
 * @returns {fills:[{maker_order_id, quantity, price}], remaining, self_trade_prevented}
 */
export function planMatch(incoming, book, getOrder, divisible) {
  const opposite = incoming.side === 'BUY' ? book.asks : book.bids, fills = [];
  let remaining = incoming.remaining, selfTrade = false;
  for (const entry of opposite) {
    if (remaining === 0n) break;
    const crosses = incoming.side === 'BUY' ? entry.price <= incoming.price : entry.price >= incoming.price;
    if (!crosses) break;
    const maker = getOrder(entry.order_id);
    if (maker.tenant === incoming.tenant) { selfTrade = true; break; }   // cancel-newest self-trade prevention
    let quantity;
    if (divisible) quantity = remaining < maker.remaining ? remaining : maker.remaining;
    else if (remaining === maker.remaining) quantity = remaining;
    else continue;                                                         // all-or-none lot: skip a size mismatch, keep priority order
    fills.push({maker_order_id: entry.order_id, quantity, price: entry.price});
    remaining -= quantity;
  }
  return {fills, remaining, self_trade_prevented: selfTrade};
}
