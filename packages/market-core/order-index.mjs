const live = order => order.status === 'OPEN' || order.status === 'PARTIALLY_FILLED';

export function buildOrderIndexes(orders) {
  const indexes = {listings: new Map(), byAsset: new Map(), byTenant: new Map(), liveListings: new Map()};
  for (const order of orders.values()) indexOrder(indexes, order);
  return indexes;
}

export function indexOrder(indexes, order, tx) {
  const put = (map, key, value) => tx ? tx.put(map, key, value) : map.set(key, value);
  const add = (index, key) => {
    let bucket = index.get(key);
    if (!bucket) {
      bucket = new Map();
      put(index, key, bucket);
    }
    put(bucket, order.order_id, order.seq);
  };
  add(indexes.byTenant, order.tenant);
  if (live(order)) {
    add(indexes.byAsset, order.asset_id);
    if (order.listing_id) put(indexes.liveListings, order.listing_id, order.order_id);
  }
  if (order.listing_id) put(indexes.listings, order.listing_id, order.order_id);
}

export function unindexClosedOrder(indexes, order, tx) {
  const bucket = indexes.byAsset.get(order.asset_id);
  if (bucket) tx.delete(bucket, order.order_id);
  if (order.listing_id) tx.delete(indexes.liveListings, order.listing_id);
}

export function orderedIds(bucket) {
  return bucket ? [...bucket.keys()].sort((a, b) => bucket.get(a) - bucket.get(b)) : [];
}
