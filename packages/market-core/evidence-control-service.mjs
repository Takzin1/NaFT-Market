/**
 * P83 — node-level evidence control and evidence epochs inside MarketService.
 *
 * Installed on MarketService.prototype; every state change runs inside MarketService.execute.
 *
 *   INGEST_NODE_DELTA_EVENT (internal event source only)
 *     validate -> Ed25519 signature (required once a key for the purpose is registered) -> dedupe
 *     -> sequence bookkeeping -> pure decision (evidence-control-engine)
 *     -> STOP: the existing suspendAsset path (cancel orders, hold settlements, freeze distributions)
 *     -> FOLLOW_UP: a non-suspending provenance follow-up request
 *     -> CONTINUE: nothing
 *     -> decision record with dependency paths, applied effects and a hash (audit)
 *
 * Evidence epochs (fencing): every asset has an eligibility epoch that changes whenever its
 * eligibility basis changes (suspension, resumption). Quotes, orders, settlements and payout
 * instructions record the epoch they were made under, and the market refuses or holds them when it
 * no longer matches. A separate provenance epoch counts provenance-only relinks; it does not fence.
 */
import {fail, ensure} from '../shared/errors.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {makeId, isId} from '../shared/ids.mjs';
import {sequenceDecision} from '../risk-engine/risk.mjs';
import {validateNodeDeltaEvent, decideNodeDelta, CONTROL_POLICY} from '../evidence-control-engine/control.mjs';
import {buildMarketGraph, stopPreview} from '../evidence-graph/market-graph.mjs';
import {verifySignedBody, prepareKeyRecord, keyView, NODE_DELTA_PURPOSE, PURPOSES} from '../evidence-gateway/signed-transport.mjs';

const iso = ms => new Date(ms).toISOString();
const HISTORY_KEEP = 50;

export function evidenceControlState() { return {epochs: new Map(), controlDecisions: new Map(), signingKeys: new Map()}; }
export const EVIDENCE_CONTROL_COUNTERS = Object.freeze({control_decision: 0});

