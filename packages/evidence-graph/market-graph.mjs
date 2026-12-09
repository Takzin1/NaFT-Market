/**
 * Market-side evidence dependency graph (P83-A). Read-only view over MarketService state.
 *
 * Node ids: `naft:<NaFT node id>`, `claim:<id>`, `package:<hash>`, `methodology:<key>`, `asset:<id>`,
 * `order:<id>`, `trade:<id>`, `settlement:<id>`, `run:<id>`, `allocation:<id>`, `payout:<id>`, `retirement:<id>`.
 * Edges point from a dependency to its dependent. The builder reads state; it never mutates it.
 */
import {DependencyGraph} from './graph.mjs';

const LIVE_ORDER = new Set(['OPEN', 'PARTIALLY_FILLED']);
const OPEN_SETTLEMENT = new Set(['PENDING', 'FAILED_RETRYABLE', 'ON_HOLD']);
const UNPAID = new Set(['ACCRUED', 'RELEASABLE', 'FROZEN']);

/** Group market records by asset in one pass each (no per-asset rescans). */
export function indexByAsset(s, assetIds) {
  const want = assetIds ? new Set(assetIds) : null, by = new Map();
  const slot = id => { if (!by.has(id)) by.set(id, {orders: [], trades: [], settlements: [], runs: [], retirements: []}); return by.get(id); };
  for (const o of s.orders.values()) if (!want || want.has(o.asset_id)) slot(o.asset_id).orders.push(o);
  for (const t of s.trades.values()) if (!want || want.has(t.asset_id)) slot(t.asset_id).trades.push(t);
  for (const st of s.settlements.values()) if (!want || want.has(st.asset_id)) slot(st.asset_id).settlements.push(st);
  for (const r of s.retirements.values()) if (!want || want.has(r.asset_id)) slot(r.asset_id).retirements.push(r);
  for (const [assetId, runIds] of s.runIdsByAsset) if (!want || want.has(assetId)) slot(assetId).runs.push(...runIds.map(id => s.runs.get(id)));
  return by;
}

/**
 * Build the graph for the given assets (all when omitted). `naftPaths` maps claim id -> list of
 * NaFT node paths (from a node-delta event), which are attached in front of the claim node.
 */
export function buildMarketGraph(s, {assetIds = null, naftPaths = new Map(), includeClosed = true} = {}) {
  const g = new DependencyGraph(), ids = assetIds || [...s.assets.keys()], by = indexByAsset(s, ids);
  const pkgNode = hash => {
    const r = s.evidence.get(hash);
    if (g.nodes.has('package:' + hash)) return;
    g.addNode({id: 'package:' + hash, type: 'EVIDENCE_PACKAGE', hash, status: r ? r.status : 'MISSING', version: r ? r.methodology_key : null});
    if (!r) return;
    const claim = 'claim:' + r.claim_ids[0];
    if (!g.nodes.has(claim)) g.addNode({id: claim, type: 'CLAIM', status: r.evaluation_status || null});
    g.addEdge(claim, 'package:' + hash, 'derives_from');
    if (r.methodology_key) { const m = 'methodology:' + r.methodology_key; if (!g.nodes.has(m)) g.addNode({id: m, type: 'METHODOLOGY', version: r.methodology_key}); g.addEdge(m, 'package:' + hash, 'governed_by'); }
    if (r.supersedes) { pkgNode(r.supersedes); g.addEdge('package:' + r.supersedes, 'package:' + hash, 'supersedes'); }
  };
  for (const id of ids) {
    const a = s.assets.get(id);
    if (!a) continue;
    const an = 'asset:' + id, epoch = s.epochs ? s.epochs.get(id) : null;
    g.addNode({id: an, type: 'ENVIRONMENTAL_ASSET', status: a.market_status, version: epoch ? epoch.epoch : 0, hash: a.evidence.package_hash, tenant: a.owner_tenant});
    pkgNode(a.evidence.package_hash);
    g.addEdge('package:' + a.evidence.package_hash, an, 'verifies');
    for (const path of naftPaths.get(a.evidence.research_claim_id) || []) {
      let prev = null;
      for (const raw of path) {
        const nid = /^record:/.test(raw) ? 'claim:' + a.evidence.research_claim_id : 'naft:' + raw;
        if (!g.nodes.has(nid)) g.addNode({id: nid, type: nid.startsWith('claim:') ? 'CLAIM' : /^naft:evidence/.test(nid) ? 'EVIDENCE' : /^naft:(field|activity)/.test(nid) ? 'FIELD_REFERENCE' : /^naft:parameter/.test(nid) ? 'PARAMETER' : 'DERIVED', source: 'naft'});
        if (prev && prev !== nid) g.addEdge(prev, nid, 'derives_from');
        prev = nid;
      }
    }
    const rec = by.get(id) || {orders: [], trades: [], settlements: [], runs: [], retirements: []};
    for (const o of rec.orders) {
      if (!includeClosed && !LIVE_ORDER.has(o.status)) continue;
      g.addNode({id: 'order:' + o.order_id, type: 'ORDER', status: o.status, tenant: o.tenant, version: o.asset_epoch === undefined ? null : o.asset_epoch});
      g.addEdge(an, 'order:' + o.order_id, 'references');
    }
    for (const t of rec.trades) {
      g.addNode({id: 'trade:' + t.trade_id, type: 'TRADE', status: 'EXECUTED', hash: t.evidence_package_hash});
      for (const oid of [t.buy_order_id, t.sell_order_id]) if (g.nodes.has('order:' + oid)) g.addEdge('order:' + oid, 'trade:' + t.trade_id, 'derives_from');
      if (!g.dependencies('trade:' + t.trade_id).length) g.addEdge(an, 'trade:' + t.trade_id, 'references');
    }
    for (const st of rec.settlements) {
      if (!includeClosed && !OPEN_SETTLEMENT.has(st.status)) continue;
      g.addNode({id: 'settlement:' + st.settlement_id, type: 'SETTLEMENT', status: st.status, version: st.asset_epoch === undefined ? null : st.asset_epoch});
      g.addEdge(g.nodes.has('trade:' + st.trade_id) ? 'trade:' + st.trade_id : an, 'settlement:' + st.settlement_id, 'settled_by');
    }
    for (const run of rec.runs) {
      g.addNode({id: 'run:' + run.run_id, type: 'DISTRIBUTION', status: run.status, hash: run.output_hash});
      g.addEdge(g.nodes.has('settlement:' + run.settlement_id) ? 'settlement:' + run.settlement_id : an, 'run:' + run.run_id, 'allocated_to');
      for (const aid of run.allocation_ids) {
        const al = s.allocations.get(aid);
        if (!includeClosed && !UNPAID.has(al.status)) continue;
        g.addNode({id: 'allocation:' + aid, type: 'DISTRIBUTION', status: al.status, tenant: al.producer_ref});
        g.addEdge('run:' + run.run_id, 'allocation:' + aid, 'allocated_to');
        if (al.payout_id) {
          const p = s.payouts.get(al.payout_id);
          if (!g.nodes.has('payout:' + p.payout_id)) g.addNode({id: 'payout:' + p.payout_id, type: 'PAYOUT_INSTRUCTION', status: p.status});
          g.addEdge('allocation:' + aid, 'payout:' + p.payout_id, 'allocated_to');
        }
      }
    }
    for (const r of rec.retirements) { g.addNode({id: 'retirement:' + r.retirement_id, type: 'RETIREMENT', status: 'SIMULATED'}); g.addEdge(an, 'retirement:' + r.retirement_id, 'references'); }
  }
  return g;
}

/**
 * Read-only preview of what a stop of `assetId` touches, with one dependency path per object.
 * Used by the Impact Explorer and checked in tests against what suspendAsset actually did.
 */
export function stopPreview(g, assetId) {
  const t = g.traceDependents(['asset:' + assetId]), out = {open_orders: [], open_settlements: [], settled_settlements: [], unpaid_allocations: [], holdable_payouts: [], payouts_in_flight: [], paid_payouts: [], retirements: []};
  for (const id of t.reached) {
    const n = g.nodes.get(id);
    if (!n) continue;
    const ref = id.slice(id.indexOf(':') + 1);
    if (n.type === 'ORDER' && LIVE_ORDER.has(n.status)) out.open_orders.push(ref);
    else if (n.type === 'SETTLEMENT') (n.status === 'PENDING' || n.status === 'FAILED_RETRYABLE' ? out.open_settlements : n.status === 'SETTLED' ? out.settled_settlements : []).push(ref);
    else if (id.startsWith('allocation:') && (n.status === 'ACCRUED' || n.status === 'RELEASABLE')) out.unpaid_allocations.push(ref);
    else if (n.type === 'PAYOUT_INSTRUCTION') (n.status === 'SCHEDULED' || n.status === 'FAILED_RETRYABLE' ? out.holdable_payouts : n.status === 'SENT_AWAITING_ARRIVAL' ? out.payouts_in_flight : n.status === 'PAID' ? out.paid_payouts : []).push(ref);
    else if (n.type === 'RETIREMENT') out.retirements.push(ref);
  }
  for (const k of Object.keys(out)) out[k].sort();
  return {asset_id: assetId, objects: out, pathTo: id => t.pathTo(id)};
}