export const evidenceControlMethods = {
  // ------------------------------------------------------------------ epochs
  epochOf(assetId) { const e = this.s.epochs.get(assetId); return e ? e.epoch : 0; },
  provenanceEpochOf(assetId) { const e = this.s.epochs.get(assetId); return e ? e.provenance_epoch : 0; },
  bumpEpoch(tx, assetId, kind, reason, now) {
    const e = this.s.epochs.get(assetId) || {epoch: 0, provenance_epoch: 0, history: []};
    const next = kind === 'PROVENANCE' ? {epoch: e.epoch, provenance_epoch: e.provenance_epoch + 1} : {epoch: e.epoch + 1, provenance_epoch: e.provenance_epoch};
    tx.put(this.s.epochs, assetId, Object.assign(next, {history: e.history.concat([{at: iso(now), kind, epoch: next.epoch, provenance_epoch: next.provenance_epoch, reason}]).slice(-HISTORY_KEEP)}));
    return next;
  },
  /** Optional fence on a human decision: the decision was taken while looking at `expected` and must still apply. */
  assertEpoch(assetId, expected) {
    if (expected === undefined) return;
    const current = this.epochOf(assetId);
    if (expected !== current) fail('STALE_EVIDENCE_EPOCH', 409, ['expected ' + expected, 'current ' + current]);
  },

  // ------------------------------------------------------------------ node-level events (method D)
  ingestNodeDeltaEvent(tx, actor, p, now) {
    const {evidence_signature: sig, ...body} = validateNodeDeltaEvent(p.body);
    // Once a key is registered for node-delta events, every event must carry a valid signature. An event
    // without one is refused (no downgrade), and so is a signature that cannot be checked.
    const keys = [...this.s.signingKeys.values()], required = keys.some(k => k.purpose === NODE_DELTA_PURPOSE);
    let signature = null;
    if (sig || required) {
      const v = verifySignedBody(sig, body, keys, {purpose: NODE_DELTA_PURPOSE, now});
      if (!v.ok) fail(sig ? v.code : 'EVIDENCE_SIGNATURE_REQUIRED', 401);
      signature = Object.freeze({key_id: v.key_id, body_hash: v.body_hash, signed_at_ms: sig.signed_at_ms});
    }
    const known = this.s.events.get(body.event_id);
    if (known) {
      // Same id with different content is not a duplicate delivery: refuse it. (A re-signed resend is a duplicate.)
      ensure(known.body_hash === undefined || known.body_hash === hashObject(Object.assign({}, body, {sequence: null})), 'EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT', 409);
      return {subject: body.event_id, status: 'DUPLICATE_EVENT_IGNORED', original: known.summary, audit_summary: {duplicate: true}};
    }
    const sourceState = this.s.sources.get(body.source), seq = sequenceDecision(sourceState, body.sequence);
    if (seq.kind === 'REPLAYED_SEQUENCE') fail('EVENT_SEQUENCE_CONFLICT', 409);
    tx.put(this.s.sources, body.source, Object.assign({}, seq.next_state, {last_contact_ms: now, last_event_id: body.event_id}));
    const repo = body.source.replace(/^naft-core:/, '');
    const lookups = {sourceAssets: () => [...this.s.assets.values()].filter(a => a.market_status !== 'DELISTED' && a.evidence.kind === 'NAFT_COMPILER_PACKAGE').flatMap(a => {
      const rec = this.s.evidence.get(a.evidence.package_hash);
      return rec && rec.source_repository === repo ? [{asset_id: a.asset_id, claim_id: a.evidence.research_claim_id, package_hash: a.evidence.package_hash}] : [];
    })};
    const decision = decideNodeDelta(body, {sequenceKind: seq.kind, lookups, policy: CONTROL_POLICY});
    const occurredMs = body.occurred_at && Number.isFinite(Date.parse(body.occurred_at)) ? Date.parse(body.occurred_at) : null;
    const summary = {event_id: body.event_id, type: body.type, method: 'NODE_LEVEL_D', sequence_delivery: seq.kind, safe_mode: decision.safe_mode, affected_assets: [], follow_up_assets: [], continued_assets: [],
      cancelled_orders: [], held_settlements: [], risk_notices: [], reverification_requests: [], frozen_distributions: [], exposure_notices: [], notes: decision.notes.slice()};
    const shim = {event_id: body.event_id, type: body.type, reason: body.reason, source: body.source, subject: {}};
    // Read-only previews before anything changes: the decision record shows what the stop was expected to touch.
    const stopIds = decision.assets.filter(d => d.decision === 'STOP').map(d => d.asset_id);
    const naftPaths = new Map(decision.assets.map(d => [d.claim_id, d.naft_paths]));
    const graph = buildMarketGraph(this.s, {assetIds: stopIds.concat(decision.assets.filter(d => d.decision === 'FOLLOW_UP').map(d => d.asset_id)), naftPaths});
    const graphCheck = graph.validate();
    const applied = [];
    for (const d of decision.assets) {
      const asset = this.s.assets.get(d.asset_id), epochBefore = this.epochOf(d.asset_id);
      if (d.decision === 'STOP') {
        const preview = stopPreview(graph, d.asset_id);
        if (d.reasons.includes('SEMANTIC_CHANGE') || d.reasons.includes('EVIDENCE_REVOKED')) {
          const rec = this.s.evidence.get(asset.evidence.package_hash);
          if (d.reasons.includes('EVIDENCE_REVOKED')) tx.update(this.s.evidence, rec.package_hash, {status: 'REVOKED', revocation: {event_id: body.event_id, at: iso(now)}});
          else if (rec.status === 'CURRENT') tx.update(this.s.evidence, rec.package_hash, {status: 'STALE', stale_by_event: body.event_id});
        }
        const before = {orders: summary.cancelled_orders.length, settlements: summary.held_settlements.length, notices: summary.risk_notices.length, frozen: summary.frozen_distributions.length};
        this.suspendAsset(tx, {asset_id: d.asset_id, classification: d.classification === 'UNTOUCHED' ? 'SEMANTIC_CHANGE' : d.classification, requires_human: true,
          successor_package_hash: d.successor_package_hash, target_methodology_key: null, safe_mode: decision.safe_mode, control_reasons: d.reasons.slice()}, shim, now, summary, seq);
        const frozen = summary.frozen_distributions.slice(before.frozen);
        const effects = {cancelled_orders: summary.cancelled_orders.slice(before.orders), held_settlements: summary.held_settlements.slice(before.settlements),
          frozen_allocations: frozen.reduce((n, f) => n + f.allocations, 0), held_payouts: frozen.flatMap(f => f.held_payouts), payouts_in_flight: frozen.flatMap(f => f.payouts_in_flight),
          settled_trade_notices: summary.risk_notices.slice(before.notices)};
        const exposure = this.exposureNotices(tx, d.asset_id, occurredMs, now, body.event_id);
        summary.exposure_notices.push(...exposure);
        applied.push({asset_id: d.asset_id, decision: 'STOP', reasons: d.reasons.slice(), epoch_before: epochBefore, epoch_after: this.epochOf(d.asset_id),
          expected: preview.objects, effects, exposure_notices: exposure, path: this.explainPath(graph, d)});
      } else if (d.decision === 'FOLLOW_UP') {
        const req = this.openFollowUp(tx, asset, d, body, now);
        tx.update(this.s.evidence, asset.evidence.package_hash, {provenance_follow_up: {event_id: body.event_id, request_id: req, at: iso(now)}});
        this.bumpEpoch(tx, d.asset_id, 'PROVENANCE', 'FOLLOW_UP:' + body.event_id, now);
        summary.follow_up_assets.push(d.asset_id); summary.reverification_requests.push(req);
        applied.push({asset_id: d.asset_id, decision: 'FOLLOW_UP', reasons: d.reasons.slice(), request_id: req, epoch_before: epochBefore, epoch_after: this.epochOf(d.asset_id), path: this.explainPath(graph, d)});
      } else summary.continued_assets.push(d.asset_id);
    }
    const id = makeId('control_decision_id', this.next(tx, 'control_decision'));
    const record = {decision_id: id, recorded_at: iso(now), received_at: iso(now), occurred_at: body.occurred_at || null, decision: Object.assign({}, decision, {assets: decision.assets.map(d => ({
      asset_id: d.asset_id, claim_id: d.claim_id, decision: d.decision, reasons: d.reasons, classification: d.classification, requires_human: d.requires_human, successor_package_hash: d.successor_package_hash,
      resume_conditions: d.resume_conditions, changed_leaves: d.changed_leaves.slice(0, 20)}))}), applied, graph: {nodes: graph.size, edges: graph.edgeCount, digest: graph.digest(), problems: graphCheck.problems.slice(0, 20)},
      continued_count: summary.continued_assets.length, transport_signature: signature};
    record.record_hash = hashObject(record);
    tx.put(this.s.controlDecisions, id, record);
    const alertId = this.alert(tx, now, {kind: 'NODE_DELTA_EVENT', severity: decision.safe_mode ? 'HIGH' : summary.affected_assets.length ? 'MEDIUM' : 'INFO', event_id: body.event_id, event_type: body.type,
      message: body.reason, affected_assets: summary.affected_assets.slice(), follow_up_assets: summary.follow_up_assets.slice(), safe_mode: decision.safe_mode, decision_id: id});
    summary.alert_id = alertId; summary.decision_id = id; summary.decision_hash = record.record_hash; summary.signature = signature;
    tx.put(this.s.events, body.event_id, {event_id: body.event_id, source: body.source, sequence: body.sequence, type: body.type, received_at: iso(now), body_hash: hashObject(Object.assign({}, body, {sequence: null})), summary});
    summary.progressed_reverifications = this.progressAllReverifications(tx, now);
    return Object.assign({subject: body.event_id, status: 'APPLIED'}, summary, {audit_summary: {type: body.type, method: 'NODE_LEVEL_D', stop: summary.affected_assets.length, follow_up: summary.follow_up_assets.length,
      continued: summary.continued_assets.length, safe_mode: decision.safe_mode, decision_id: id, decision_hash: record.record_hash}});
  },
  changeKeyStatus(tx, p, now, status) {
    const k = this.s.signingKeys.get(p.key_id);
    ensure(k, 'SIGNING_KEY_NOT_FOUND', 404);
    ensure(k.status !== 'REVOKED' && k.status !== status, 'SIGNING_KEY_STATUS_FINAL', 409);
    const next = Object.freeze(Object.assign({}, k, {status, status_reason: p.reason}, status === 'RETIRED' ? {retired_at_ms: now} : {revoked_at_ms: now}));
    tx.put(this.s.signingKeys, k.key_id, next);
    return {subject: k.key_id, key: keyView(next), audit_summary: {key_id: k.key_id, status}};
  },
  signingKeys() { return [...this.s.signingKeys.values()].map(keyView); },
  /** Dependency path for one asset: NaFT nodes (from the event) -> claim -> package -> asset. */
  explainPath(graph, d) {
    const leaf = d.naft_paths.length ? 'naft:' + d.naft_paths[0][0] : 'claim:' + d.claim_id;
    const t = graph.traceDependents([graph.nodes.has(leaf) ? leaf : 'claim:' + d.claim_id]);
    return t.reached.includes('asset:' + d.asset_id) ? t.pathTo('asset:' + d.asset_id).map(x => x.node) : ['claim:' + d.claim_id, 'asset:' + d.asset_id];
  },
  /** A provenance-only change: no suspension. The request closes automatically once a verified successor is linked. */
  openFollowUp(tx, asset, d, body, now) {
    const id = makeId('reverification_id', this.next(tx, 'reverification'));
    tx.put(this.s.reverifications, id, {request_id: id, asset_id: asset.asset_id, event_id: body.event_id, event_type: body.type, source: body.source, classification: 'PROVENANCE_ONLY',
      kind: 'PROVENANCE_FOLLOW_UP', suspending: false, requires_human: false, expected_successor: d.successor_package_hash || null, target_methodology_key: null, status_after_hint: null,
      preconditions: ['SUCCESSOR_PACKAGE_LINKABLE', 'ASSET_EVIDENCE_ELIGIBLE'], status: 'OPEN', created_at: iso(now), history: [{at: iso(now), status: 'OPEN', note: 'PROVENANCE_FOLLOW_UP: ' + body.reason}]});
    return id;
  },
  /**
   * Trades executed after the external fact (occurred_at) but before the market received it are not
   * reversed (the market did not know); each gets a risk notice so the exposure window is visible.
   */
  exposureNotices(tx, assetId, occurredMs, now, eventId) {
    if (occurredMs === null || occurredMs >= now) return [];
    const out = [];
    for (const t of this.s.trades.values()) {
      if (t.asset_id !== assetId || t.executed_at_ms < occurredMs || t.executed_at_ms >= now) continue;
      out.push(this.alert(tx, now, {kind: 'EXPOSURE_WINDOW_TRADE', severity: 'MEDIUM', event_id: eventId, trade_id: t.trade_id, settlement_id: t.settlement_id, asset_id: assetId,
        occurred_at: iso(occurredMs), executed_at: iso(t.executed_at_ms), received_at: iso(now),
        message: 'Trade executed after the evidence change occurred but before the market received it. The record is unchanged; review only.'}));
    }
    return out;
  },

  // ------------------------------------------------------------------ views (staff, read-only)
  controlDecisions() { return [...this.s.controlDecisions.values()].map(r => ({decision_id: r.decision_id, recorded_at: r.recorded_at, event_id: r.decision.event_id, event_type: r.decision.event_type,
    safe_mode: r.decision.safe_mode, totals: r.decision.totals, record_hash: r.record_hash})).reverse(); },
  controlDecision(id) { const r = isId('control_decision_id', id) && this.s.controlDecisions.get(id); if (!r) fail('CONTROL_DECISION_NOT_FOUND', 404); return r; },
  /** Impact Explorer: what stopping this asset would touch now, with paths; changes nothing. */
  impactPreview(assetId) {
    const asset = this.getAssetOr404(assetId), graph = buildMarketGraph(this.s, {assetIds: [assetId]}), preview = stopPreview(graph, assetId), check = graph.validate();
    const nodes = [...graph.nodes.values()].map(n => ({id: n.id, type: n.type, status: n.status}));
    const edges = []; for (const [from, outs] of graph.out) for (const [to, type] of outs) edges.push({from, to, type});
    return {asset_id: assetId, market_status: asset.market_status, evidence_epoch: this.epochOf(assetId), provenance_epoch: this.provenanceEpochOf(assetId),
      epoch_history: (this.s.epochs.get(assetId) || {history: []}).history.slice(-10), would_touch: preview.objects,
      graph: {nodes, edges, digest: graph.digest(), problems: check.problems}, read_only: true,
      decisions: [...this.s.controlDecisions.values()].filter(r => r.decision.assets.some(d => d.asset_id === assetId)).map(r => {
        const d = r.decision.assets.find(x => x.asset_id === assetId), ap = r.applied.find(x => x.asset_id === assetId);
        return {decision_id: r.decision_id, event_id: r.decision.event_id, decision: d.decision, reasons: d.reasons, path: ap ? ap.path : null, record_hash: r.record_hash};
      }).reverse()};
  },
  /** Every live order, open settlement and scheduled payout carries the current epoch of its asset. */
  epochInvariants(problems) {
    let checked = 0;
    for (const o of this.s.orders.values()) if ((o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED') && o.asset_epoch !== undefined) { checked++; if (o.asset_epoch !== this.epochOf(o.asset_id)) problems.push('LIVE_ORDER_STALE_EPOCH:' + o.order_id); }
    for (const p of this.s.payouts.values()) if (p.status === 'SCHEDULED' && p.asset_epoch !== undefined) { checked++; if (p.asset_epoch !== this.epochOf(p.asset_id)) problems.push('SCHEDULED_PAYOUT_STALE_EPOCH:' + p.payout_id); }
    for (const r of this.s.reverifications.values()) if (r.kind === 'PROVENANCE_FOLLOW_UP' && r.status === 'OPEN' && this.s.assets.get(r.asset_id).market_status === 'SUSPENDED' && !this.hasSuspendingRequest(r.asset_id)) problems.push('SUSPENDED_WITHOUT_SUSPENDING_REQUEST:' + r.asset_id);
    return {epoch_checked: checked, control_decisions: this.s.controlDecisions.size};
  },
  hasSuspendingRequest(assetId) { return [...this.s.reverifications.values()].some(r => r.asset_id === assetId && r.status === 'OPEN' && r.suspending !== false); }
};

const keyIdSchema = {type: 'string', pattern: '^ed25519-[0-9a-f]{24}$'}, reasonSchema = {type: 'string', minLength: 10, maxLength: 1000};
export const EVIDENCE_CONTROL_COMMANDS = {
  // Public keys only. The request carries a proof of possession made with the private key, which never leaves the signer.
  REGISTER_SIGNING_KEY: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['public_key', 'purpose', 'valid_from_ms', 'proof'], properties: {
    public_key: {type: 'string', pattern: '^[A-Za-z0-9_-]{43}$'}, purpose: {type: 'string', enum: PURPOSES}, valid_from_ms: {type: 'integer', minimum: 0, maximum: 1e15},
    valid_until_ms: {type: 'integer', nullable: true, minimum: 0, maximum: 1e15}, proof: {type: 'string', pattern: '^[A-Za-z0-9_-]{86}$'}}},
    run(tx, actor, p, now) {
      const rec = prepareKeyRecord(p, {now, registeredBy: actor.user_id});
      ensure(!this.s.signingKeys.has(rec.key_id), 'SIGNING_KEY_ALREADY_REGISTERED', 409);
      tx.put(this.s.signingKeys, rec.key_id, rec);
      return {subject: rec.key_id, key: keyView(rec), audit_summary: {key_id: rec.key_id, purpose: rec.purpose}};
    }},
  // Rotation: a retired key still verifies what it signed before retirement, nothing signed after.
  RETIRE_SIGNING_KEY: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['key_id', 'reason'], properties: {key_id: keyIdSchema, reason: reasonSchema}},
    run(tx, actor, p, now) { return this.changeKeyStatus(tx, p, now, 'RETIRED'); }},
  // Revocation (suspected compromise): nothing signed with the key is accepted any more, whatever its signing time.
  REVOKE_SIGNING_KEY: {roles: ['MARKET_ADMIN', 'RISK_OFFICER'], schema: {type: 'object', required: ['key_id', 'reason'], properties: {key_id: keyIdSchema, reason: reasonSchema}},
    run(tx, actor, p, now) { return this.changeKeyStatus(tx, p, now, 'REVOKED'); }},
  INGEST_NODE_DELTA_EVENT: {roles: ['INTERNAL_EVENT_SOURCE'], schema: {type: 'object', required: ['body'], properties: {body: {type: 'object', additionalProperties: true}}},
    run(tx, actor, p, now) { return this.ingestNodeDeltaEvent(tx, actor, p, now); }}
};
