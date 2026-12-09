/**
 * P82 — producer revenue distribution and simulated Japan-native payouts inside MarketService.
 *
 * Installed on MarketService.prototype; every state change runs inside MarketService.execute
 * (role check, schema, one transaction, audit entry, idempotency record, journal line).
 *
 * Money path (all inside the double-entry ledger, all simulated):
 *   settled trade -> TENANT:<coop>:AVAILABLE (seller receipt, P81)
 *     -> DIST:<coop>:MRV_COST | COOP_FEE | HOLDBACK | ROUNDING  and  PRODUCER:<ref>:ACCRUED
 *   ACCRUED -> RELEASABLE (hold period elapsed) -> PAYOUT:<id> (instruction) -> PRODUCER:<ref>:PAID
 *   any unpaid bucket -> FROZEN while the asset is suspended; back when it resumes
 *   delisting: unpaid -> DIST:<coop>:ADJUSTMENT_RESERVE (new adjustment entry; paid amounts get a
 *   simulated recovery claim record only)
 * Allocation states: ACCRUED, RELEASABLE, FROZEN, RELEASED (simulated paid), ADJUSTED.
 * Released allocations, paid payouts and adjustments are never rewritten; corrections are new records.
 */
import {fail, ensure, MarketError} from '../shared/errors.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {makeId, isId} from '../shared/ids.mjs';
import {S} from '../shared/schema.mjs';
import {SETTLEMENT_CURRENCIES, formatAmount} from '../shared/money.mjs';
import {ACCOUNTS} from '../ledger-engine/ledger.mjs';
import {pricingHealth, PRICING_DEFAULTS, displayValues} from '../pricing-engine/pricing.mjs';
import {computeDistribution, largestRemainder, normalisePolicyTerms, distributionHash, METHOD} from '../distribution-engine/distribution.mjs';
import {DEFAULT_CALENDAR, valueDate, localParts, isBusinessDay} from '../settlement-engine/business-calendar.mjs';
import {RAILS, RAIL_IDS, DEFAULT_RAIL, rail, payoutUnit, crossUnit, attemptPayout} from '../../adapters/settlement-rails/rails.mjs';

const DAY_MS = 86400000;
const UNPAID = new Set(['ACCRUED', 'RELEASABLE', 'FROZEN']);
const OPEN_PAYOUT = new Set(['SCHEDULED', 'HELD', 'FAILED_RETRYABLE', 'SENT_AWAITING_ARRIVAL']);
const STATEMENT_NOTICE = 'Simulated research statement. Not a payment, not a tax document, not an invoice. Synthetic producers and synthetic assets only; certification status NOT_CERTIFIED; no real money moved.';
const iso = ms => ms === null || ms === undefined ? null : new Date(ms).toISOString();
/** No real names, e-mail addresses, phone or account numbers: display names must be marked synthetic. */
const SYNTHETIC_NAME = '^(合成|SYN)[^@]{0,58}$';

export function distributionState() {
  return {producers: new Map(), policies: new Map(), policyByAsset: new Map(), runs: new Map(), runBySettlement: new Map(), runIdsByAsset: new Map(),
    allocations: new Map(), allocIdsByProducer: new Map(), adjustments: new Map(), payouts: new Map(), clawbacks: new Map(),
    payoutFailure: Object.fromEntries(RAIL_IDS.map(r => [r, 0]))};
}
export const DISTRIBUTION_COUNTERS = Object.freeze({producer: 0, policy: 0, run: 0, allocation: 0, adjustment: 0, payout: 0, clawback: 0});

const isStaff = actor => actor.roles.includes('MARKET_ADMIN') || actor.roles.includes('RISK_OFFICER');
const sealOf = a => hashObject({allocation_id: a.allocation_id, run_id: a.run_id, producer_ref: a.producer_ref, currency: a.currency, amount: a.amount.toString(), policy_id: a.policy_id,
  policy_hash: a.policy_hash, kind: a.kind, payout_id: a.payout_id, released_at_ms: a.released_at_ms});
const payoutSealOf = p => hashObject({payout_id: p.payout_id, producer_ref: p.producer_ref, currency: p.currency, amount: p.amount.toString(), allocation_ids: p.allocation_ids, rail: p.rail,
  value_date: p.value_date, executed_at_ms: p.executed_at_ms, executed_seq: p.executed_seq, paid_at_ms: p.paid_at_ms});
const policyHashOf = p => hashObject({lineage_id: p.lineage_id, version: p.version, coop_tenant: p.coop_tenant, asset_ids: p.asset_ids, deductions: p.deductions, shares: p.shares,
  hold_period_days: p.hold_period_days, value_date_rule: p.value_date_rule, payout_rails: p.payout_rails, supersedes: p.supersedes, weight_basis: p.weight_basis});

export const distributionMethods = {
  // ------------------------------------------------------------------ helpers
  coopOf(actor) { return actor.tenant_id; },
  /** Position of the running command in the serial command order (audit entries so far). Timestamps can tie; this cannot. */
  opSeq() { return this.s.audit.entries.length; },
  closePeriod(periods, now) {
    const out = periods.slice(), last = out[out.length - 1];
    if (last && last.to === null) out[out.length - 1] = Object.assign({}, last, {to: now, to_seq: this.opSeq()});
    return out;
  },
  dpost(tx, now, ref, memo, postings) {
    const merged = new Map();
    for (const p of postings) { if (p.amount === 0n) continue; const k = p.account + '|' + p.instrument; merged.set(k, (merged.get(k) || 0n) + p.amount); }
    const list = [...merged].filter(([, v]) => v !== 0n).map(([k, amount]) => { const [account, instrument] = k.split('|'); return {account, instrument, amount}; });
    if (list.length) this.s.ledger.post(tx, {at: iso(now), ref, memo, postings: list});
  },
  bucketOf(a) { return a.status === 'ACCRUED' ? 'ACCRUED' : a.status === 'RELEASABLE' ? 'RELEASABLE' : a.status === 'FROZEN' ? 'FROZEN' : null; },
  appendIndex(tx, map, key, id) { tx.put(map, key, (map.get(key) || []).concat([id])); },
  producerVisible(prod, actor) {
    if (!prod || !actor) return false;
    if (isStaff(actor)) return true;
    if (actor.roles.includes('COOP_ADMIN') && prod.coop_tenant === actor.tenant_id) return true;
    return actor.roles.includes('PRODUCER') && prod.account_tenant === actor.tenant_id;
  },
  producerOr404(ref, actor) {
    const prod = isId('producer_ref', ref) ? this.s.producers.get(ref) : null;
    if (!this.producerVisible(prod, actor)) fail('PRODUCER_NOT_FOUND', 404);       // same answer whether it exists elsewhere or not
    return prod;
  },
  coopRecordOr404(map, id, actor, code) {
    const r = typeof id === 'string' ? map.get(id) : null;
    if (!r || !(isStaff(actor) || (actor.roles.includes('COOP_ADMIN') && r.coop_tenant === actor.tenant_id))) fail(code, 404);
    return r;
  },
  railFor(policy, currency) { return policy.payout_rails[currency] || DEFAULT_RAIL[currency]; },
  /** T0/T1 applies to the bank-transfer rail only; the other simulated rails execute on the instruction date. */
  valueRuleFor(railId, policy) { return rail(railId).value_rules.includes('T0') ? policy.value_date_rule : 'IMMEDIATE'; },
  openPayoutOf(a) { const p = a.payout_id ? this.s.payouts.get(a.payout_id) : null; return p && OPEN_PAYOUT.has(p.status) ? p : null; },

  // ------------------------------------------------------------------ distribution runs
  /** Called by attemptSettlement once a settlement is SETTLED (same transaction). */
  autoDistribute(tx, stlId, now) {
    const st = this.s.settlements.get(stlId), pid = this.s.policyByAsset.get(st.asset_id), policy = pid && this.s.policies.get(pid);
    if (!policy || policy.status !== 'ACTIVE' || policy.coop_tenant !== st.seller_tenant) return null;   // a resale by another holder is not a producer distribution
    return this.createRun(tx, st, policy, now, 'AUTO_ON_SETTLEMENT');
  },
  createRun(tx, st, policy, now, trigger) {
    ensure(st.status === 'SETTLED' && st.settled_at_ms !== null, 'SETTLEMENT_NOT_SETTLED', 409);          // never from unsettled funds
    ensure(!this.s.runBySettlement.has(st.settlement_id), 'SETTLEMENT_ALREADY_DISTRIBUTED', 409);          // never twice
    const trade = this.s.trades.get(st.trade_id), asset = this.s.assets.get(st.asset_id);
    const railId = this.railFor(policy, st.currency), unit = payoutUnit(railId, st.currency);
    const d = computeDistribution({gross: trade.notional, market_fee: trade.notional - st.seller_receives, seller_receipt: st.seller_receives, unit, deductions: policy.deductions, shares: policy.shares});
    const runId = makeId('run_id', this.next(tx, 'run')), coop = policy.coop_tenant, cur = st.currency;
    const frozen = asset.market_status !== 'LISTABLE';
    const bucket = frozen ? 'FROZEN' : 'ACCRUED';
    const postings = [{account: ACCOUNTS.available(coop), instrument: cur, amount: -st.seller_receives},
      {account: ACCOUNTS.dist(coop, 'MRV_COST'), instrument: cur, amount: d.mrv_cost}, {account: ACCOUNTS.dist(coop, 'COOP_FEE'), instrument: cur, amount: d.coop_fee},
      {account: ACCOUNTS.dist(coop, 'HOLDBACK'), instrument: cur, amount: d.holdback}, {account: ACCOUNTS.dist(coop, 'ROUNDING'), instrument: cur, amount: d.rounding_residual}];
    const allocationIds = [], valueRule = this.valueRuleFor(railId, policy);
    const releasableAt = st.settled_at_ms + policy.hold_period_days * DAY_MS;
    for (const a of d.allocations) {
      if (a.amount === 0n) continue;                     // a zero share is recorded in the run output, not as an allocation
      postings.push({account: ACCOUNTS.producer(a.producer_ref, bucket), instrument: cur, amount: a.amount});
      allocationIds.push(this.newAllocation(tx, {run_id: runId, coop_tenant: coop, producer_ref: a.producer_ref, asset_id: st.asset_id, currency: cur, amount: a.amount, bps: a.bps,
        kind: 'PRIMARY', policy, rail: railId, value_rule: valueRule, releasable_at_ms: releasableAt, frozen, now, reason: frozen ? 'ASSET_NOT_LISTABLE_AT_DISTRIBUTION' : null}));
    }
    try { this.dpost(tx, now, runId, 'producer distribution of a settled sandbox trade (simulated)', postings); }
    catch (e) { if (e instanceof MarketError && e.code === 'INSUFFICIENT_BALANCE') fail('COOP_FUNDS_INSUFFICIENT', 409); throw e; }
    const run = {run_id: runId, coop_tenant: coop, settlement_id: st.settlement_id, trade_id: st.trade_id, asset_id: st.asset_id, currency: cur, trigger,
      policy_id: policy.policy_id, policy_version: policy.version, policy_hash: policy.policy_hash, lineage_id: policy.lineage_id, effective_policy_id: policy.policy_id,
      evidence_package_hash: trade.evidence_package_hash, rail: railId, unit, gross: d.gross, market_fee: d.market_fee, seller_receipt: d.seller_receipt, mrv_cost: d.mrv_cost, coop_fee: d.coop_fee,
      holdback: d.holdback, rounding_residual: d.rounding_residual, producer_pool: d.producer_pool, method: METHOD, output_hash: distributionHash(d),
      input_hash: hashObject({settlement_id: st.settlement_id, seller_receipt: st.seller_receives.toString(), policy_hash: policy.policy_hash, unit: unit.toString()}),
      zero_shares: d.allocations.filter(a => a.amount === 0n).map(a => a.producer_ref), allocation_ids: allocationIds, holdback_remaining: d.holdback, holdback_state: frozen ? 'FROZEN' : 'HELD',
      reserve_reversed: 0n, status: frozen ? 'FROZEN' : 'ACTIVE', created_at_ms: now, history: [{at: iso(now), status: frozen ? 'FROZEN' : 'ACTIVE', note: trigger + (frozen ? ': asset not listable, allocations frozen at creation' : '')}]};
    tx.put(this.s.runs, runId, run);
    tx.put(this.s.runBySettlement, st.settlement_id, runId);
    this.appendIndex(tx, this.s.runIdsByAsset, st.asset_id, runId);
    return run;
  },
  newAllocation(tx, {run_id, coop_tenant, producer_ref, asset_id, currency, amount, bps, kind, policy, rail: railId, value_rule, releasable_at_ms, frozen, now, reason, source_adjustment_id = null}) {
    const id = makeId('allocation_id', this.next(tx, 'allocation'));
    tx.put(this.s.allocations, id, {allocation_id: id, run_id, coop_tenant, producer_ref, asset_id, currency, amount, bps, kind, policy_id: policy.policy_id, policy_version: policy.version,
      policy_hash: policy.policy_hash, rail: railId, value_rule, status: frozen ? 'FROZEN' : 'ACCRUED', frozen_from: frozen ? 'ACCRUED' : null,
      freeze_periods: frozen ? [{from: now, to: null, from_seq: this.opSeq(), to_seq: null, reason}] : [], payout_id: null, payout_history: [], releasable_at_ms, released_at_ms: null, sealed_hash: null,
      adjusted_by: null, source_adjustment_id, created_at_ms: now});
    this.appendIndex(tx, this.s.allocIdsByProducer, producer_ref, id);
    return id;
  },

  // ------------------------------------------------------------------ freeze / unfreeze (risk linkage)
  /** Freeze every unpaid allocation of the asset's runs. Unrelated assets are untouched. */
  freezeAssetDistributions(tx, assetId, reason, now) {
    const out = {asset_id: assetId, runs: 0, allocations: 0, held_payouts: [], payouts_in_flight: []};
    for (const runId of this.s.runIdsByAsset.get(assetId) || []) {
      const run = this.s.runs.get(runId);
      if (run.status === 'ADJUSTED_DELISTED') continue;
      const postings = [], payouts = new Set();
      for (const aid of run.allocation_ids) {
        const a = this.s.allocations.get(aid);
        if (a.status !== 'ACCRUED' && a.status !== 'RELEASABLE') continue;
        if (!a.payout_id) postings.push({account: ACCOUNTS.producer(a.producer_ref, a.status), instrument: a.currency, amount: -a.amount}, {account: ACCOUNTS.producer(a.producer_ref, 'FROZEN'), instrument: a.currency, amount: a.amount});
        else payouts.add(a.payout_id);
        tx.update(this.s.allocations, aid, {status: 'FROZEN', frozen_from: a.status, freeze_periods: a.freeze_periods.concat([{from: now, to: null, from_seq: this.opSeq(), to_seq: null, reason: reason.event_id + ':' + reason.event_type}])});
        out.allocations++;
      }
      this.dpost(tx, now, runId, 'freeze unpaid producer allocations (asset suspended)', postings);
      for (const pid of payouts) {
        const p = this.s.payouts.get(pid);
        if (p.status === 'SCHEDULED' || p.status === 'FAILED_RETRYABLE') { tx.update(this.s.payouts, pid, {status: 'HELD', hold_reason: 'ASSET_SUSPENDED:' + reason.event_id, history: p.history.concat([{at: iso(now), status: 'HELD', note: reason.event_type}])}); out.held_payouts.push(pid); }
        else if (p.status === 'SENT_AWAITING_ARRIVAL') {
          // Already sent: it cannot be stopped here. Record it and ask for a recall (組戻し) decision.
          tx.update(this.s.payouts, pid, {in_flight_at_freeze: true, history: p.history.concat([{at: iso(now), status: p.status, note: 'IN_FLIGHT_AT_FREEZE:' + reason.event_id}])});
          out.payouts_in_flight.push(pid);
          this.alert(tx, now, {kind: 'PAYOUT_IN_FLIGHT_AT_FREEZE', severity: 'HIGH', payout_id: pid, asset_id: assetId, event_id: reason.event_id,
            message: 'A simulated bank transfer was already sent when the asset was suspended. Decide a recall (組戻し) or record the arrival.'});
        }
      }
      if (run.status !== 'FROZEN' || run.holdback_state === 'HELD') {
        tx.update(this.s.runs, runId, {status: 'FROZEN', holdback_state: run.holdback_state === 'HELD' ? 'FROZEN' : run.holdback_state, history: run.history.concat([{at: iso(now), status: 'FROZEN', note: reason.event_id + ':' + reason.event_type}])});
        out.runs++;
      }
    }
    return out;
  },
  /** Back to the state before the freeze, once the asset is listable again (after the re-verification decision). */
  unfreezeAssetDistributions(tx, assetId, now, note) {
    const out = {asset_id: assetId, runs: 0, allocations: 0, released_payouts: []};
    for (const runId of this.s.runIdsByAsset.get(assetId) || []) {
      const run = this.s.runs.get(runId);
      if (run.status !== 'FROZEN') continue;
      const postings = [], payouts = new Set();
      for (const aid of run.allocation_ids) {
        const a = this.s.allocations.get(aid);
        if (a.status !== 'FROZEN') continue;
        if (!a.payout_id) postings.push({account: ACCOUNTS.producer(a.producer_ref, 'FROZEN'), instrument: a.currency, amount: -a.amount}, {account: ACCOUNTS.producer(a.producer_ref, a.frozen_from), instrument: a.currency, amount: a.amount});
        else payouts.add(a.payout_id);
        tx.update(this.s.allocations, aid, {status: a.frozen_from, frozen_from: null, freeze_periods: this.closePeriod(a.freeze_periods, now)});
        out.allocations++;
      }
      this.dpost(tx, now, runId, 'unfreeze producer allocations (asset resumed)', postings);
      for (const pid of payouts) {
        const p = this.s.payouts.get(pid);
        if (p.status === 'HELD' && p.allocation_ids.every(id => this.s.allocations.get(id).status !== 'FROZEN')) {
          // Resumption is the re-verification decision: the instruction now carries the asset's current epoch.
          tx.update(this.s.payouts, pid, {status: 'SCHEDULED', hold_reason: null, asset_epoch: this.epochOf(p.asset_id), history: p.history.concat([{at: iso(now), status: 'SCHEDULED', note: 'RELEASED_FROM_HOLD'}])});
          out.released_payouts.push(pid);
        }
      }
      tx.update(this.s.runs, runId, {status: 'ACTIVE', holdback_state: run.holdback_state === 'FROZEN' ? 'HELD' : run.holdback_state, history: run.history.concat([{at: iso(now), status: 'ACTIVE', note: note || 'ASSET_RESUMED'}])});
      out.runs++;
    }
    return out;
  },

  // ------------------------------------------------------------------ payouts
  promoteReleasable(tx, coop, now) {
    let n = 0;
    const byRun = new Map();
    for (const a of this.s.allocations.values()) {
      if (a.coop_tenant !== coop || a.status !== 'ACCRUED' || a.releasable_at_ms > now) continue;
      if (this.s.assets.get(a.asset_id).market_status !== 'LISTABLE') continue;
      (byRun.get(a.run_id) || byRun.set(a.run_id, []).get(a.run_id)).push(a);
    }
    for (const [runId, list] of byRun) {
      const postings = [];
      for (const a of list) {
        postings.push({account: ACCOUNTS.producer(a.producer_ref, 'ACCRUED'), instrument: a.currency, amount: -a.amount}, {account: ACCOUNTS.producer(a.producer_ref, 'RELEASABLE'), instrument: a.currency, amount: a.amount});
        tx.update(this.s.allocations, a.allocation_id, {status: 'RELEASABLE'});
        n++;
      }
      this.dpost(tx, now, runId, 'hold period elapsed: allocations releasable', postings);
    }
    return n;
  },
  preparePayouts(tx, actor, p, now) {
    const coop = this.coopOf(actor), promoted = this.promoteReleasable(tx, coop, now), groups = new Map();
    for (const a of this.s.allocations.values()) {
      if (a.coop_tenant !== coop || a.status !== 'RELEASABLE' || a.payout_id || (p.currency && a.currency !== p.currency)) continue;
      const k = [a.producer_ref, a.asset_id, a.currency, a.rail, a.value_rule].join('|');     // per asset: a freeze of one asset never holds another asset's payout
      (groups.get(k) || groups.set(k, []).get(k)).push(a);
    }
    const created = [];
    for (const [, list] of groups) {
      const first = list[0], r = rail(first.rail), id = makeId('payout_id', this.next(tx, 'payout'));
      const vd = valueDate(DEFAULT_CALENDAR, {nowMs: now, rule: first.value_rule, cutoff: r.cutoff_jst});
      let amount = 0n;
      const postings = [];
      for (const a of list) {
        amount += a.amount;
        postings.push({account: ACCOUNTS.producer(a.producer_ref, 'RELEASABLE'), instrument: a.currency, amount: -a.amount});
        tx.update(this.s.allocations, a.allocation_id, {payout_id: id, payout_history: a.payout_history.concat([id])});
      }
      postings.push({account: ACCOUNTS.payout(id), instrument: first.currency, amount});
      this.dpost(tx, now, id, 'simulated payout instruction', postings);
      tx.put(this.s.payouts, id, {payout_id: id, coop_tenant: coop, producer_ref: first.producer_ref, asset_id: first.asset_id, currency: first.currency, rail: first.rail, value_rule: first.value_rule,
        cutoff_jst: r.cutoff_jst, value_date: vd, calendar: {calendar_id: DEFAULT_CALENDAR.calendar_id, version: DEFAULT_CALENDAR.version, hash: DEFAULT_CALENDAR.hash},
        amount, unit: payoutUnit(first.rail, first.currency), allocation_ids: list.map(a => a.allocation_id), status: 'SCHEDULED', hold_reason: null, attempts: [], executed_at_ms: null, executed_seq: null, paid_at_ms: null,
        in_flight_at_freeze: false, sealed_hash: null, instructed_by: actor.user_id, instructed_at_ms: now, history: [{at: iso(now), status: 'SCHEDULED', note: 'value date ' + vd}],
        asset_epoch: this.epochOf(first.asset_id)});
      created.push(id);
    }
    // Compact rows: the result is kept in the idempotency cache, and one call can create thousands of instructions.
    const row = p => ({payout_id: p.payout_id, producer_ref: p.producer_ref, asset_id: p.asset_id, rail: p.rail, value_rule: p.value_rule, value_date: p.value_date, status: p.status, amount: formatAmount(p.amount, p.currency), currency: p.currency});
    return {subject: 'payouts:' + coop, promoted, created: created.map(id => row(this.s.payouts.get(id))), audit_summary: {promoted, created: created.length}};
  },
  executeDuePayouts(tx, actor, p, now) {
    const coop = this.coopOf(actor), today = localParts(DEFAULT_CALENDAR, now).date, out = [];
    for (const pay of [...this.s.payouts.values()]) {
      if (pay.coop_tenant !== coop || !(pay.status === 'SCHEDULED' || pay.status === 'FAILED_RETRYABLE') || pay.value_date > today) continue;
      const allocs = pay.allocation_ids.map(id => this.s.allocations.get(id));
      // Defence in depth: the freeze already holds these, but a payout never executes for a frozen allocation.
      if (allocs.some(a => a.status === 'FROZEN') || this.s.assets.get(pay.asset_id).market_status !== 'LISTABLE') {
        tx.update(this.s.payouts, pay.payout_id, {status: 'HELD', hold_reason: 'ASSET_NOT_LISTABLE_AT_EXECUTION', history: pay.history.concat([{at: iso(now), status: 'HELD', note: 'execution check'}])});
        out.push({payout_id: pay.payout_id, status: 'HELD'});
        continue;
      }
      if (pay.asset_epoch !== undefined && pay.asset_epoch !== this.epochOf(pay.asset_id)) {
        // Fence: prepared under an earlier eligibility basis of the asset and never re-stamped by a resumption.
        tx.update(this.s.payouts, pay.payout_id, {status: 'HELD', hold_reason: 'EVIDENCE_EPOCH_CHANGED', history: pay.history.concat([{at: iso(now), status: 'HELD', note: 'epoch check'}])});
        out.push({payout_id: pay.payout_id, status: 'HELD'});
        continue;
      }
      const r = rail(pay.rail);
      const outcome = attemptPayout({railId: pay.rail, failures: this.s.payoutFailure[pay.rail], businessDay: r.value_rules.includes('T0') ? isBusinessDay(DEFAULT_CALENDAR, today) : true,
        pricingOk: crossUnit(pay.rail, pay.currency) ? pricingHealth(this.s.pricing, pay.currency, now, PRICING_DEFAULTS).status === 'OK' : true});
      const attempts = pay.attempts.concat([{at: iso(now), status: outcome.status, error_class: outcome.error_class || null}]);
      if (outcome.status === 'FAILED_RETRYABLE') {
        if (outcome.consume_failure) tx.setVar(this.s.payoutFailure, pay.rail, this.s.payoutFailure[pay.rail] - 1);
        tx.update(this.s.payouts, pay.payout_id, {status: 'FAILED_RETRYABLE', attempts, history: pay.history.concat([{at: iso(now), status: 'FAILED_RETRYABLE', note: outcome.error_class}])});
      } else if (outcome.status === 'SENT_AWAITING_ARRIVAL') {
        tx.update(this.s.payouts, pay.payout_id, {status: 'SENT_AWAITING_ARRIVAL', attempts, executed_at_ms: now, executed_seq: this.opSeq(), history: pay.history.concat([{at: iso(now), status: 'SENT_AWAITING_ARRIVAL', note: 'simulated transfer sent'}])});
      } else {
        tx.update(this.s.payouts, pay.payout_id, {attempts, executed_at_ms: now, executed_seq: this.opSeq()});
        this.completePayout(tx, pay.payout_id, now, 'executed on an immediate simulated rail');
      }
      out.push({payout_id: pay.payout_id, status: this.s.payouts.get(pay.payout_id).status, error_class: outcome.error_class || null});
    }
    return {subject: 'payouts:' + coop, business_date: today, results: out, audit_summary: {processed: out.length}};
  },
  completePayout(tx, payoutId, now, note) {
    const pay = this.s.payouts.get(payoutId), postings = [{account: ACCOUNTS.payout(payoutId), instrument: pay.currency, amount: -pay.amount}];
    for (const id of pay.allocation_ids) {
      const a = this.s.allocations.get(id);
      postings.push({account: ACCOUNTS.producer(a.producer_ref, 'PAID'), instrument: a.currency, amount: a.amount});
      const released = Object.assign({}, a, {status: 'RELEASED', frozen_from: null, freeze_periods: this.closePeriod(a.freeze_periods, now), released_at_ms: now});
      tx.put(this.s.allocations, id, Object.assign(released, {sealed_hash: sealOf(released)}));
    }
    this.dpost(tx, now, payoutId, 'simulated payout completed', postings);
    const done = Object.assign({}, this.s.payouts.get(payoutId), {status: 'PAID', paid_at_ms: now, history: pay.history.concat([{at: iso(now), status: 'PAID', note}])});
    tx.put(this.s.payouts, payoutId, Object.assign(done, {sealed_hash: payoutSealOf(done)}));
  },
  returnPayout(tx, actor, p, now) {
    const pay = this.coopRecordOr404(this.s.payouts, p.payout_id, actor, 'PAYOUT_NOT_FOUND');
    let status;
    if (pay.status === 'SENT_AWAITING_ARRIVAL') { ensure(rail(pay.rail).reversible_after_send, 'RAIL_NOT_REVERSIBLE', 409); status = 'RETURNED'; }     // 組戻し (simulated)
    else if (pay.status === 'SCHEDULED' || pay.status === 'HELD' || pay.status === 'FAILED_RETRYABLE') status = 'CANCELLED';
    else fail('PAYOUT_NOT_RETURNABLE', 409);
    this.releasePayoutFunds(tx, pay, now, status, p.reason);
    return {subject: pay.payout_id, payout: this.payoutView(this.s.payouts.get(pay.payout_id)), audit_summary: {status, reason: p.reason}};
  },
  /** Funds of an open payout go back to each allocation's bucket; the payout closes as CANCELLED or RETURNED. */
  releasePayoutFunds(tx, pay, now, status, note) {
    const postings = [{account: ACCOUNTS.payout(pay.payout_id), instrument: pay.currency, amount: -pay.amount}];
    for (const id of pay.allocation_ids) {
      const a = this.s.allocations.get(id);
      postings.push({account: ACCOUNTS.producer(a.producer_ref, this.bucketOf(a)), instrument: a.currency, amount: a.amount});
      tx.update(this.s.allocations, id, {payout_id: null});
    }
    this.dpost(tx, now, pay.payout_id, status === 'RETURNED' ? 'simulated recall (組戻し): funds back to the producer bucket' : 'payout instruction cancelled before sending', postings);
    tx.update(this.s.payouts, pay.payout_id, {status, history: pay.history.concat([{at: iso(now), status, note}])});
  },

  // ------------------------------------------------------------------ holdback and adjustments
  releaseHoldback(tx, actor, p, now) {
    const run = this.coopRecordOr404(this.s.runs, p.run_id, actor, 'RUN_NOT_FOUND');
    ensure(run.status === 'ACTIVE' && run.holdback_state === 'HELD', 'HOLDBACK_NOT_RELEASABLE', 409);
    ensure(run.holdback_remaining > 0n, 'HOLDBACK_EMPTY', 409);
    ensure(this.s.assets.get(run.asset_id).market_status === 'LISTABLE', 'ASSET_NOT_LISTABLE', 409);
    const policy = this.s.policies.get(run.effective_policy_id), amount = run.holdback_remaining;
    const split = largestRemainder(amount / run.unit, policy.shares).map(x => ({producer_ref: x.producer_ref, bps: x.bps, amount: x.amount * run.unit}));
    const postings = [{account: ACCOUNTS.dist(run.coop_tenant, 'HOLDBACK'), instrument: run.currency, amount: -amount}], ids = [];
    for (const x of split) {
      if (x.amount === 0n) continue;
      postings.push({account: ACCOUNTS.producer(x.producer_ref, 'ACCRUED'), instrument: run.currency, amount: x.amount});
      ids.push(this.newAllocation(tx, {run_id: run.run_id, coop_tenant: run.coop_tenant, producer_ref: x.producer_ref, asset_id: run.asset_id, currency: run.currency, amount: x.amount, bps: x.bps,
        kind: 'HOLDBACK_RELEASE', policy, rail: run.rail, value_rule: this.valueRuleFor(run.rail, policy), releasable_at_ms: now, frozen: false, now}));
    }
    this.dpost(tx, now, run.run_id, 'holdback released to producers by the pinned policy', postings);
    tx.update(this.s.runs, run.run_id, {holdback_remaining: 0n, holdback_state: 'RELEASED', allocation_ids: run.allocation_ids.concat(ids), history: run.history.concat([{at: iso(now), status: run.status, note: 'HOLDBACK_RELEASED: ' + p.reason}])});
    return {subject: run.run_id, released: formatAmount(amount, run.currency), allocations: ids, audit_summary: {run_id: run.run_id, amount: amount.toString()}};
  },
  adjustDistribution(tx, actor, p, now) {
    const run = this.coopRecordOr404(this.s.runs, p.run_id, actor, 'RUN_NOT_FOUND');
    const adjId = makeId('adjustment_id', this.next(tx, 'adjustment')), asset = this.s.assets.get(run.asset_id);
    const allocs = run.allocation_ids.map(id => this.s.allocations.get(id));
    if (p.kind === 'DELIST_REVERSAL') {
      ensure(asset.market_status === 'DELISTED', 'ASSET_NOT_DELISTED', 409);
      ensure(run.status !== 'ADJUSTED_DELISTED', 'RUN_ALREADY_ADJUSTED', 409);
      ensure(!allocs.some(a => { const op = this.openPayoutOf(a); return op && op.status === 'SENT_AWAITING_ARRIVAL'; }), 'PAYOUT_IN_FLIGHT_RESOLVE_FIRST', 409);
      const cancelled = [];
      for (const pid of new Set(allocs.map(a => this.openPayoutOf(a)).filter(Boolean).map(op => op.payout_id))) { this.releasePayoutFunds(tx, this.s.payouts.get(pid), now, 'CANCELLED', 'ADJUSTMENT:' + adjId); cancelled.push(pid); }
      const postings = [], reversed = [], claims = [];
      let total = 0n;
      for (const id of run.allocation_ids) {
        const a = this.s.allocations.get(id);
        if (UNPAID.has(a.status)) {
          postings.push({account: ACCOUNTS.producer(a.producer_ref, this.bucketOf(a)), instrument: a.currency, amount: -a.amount});
          tx.update(this.s.allocations, id, {status: 'ADJUSTED', adjusted_by: adjId});
          total += a.amount; reversed.push(id);
        } else if (a.status === 'RELEASED') claims.push(this.newClawback(tx, a, a.amount, adjId, now));
      }
      const hb = run.holdback_remaining;
      if (hb > 0n) postings.push({account: ACCOUNTS.dist(run.coop_tenant, 'HOLDBACK'), instrument: run.currency, amount: -hb});
      postings.push({account: ACCOUNTS.dist(run.coop_tenant, 'ADJUSTMENT_RESERVE'), instrument: run.currency, amount: total + hb});
      this.dpost(tx, now, adjId, 'delisting adjustment: unpaid allocations and holdback to the adjustment reserve (simulated)', postings);
      tx.update(this.s.runs, run.run_id, {status: 'ADJUSTED_DELISTED', holdback_remaining: 0n, holdback_state: hb > 0n ? 'ADJUSTED' : run.holdback_state, reserve_reversed: run.reserve_reversed + total + hb,
        history: run.history.concat([{at: iso(now), status: 'ADJUSTED_DELISTED', note: adjId}])});
      tx.put(this.s.adjustments, adjId, {adjustment_id: adjId, kind: p.kind, coop_tenant: run.coop_tenant, run_id: run.run_id, asset_id: run.asset_id, currency: run.currency, reason: p.reason, decided_by: actor.user_id,
        at_ms: now, original_allocation_ids: reversed, new_allocation_ids: [], reversed_amount: total, holdback_reversed: hb, cancelled_payouts: cancelled, clawback_ids: claims, policy_from: run.effective_policy_id, policy_to: null});
      return {subject: adjId, adjustment: this.adjustmentView(this.s.adjustments.get(adjId)), audit_summary: {run_id: run.run_id, kind: p.kind, reversed: total.toString(), claims: claims.length}};
    }
    // POLICY_CORRECTION: re-split the producers' total with a newer approved version of the same policy.
    ensure(typeof p.policy_id === 'string', 'POLICY_ID_REQUIRED', 400);
    const np = this.coopRecordOr404(this.s.policies, p.policy_id, actor, 'POLICY_NOT_FOUND'), cur = this.s.policies.get(run.effective_policy_id);
    ensure(np.status === 'ACTIVE' && np.lineage_id === cur.lineage_id && np.version > cur.version, 'CORRECTION_POLICY_NOT_A_NEWER_ACTIVE_VERSION', 409);
    ensure(run.status === 'ACTIVE' && asset.market_status === 'LISTABLE', 'RUN_NOT_ACTIVE', 409);
    ensure(!allocs.some(a => this.openPayoutOf(a)), 'RUN_HAS_OPEN_PAYOUTS', 409);
    const unpaid = new Map(), paid = new Map();
    let pool = 0n;
    for (const a of allocs) {
      if (a.status === 'ADJUSTED') continue;
      const m = a.status === 'RELEASED' ? paid : unpaid;
      m.set(a.producer_ref, (m.get(a.producer_ref) || 0n) + a.amount); pool += a.amount;
    }
    const target = new Map(largestRemainder(pool / run.unit, np.shares).map(x => [x.producer_ref, x.amount * run.unit]));
    const refs = [...new Set([...unpaid.keys(), ...paid.keys(), ...target.keys()])].sort();
    let freed = 0n, needed = 0n;
    const deltas = [], claimAmounts = [];
    for (const r of refs) {
      const t = target.get(r) || 0n, pd = paid.get(r) || 0n, up = unpaid.get(r) || 0n, u = t - pd;
      freed += up; if (u > 0n) needed += u; else if (u < 0n) claimAmounts.push([r, -u]);
      deltas.push({producer_ref: r, before: (up + pd).toString(), after: t.toString(), paid: pd.toString(), new_unpaid: (u > 0n ? u : 0n).toString(), recovery_claim: (u < 0n ? -u : 0n).toString()});
    }
    const shortfall = needed - freed;
    ensure(shortfall >= 0n, 'INTERNAL_CORRECTION_ARITHMETIC', 500);
    ensure(shortfall <= run.holdback_remaining, 'CORRECTION_SHORTFALL_EXCEEDS_HOLDBACK', 409);
    const postings = [], reversed = [], created = [];
    for (const a of allocs) if (a.status === 'ACCRUED' || a.status === 'RELEASABLE') {
      postings.push({account: ACCOUNTS.producer(a.producer_ref, a.status), instrument: a.currency, amount: -a.amount});
      tx.update(this.s.allocations, a.allocation_id, {status: 'ADJUSTED', adjusted_by: adjId}); reversed.push(a.allocation_id);
    }
    if (shortfall > 0n) postings.push({account: ACCOUNTS.dist(run.coop_tenant, 'HOLDBACK'), instrument: run.currency, amount: -shortfall});
    const releasable = Math.max(now, run.created_at_ms + np.hold_period_days * DAY_MS);
    for (const r of refs) {
      const u = (target.get(r) || 0n) - (paid.get(r) || 0n);
      if (u <= 0n) continue;
      postings.push({account: ACCOUNTS.producer(r, 'ACCRUED'), instrument: run.currency, amount: u});
      created.push(this.newAllocation(tx, {run_id: run.run_id, coop_tenant: run.coop_tenant, producer_ref: r, asset_id: run.asset_id, currency: run.currency, amount: u,
        bps: (np.shares.find(s => s.producer_ref === r) || {bps: 0}).bps, kind: 'CORRECTION', policy: np, rail: run.rail, value_rule: this.valueRuleFor(run.rail, np), releasable_at_ms: releasable, frozen: false, now, source_adjustment_id: adjId}));
    }
    this.dpost(tx, now, adjId, 'policy correction: re-split by the newer approved policy version', postings);
    const claims = claimAmounts.map(([r, amt]) => this.newClawback(tx, allocs.find(a => a.producer_ref === r && a.status === 'RELEASED'), amt, adjId, now));
    tx.update(this.s.runs, run.run_id, {effective_policy_id: np.policy_id, holdback_remaining: run.holdback_remaining - shortfall, allocation_ids: run.allocation_ids.concat(created),
      history: run.history.concat([{at: iso(now), status: run.status, note: 'POLICY_CORRECTION ' + cur.policy_id + ' v' + cur.version + ' -> ' + np.policy_id + ' v' + np.version + ' (' + adjId + ')'}])});
    tx.put(this.s.adjustments, adjId, {adjustment_id: adjId, kind: 'POLICY_CORRECTION', coop_tenant: run.coop_tenant, run_id: run.run_id, asset_id: run.asset_id, currency: run.currency, reason: p.reason,
      decided_by: actor.user_id, at_ms: now, original_allocation_ids: reversed, new_allocation_ids: created, reversed_amount: freed, holdback_used: shortfall, cancelled_payouts: [], clawback_ids: claims,
      policy_from: cur.policy_id, policy_to: np.policy_id, deltas});
    return {subject: adjId, adjustment: this.adjustmentView(this.s.adjustments.get(adjId)), audit_summary: {run_id: run.run_id, kind: 'POLICY_CORRECTION', from: cur.policy_id, to: np.policy_id}};
  },
  newClawback(tx, allocation, amount, adjId, now) {
    const id = makeId('clawback_id', this.next(tx, 'clawback'));
    tx.put(this.s.clawbacks, id, {clawback_id: id, coop_tenant: allocation.coop_tenant, producer_ref: allocation.producer_ref, allocation_id: allocation.allocation_id, run_id: allocation.run_id,
      currency: allocation.currency, amount, adjustment_id: adjId, status: 'RECORDED_SIMULATED_NOT_COLLECTED', created_at_ms: now,
      note: 'Simulated recovery claim. No collection, offset or legal claim is made by this sandbox; automatic offset against future allocations is not implemented.'});
    return id;
  },

  // ------------------------------------------------------------------ views (read-only)
  /** Amount in its unit plus a yen figure for producers. Only SIM-JPY is yen; the others are labelled assumptions. */
  amountView(amount, currency) {
    const yen = currency === 'SIM-USDC' ? displayValues(this.s.pricing, amount, currency).JPY : formatAmount(amount, currency);
    return {amount: formatAmount(amount, currency), currency, yen,
      yen_basis: currency === 'SIM-JPY' ? 'SIMULATED_YEN_LEDGER' : currency === 'SIM-JPYC' ? 'ASSUMED_1_SIM_JPYC_EQUALS_1_YEN_NOT_A_REDEMPTION' : 'ESTIMATE_VIA_USER_ASSUMPTION_FX_NOT_MARKET_DATA'};
  },
  producerView(prod) {
    const coop = this.tenants.get(prod.coop_tenant);
    return {producer_ref: prod.producer_ref, display_name: prod.display_name, coop_tenant: prod.coop_tenant, coop_display_name: coop ? coop.display_name : null, group_id: 'GRP:' + prod.coop_tenant,
      field_refs: prod.field_refs, status: prod.status, registered_at: iso(prod.registered_at_ms), linked_login: !!prod.account_tenant, synthetic: true,
      personal_data: 'NONE_STORED (no real name, address, bank account or field coordinates)'};
  },
  policyView(p) {
    return {policy_id: p.policy_id, lineage_id: p.lineage_id, version: p.version, coop_tenant: p.coop_tenant, status: p.status, asset_ids: p.asset_ids, deductions: p.deductions, shares: p.shares,
      membership: p.membership, hold_period_days: p.hold_period_days, value_date_rule: p.value_date_rule, payout_rails: p.payout_rails, weight_basis: p.weight_basis, policy_hash: p.policy_hash,
      supersedes: p.supersedes, superseded_by: p.superseded_by, created_by: p.created_by, created_at: iso(p.created_at_ms), approved_by: p.approved_by, approved_at: iso(p.approved_at_ms),
      approval_reason: p.approval_reason, note: p.note, assumptions: 'Deduction rates, hold period, value-date rule and rails are research assumptions set by the cooperative, not industry standards.'};
  },
  allocationView(a) {
    return Object.assign({allocation_id: a.allocation_id, run_id: a.run_id, producer_ref: a.producer_ref, asset_id: a.asset_id, kind: a.kind, bps: a.bps, status: a.status, frozen_from: a.frozen_from,
      policy_id: a.policy_id, policy_version: a.policy_version, policy_hash: a.policy_hash, rail: a.rail, value_rule: a.value_rule, payout_id: a.payout_id, releasable_at: iso(a.releasable_at_ms),
      created_at: iso(a.created_at_ms), released_at: iso(a.released_at_ms), adjusted_by: a.adjusted_by, source_adjustment_id: a.source_adjustment_id, freeze_periods: a.freeze_periods.map(f => ({from: iso(f.from), to: iso(f.to), reason: f.reason})),
      sealed_hash: a.sealed_hash}, this.amountView(a.amount, a.currency));
  },
  runView(run, {withAllocations = true} = {}) {
    const asset = this.s.assets.get(run.asset_id), f = x => formatAmount(x, run.currency);
    const v = {run_id: run.run_id, coop_tenant: run.coop_tenant, status: run.status, trigger: run.trigger, settlement_id: run.settlement_id, trade_id: run.trade_id, asset_id: run.asset_id, asset_title: asset.title,
      asset_market_status: asset.market_status, currency: run.currency, rail: run.rail, payout_unit: run.unit.toString(), policy_id: run.policy_id, policy_version: run.policy_version, policy_hash: run.policy_hash,
      effective_policy_id: run.effective_policy_id, evidence_package_hash: run.evidence_package_hash, method: run.method, input_hash: run.input_hash, output_hash: run.output_hash,
      amounts: {gross: f(run.gross), market_fee: f(run.market_fee), seller_receipt: f(run.seller_receipt), mrv_cost: f(run.mrv_cost), coop_fee: f(run.coop_fee), holdback: f(run.holdback),
        rounding_residual: f(run.rounding_residual), producer_pool: f(run.producer_pool), holdback_remaining: f(run.holdback_remaining), reserve_reversed: f(run.reserve_reversed)},
      holdback_state: run.holdback_state, zero_share_producers: run.zero_shares, created_at: iso(run.created_at_ms), history: run.history,
      conservation: 'gross = market_fee + seller_receipt; seller_receipt = mrv_cost + coop_fee + holdback + rounding_residual + producer_pool (exact minor units)'};
    if (withAllocations) v.allocations = run.allocation_ids.map(id => this.allocationView(this.s.allocations.get(id)));
    return v;
  },
  payoutView(p) {
    const r = RAILS[p.rail];
    return Object.assign({payout_id: p.payout_id, producer_ref: p.producer_ref, asset_id: p.asset_id, rail: p.rail, rail_label_ja: r.label_ja, value_rule: p.value_rule, cutoff_jst: p.cutoff_jst,
      value_date: p.value_date, calendar: p.calendar, status: p.status, hold_reason: p.hold_reason, allocation_ids: p.allocation_ids, attempts: p.attempts, executed_at: iso(p.executed_at_ms),
      paid_at: iso(p.paid_at_ms), in_flight_at_freeze: p.in_flight_at_freeze, history: p.history, sealed_hash: p.sealed_hash, simulated: true, real_payment: false,
      beneficiary_account: 'SIMULATED_ACCOUNT_NO_REAL_ACCOUNT'}, this.amountView(p.amount, p.currency));
  },
  adjustmentView(a) {
    const f = x => formatAmount(x, a.currency);
    return {adjustment_id: a.adjustment_id, kind: a.kind, run_id: a.run_id, asset_id: a.asset_id, currency: a.currency, reason: a.reason, decided_by: a.decided_by, at: iso(a.at_ms),
      original_allocation_ids: a.original_allocation_ids, new_allocation_ids: a.new_allocation_ids, reversed_amount: f(a.reversed_amount), holdback_reversed: a.holdback_reversed !== undefined ? f(a.holdback_reversed) : null,
      holdback_used: a.holdback_used !== undefined ? f(a.holdback_used) : null, cancelled_payouts: a.cancelled_payouts, clawback_ids: a.clawback_ids, policy_from: a.policy_from, policy_to: a.policy_to,
      deltas: a.deltas || null, original_records_unchanged: true};
  },
  clawbackView(c) { return Object.assign({clawback_id: c.clawback_id, producer_ref: c.producer_ref, allocation_id: c.allocation_id, run_id: c.run_id, adjustment_id: c.adjustment_id, status: c.status, created_at: iso(c.created_at_ms), note: c.note}, this.amountView(c.amount, c.currency)); },
  coopScope(actor, rec) { return isStaff(actor) || (actor.roles.includes('COOP_ADMIN') && rec.coop_tenant === actor.tenant_id); },
  listProducers(actor) { return [...this.s.producers.values()].filter(p => this.coopScope(actor, p)).map(p => this.producerView(p)); },
  listPolicies(actor) { return [...this.s.policies.values()].filter(p => this.coopScope(actor, p)).map(p => this.policyView(p)).reverse(); },
  listRuns(actor) { return [...this.s.runs.values()].filter(r => this.coopScope(actor, r)).map(r => this.runView(r, {withAllocations: false})).reverse(); },
  getRun(id, actor) { return this.runView(this.coopRecordOr404(this.s.runs, id, actor, 'RUN_NOT_FOUND')); },
  listPayouts(actor) { return [...this.s.payouts.values()].filter(p => this.coopScope(actor, p)).map(p => this.payoutView(p)).reverse(); },
  listAdjustments(actor) {
    return {adjustments: [...this.s.adjustments.values()].filter(a => this.coopScope(actor, a)).map(a => this.adjustmentView(a)).reverse(),
      clawbacks: [...this.s.clawbacks.values()].filter(c => this.coopScope(actor, c)).map(c => this.clawbackView(c)).reverse()};
  },
  /** Payouts by value date: what is scheduled, held or waiting for an arrival notice. */
  payoutSchedule(actor, now = this.clock()) {
    const today = localParts(DEFAULT_CALENDAR, now).date, days = new Map();
    for (const p of this.s.payouts.values()) {
      if (!this.coopScope(actor, p) || !OPEN_PAYOUT.has(p.status)) continue;
      (days.get(p.value_date) || days.set(p.value_date, []).get(p.value_date)).push(this.payoutView(p));
    }
    return {today, calendar: {calendar_id: DEFAULT_CALENDAR.calendar_id, version: DEFAULT_CALENDAR.version, hash: DEFAULT_CALENDAR.hash, synthetic: DEFAULT_CALENDAR.synthetic, verification: DEFAULT_CALENDAR.verification},
      days: [...days.keys()].sort().map(d => ({value_date: d, business_day: isBusinessDay(DEFAULT_CALENDAR, d), due: d <= today, payouts: days.get(d)}))};
  },
  /** One producer's statement (the producer's own login, the producer's cooperative, or market staff). */
  statement(ref, actor, now = this.clock()) {
    const prod = this.producerOr404(ref, actor), lines = [], totals = {};
    for (const id of this.s.allocIdsByProducer.get(prod.producer_ref) || []) {
      const a = this.s.allocations.get(id), run = this.s.runs.get(a.run_id), asset = this.s.assets.get(a.asset_id), pay = a.payout_id ? this.s.payouts.get(a.payout_id) : null;
      const t = totals[a.currency] || (totals[a.currency] = {planned: 0n, releasable: 0n, scheduled: 0n, paid: 0n, frozen: 0n, adjusted: 0n});
      const bucket = a.status === 'RELEASED' ? 'paid' : a.status === 'FROZEN' ? 'frozen' : a.status === 'ADJUSTED' ? 'adjusted' : a.payout_id ? 'scheduled' : a.status === 'RELEASABLE' ? 'releasable' : 'planned';
      t[bucket] += a.amount;
      const open = [...this.s.reverifications.values()].filter(r => r.asset_id === a.asset_id && r.status === 'OPEN');
      lines.push(Object.assign(this.allocationView(a), {asset_title: asset.title, asset_market_status: asset.market_status, trade_id: run.trade_id, settlement_id: run.settlement_id,
        evidence_package_hash: run.evidence_package_hash, basis: {gross: formatAmount(run.gross, run.currency), market_fee: formatAmount(run.market_fee, run.currency), seller_receipt: formatAmount(run.seller_receipt, run.currency),
          mrv_cost: formatAmount(run.mrv_cost, run.currency), coop_fee: formatAmount(run.coop_fee, run.currency), holdback: formatAmount(run.holdback, run.currency), rounding_residual: formatAmount(run.rounding_residual, run.currency),
          producer_pool: formatAmount(run.producer_pool, run.currency), method: run.method, my_bps: a.bps},
        payout: pay ? {payout_id: pay.payout_id, status: pay.status, rail: pay.rail, rail_label_ja: RAILS[pay.rail].label_ja, value_date: pay.value_date, paid_at: iso(pay.paid_at_ms)} : null,
        hold: a.status === 'FROZEN' ? {reasons: asset.suspension ? asset.suspension.reasons.map(r => ({event_id: r.event_id, event_type: r.event_type, at: r.at})) : [], asset_market_status: asset.market_status,
          reverification: open.map(r => ({request_id: r.request_id, status: r.status, requires_human: r.requires_human, unmet: this.unmetPreconditions(r, asset, now).unmet}))} : null}));
    }
    const claims = [...this.s.clawbacks.values()].filter(c => c.producer_ref === prod.producer_ref).map(c => this.clawbackView(c));
    const body = {producer: this.producerView(prod), lines, recovery_claims: claims,
      totals: Object.fromEntries(Object.entries(totals).map(([c, t]) => [c, Object.fromEntries(Object.entries(t).map(([k, v]) => [k, this.amountView(v, c)]))]))};
    return Object.assign(body, {statement_hash: hashObject(body), generated_at: iso(now), notice: STATEMENT_NOTICE, certification_status: 'NOT_CERTIFIED', tax_document: false});
  },
  myStatements(actor, now = this.clock()) {
    ensure(actor.roles.includes('PRODUCER'), 'ROLE_BLOCKED', 403);
    return [...this.s.producers.values()].filter(p => p.account_tenant === actor.tenant_id).map(p => this.statement(p.producer_ref, actor, now));
  },
  /** Staff view: frozen allocations grouped by asset, with the reason and the conditions to resume. */
  frozenAllocations(now = this.clock()) {
    const groups = new Map();
    for (const a of this.s.allocations.values()) {
      if (a.status !== 'FROZEN') continue;
      const g = groups.get(a.asset_id) || groups.set(a.asset_id, {producers: new Set(), runs: new Set(), payouts: new Set(), unpaid: {}, allocations: 0}).get(a.asset_id);
      g.producers.add(a.producer_ref); g.runs.add(a.run_id); if (a.payout_id) g.payouts.add(a.payout_id); g.allocations++;
      g.unpaid[a.currency] = (g.unpaid[a.currency] || 0n) + a.amount;
    }
    return [...groups].map(([assetId, g]) => {
      const asset = this.s.assets.get(assetId), open = [...this.s.reverifications.values()].filter(r => r.asset_id === assetId && r.status === 'OPEN');
      return {asset_id: assetId, asset_title: asset.title, asset_market_status: asset.market_status, suspension: asset.suspension, affected_producers: [...g.producers].sort(), runs: [...g.runs],
        held_payouts: [...g.payouts], frozen_allocations: g.allocations, unpaid_frozen: Object.fromEntries(Object.entries(g.unpaid).map(([c, v]) => [c, this.amountView(v, c)])),
        resume_conditions: open.map(r => ({request_id: r.request_id, requires_human: r.requires_human, preconditions: r.preconditions, unmet: this.unmetPreconditions(r, asset, now).unmet})),
        adjustments: [...this.s.adjustments.values()].filter(x => x.asset_id === assetId).map(x => x.adjustment_id),
        next_step: asset.market_status === 'DELISTED' ? 'COOP_ADJUSTMENT_REQUIRED' : 'RESUMES_AUTOMATICALLY_WHEN_THE_ASSET_IS_RESUMED'};
    });
  },

  // ------------------------------------------------------------------ invariants
  /**
   * Recompute every distribution balance from the records and compare it with the ledger, plus the
   * conservation, uniqueness, immutability, pinning, referential and no-pay-while-frozen rules.
   */
  distributionInvariants(problems) {
    const L = this.s.ledger, expected = new Map(), add = (acct, cur, v) => { const k = acct + '|' + cur; expected.set(k, (expected.get(k) || 0n) + v); };
    const settlementsWithRun = new Map();
    for (const run of this.s.runs.values()) {
      const st = this.s.settlements.get(run.settlement_id);
      if (!st || st.status !== 'SETTLED' || run.created_at_ms < st.settled_at_ms) problems.push('DIST_RUN_FROM_UNSETTLED:' + run.run_id);
      if (st && st.seller_receives !== run.seller_receipt) problems.push('DIST_RUN_RECEIPT_MISMATCH:' + run.run_id);
      settlementsWithRun.set(run.settlement_id, (settlementsWithRun.get(run.settlement_id) || 0) + 1);
      if (run.gross !== run.market_fee + run.seller_receipt) problems.push('DIST_GROSS:' + run.run_id);
      let primary = 0n, live = 0n;
      for (const id of run.allocation_ids) {
        const a = this.s.allocations.get(id);
        if (!a || a.run_id !== run.run_id) { problems.push('DIST_RUN_ALLOCATION_REF:' + run.run_id); continue; }
        if (a.kind === 'PRIMARY') primary += a.amount;
        if (a.status !== 'ADJUSTED') live += a.amount;
      }
      if (run.seller_receipt !== run.mrv_cost + run.coop_fee + run.holdback + run.rounding_residual + run.producer_pool || primary !== run.producer_pool) problems.push('DIST_CONSERVATION_AT_CREATION:' + run.run_id);
      if (live + run.holdback_remaining + run.reserve_reversed + run.mrv_cost + run.coop_fee + run.rounding_residual !== run.seller_receipt) problems.push('DIST_CONSERVATION_NOW:' + run.run_id);
      for (const [b, v] of [['MRV_COST', run.mrv_cost], ['COOP_FEE', run.coop_fee], ['ROUNDING', run.rounding_residual], ['HOLDBACK', run.holdback_remaining], ['ADJUSTMENT_RESERVE', run.reserve_reversed]]) add(ACCOUNTS.dist(run.coop_tenant, b), run.currency, v);
      const pol = this.s.policies.get(run.policy_id);
      if (!pol || pol.policy_hash !== run.policy_hash) problems.push('DIST_POLICY_PIN:' + run.run_id);
    }
    for (const [stl, n] of settlementsWithRun) if (n > 1 || this.s.runBySettlement.get(stl) === undefined) problems.push('DIST_DOUBLE_DISTRIBUTION:' + stl);
    for (const a of this.s.allocations.values()) {
      if (a.amount <= 0n) problems.push('DIST_NON_POSITIVE_ALLOCATION:' + a.allocation_id);
      if (!this.s.producers.has(a.producer_ref)) problems.push('DIST_UNKNOWN_PRODUCER:' + a.allocation_id);
      const pay = a.payout_id ? this.s.payouts.get(a.payout_id) : null;
      if (a.payout_id && (!pay || !pay.allocation_ids.includes(a.allocation_id))) problems.push('DIST_PAYOUT_REF:' + a.allocation_id);
      if (a.status === 'ACCRUED' && a.payout_id) problems.push('DIST_ACCRUED_IN_PAYOUT:' + a.allocation_id);
      if (pay && OPEN_PAYOUT.has(pay.status)) add(ACCOUNTS.payout(pay.payout_id), a.currency, a.amount);
      else if (a.status === 'RELEASED') add(ACCOUNTS.producer(a.producer_ref, 'PAID'), a.currency, a.amount);
      else if (UNPAID.has(a.status)) add(ACCOUNTS.producer(a.producer_ref, a.status), a.currency, a.amount);
      if (a.status === 'RELEASED' && (a.sealed_hash !== sealOf(a) || !pay || pay.status !== 'PAID')) problems.push('DIST_RELEASED_RECORD_CHANGED:' + a.allocation_id);
      if (a.status === 'ADJUSTED' && !(a.adjusted_by && this.s.adjustments.has(a.adjusted_by) && this.s.adjustments.get(a.adjusted_by).original_allocation_ids.includes(a.allocation_id))) problems.push('DIST_ADJUSTED_WITHOUT_ENTRY:' + a.allocation_id);
      if (a.source_adjustment_id && !(this.s.adjustments.has(a.source_adjustment_id) && this.s.adjustments.get(a.source_adjustment_id).new_allocation_ids.includes(a.allocation_id))) problems.push('DIST_CORRECTION_REF:' + a.allocation_id);
      const pol = this.s.policies.get(a.policy_id);
      if (!pol || pol.policy_hash !== a.policy_hash || pol.version !== a.policy_version) problems.push('DIST_ALLOCATION_POLICY_PIN:' + a.allocation_id);
      if (a.status === 'FROZEN' && (!a.freeze_periods.length || a.freeze_periods[a.freeze_periods.length - 1].to !== null)) problems.push('DIST_FROZEN_WITHOUT_OPEN_PERIOD:' + a.allocation_id);
    }
    for (const p of this.s.payouts.values()) {
      let sum = 0n;
      for (const id of p.allocation_ids) {
        const a = this.s.allocations.get(id);
        if (!a) { problems.push('DIST_PAYOUT_ALLOCATION_MISSING:' + p.payout_id); continue; }
        sum += a.amount;
        // No payout while frozen: no freeze period of any of its allocations covers the execution time.
        if (p.executed_seq !== null && a.freeze_periods.some(f => f.from_seq <= p.executed_seq && (f.to_seq === null || p.executed_seq < f.to_seq))) problems.push('DIST_PAID_WHILE_FROZEN:' + p.payout_id);
        if (OPEN_PAYOUT.has(p.status) && a.payout_id !== p.payout_id) problems.push('DIST_PAYOUT_ALLOCATION_DETACHED:' + p.payout_id);
      }
      if (sum !== p.amount) problems.push('DIST_PAYOUT_AMOUNT:' + p.payout_id);
      if (p.status === 'PAID' && p.sealed_hash !== payoutSealOf(p)) problems.push('DIST_PAID_PAYOUT_CHANGED:' + p.payout_id);
      if (p.amount % p.unit !== 0n) problems.push('DIST_PAYOUT_NOT_WHOLE_UNIT:' + p.payout_id);
    }
    // At most one open payout per allocation (idempotent instructions).
    const inOpen = new Map();
    for (const p of this.s.payouts.values()) if (OPEN_PAYOUT.has(p.status)) for (const id of p.allocation_ids) inOpen.set(id, (inOpen.get(id) || 0) + 1);
    for (const [id, n] of inOpen) if (n > 1) problems.push('DIST_ALLOCATION_IN_TWO_PAYOUTS:' + id);
    for (const adj of this.s.adjustments.values()) {
      if (!this.s.runs.has(adj.run_id)) problems.push('DIST_ADJUSTMENT_RUN_REF:' + adj.adjustment_id);
      for (const id of adj.original_allocation_ids) { const a = this.s.allocations.get(id); if (!a || a.status !== 'ADJUSTED' || a.adjusted_by !== adj.adjustment_id) problems.push('DIST_ADJUSTMENT_ORIGINAL_REF:' + adj.adjustment_id); }
      for (const id of adj.new_allocation_ids) { const a = this.s.allocations.get(id); if (!a || a.source_adjustment_id !== adj.adjustment_id) problems.push('DIST_ADJUSTMENT_NEW_REF:' + adj.adjustment_id); }
      for (const id of adj.clawback_ids) if (!this.s.clawbacks.has(id)) problems.push('DIST_ADJUSTMENT_CLAIM_REF:' + adj.adjustment_id);
    }
    for (const p of this.s.policies.values()) {
      if (p.policy_hash !== policyHashOf(p)) problems.push('DIST_POLICY_CHANGED:' + p.policy_id);
      if (p.status === 'ACTIVE' && p.approved_by === p.created_by) problems.push('DIST_POLICY_SELF_APPROVED:' + p.policy_id);
    }
    // Ledger: every DIST:, PRODUCER: and PAYOUT: balance equals the records.
    for (const [k, v] of L.balances) if (/^(DIST|PRODUCER|PAYOUT):/.test(k) && v !== (expected.get(k) || 0n)) problems.push('DIST_LEDGER_MISMATCH:' + k);
    for (const [k, v] of expected) if (v !== 0n && L.balances.get(k) === undefined) problems.push('DIST_LEDGER_MISSING:' + k);
    return {runs: this.s.runs.size, allocations: this.s.allocations.size, payouts: this.s.payouts.size, adjustments: this.s.adjustments.size};
  }
};

const railMap = {type: 'object', properties: Object.fromEntries(['SIM-JPY', 'SIM-JPYC', 'SIM-USDC'].map(c => [c, {type: 'string', enum: RAIL_IDS}]))};
const reason = {type: 'string', minLength: 10, maxLength: 1000};

export const DISTRIBUTION_COMMANDS = {
  REGISTER_PRODUCER: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['display_name'], properties: {display_name: {type: 'string', pattern: SYNTHETIC_NAME, minLength: 3, maxLength: 60},
    account_tenant: {type: 'string', maxLength: 40}, field_refs: {type: 'array', maxItems: 20, items: {type: 'string', pattern: '^FLDREF-[0-9a-f]{16}$'}}}},
    run(tx, actor, p, now) {
      // Digits in long runs look like phone or account numbers; this sandbox stores none.
      ensure(!/[0-9０-９]{7,}/.test(p.display_name.replace(/[\s\-－ー‐()（）.+]/g, '')), 'PRODUCER_PERSONAL_DATA_SUSPECTED', 400);
      if (p.account_tenant !== undefined) {
        const t = this.tenants.get(p.account_tenant);
        ensure(t && t.kind === 'PRODUCER', 'ACCOUNT_TENANT_NOT_A_PRODUCER_TENANT', 409);
      }
      const ref = makeId('producer_ref', this.next(tx, 'producer'));
      tx.put(this.s.producers, ref, {producer_ref: ref, coop_tenant: actor.tenant_id, display_name: p.display_name, account_tenant: p.account_tenant || null,
        field_refs: (p.field_refs || []).slice().sort(), status: 'ACTIVE', registered_by: actor.user_id, registered_at_ms: now});
      return {subject: ref, producer: this.producerView(this.s.producers.get(ref)), audit_summary: {producer_ref: ref, linked_login: !!p.account_tenant}};
    }},
  CREATE_DISTRIBUTION_POLICY: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['asset_ids', 'deductions', 'shares', 'hold_period_days', 'value_date_rule'], properties: {
    asset_ids: {type: 'array', minItems: 1, maxItems: 50, items: S.id('AST')},
    deductions: {type: 'object', required: ['mrv_cost_bps', 'coop_fee_bps', 'holdback_bps'], properties: {mrv_cost_bps: {type: 'integer', minimum: 0, maximum: 10000}, coop_fee_bps: {type: 'integer', minimum: 0, maximum: 10000}, holdback_bps: {type: 'integer', minimum: 0, maximum: 10000}}},
    shares: {type: 'array', minItems: 1, maxItems: 10000, items: {type: 'object', required: ['producer_ref', 'bps'], properties: {producer_ref: S.id('PRD'), bps: {type: 'integer', minimum: 1, maximum: 10000}}}},
    hold_period_days: {type: 'integer', minimum: 0, maximum: 90}, value_date_rule: {type: 'string', enum: ['T0', 'T1']}, payout_rails: railMap,
    supersedes_policy_id: S.id('DPL'), note: {type: 'string', maxLength: 500}}},
    run(tx, actor, p, now) {
      const coop = actor.tenant_id, terms = normalisePolicyTerms(p), assetIds = [...new Set(p.asset_ids)].sort();
      for (const id of assetIds) { const a = this.s.assets.get(id); if (!a || a.owner_tenant !== coop) fail('ASSET_NOT_FOUND', 404); ensure(a.market_status !== 'DELISTED', 'ASSET_DELISTED', 409); }
      for (const s of terms.shares) { const prod = this.s.producers.get(s.producer_ref); if (!prod || prod.coop_tenant !== coop) fail('UNKNOWN_PRODUCER:' + s.producer_ref, 409); }
      const rails = {};
      for (const c of ['SIM-JPY', 'SIM-JPYC', 'SIM-USDC']) { const r = (p.payout_rails && p.payout_rails[c]) || DEFAULT_RAIL[c]; payoutUnit(r, c); rails[c] = r; }
      let lineage, version = 1, supersedes = null;
      if (p.supersedes_policy_id) {
        const prev = this.coopRecordOr404(this.s.policies, p.supersedes_policy_id, actor, 'POLICY_NOT_FOUND');
        ensure(prev.status === 'ACTIVE', 'SUPERSEDED_POLICY_NOT_ACTIVE', 409);
        lineage = prev.lineage_id; version = Math.max(...[...this.s.policies.values()].filter(x => x.lineage_id === prev.lineage_id).map(x => x.version)) + 1; supersedes = prev.policy_id;
      }
      const id = makeId('policy_id', this.next(tx, 'policy'));
      // Membership: evidence only confirms that a producer's field reference appears behind the asset. It never sets a weight.
      const fieldRefs = new Set(assetIds.map(a => this.s.assets.get(a).permanent_field_ref).filter(Boolean));
      const membership = terms.shares.map(s => ({producer_ref: s.producer_ref, basis: this.s.producers.get(s.producer_ref).field_refs.some(f => fieldRefs.has(f)) ? 'FIELD_REF_IN_ASSET_EVIDENCE' : 'DECLARED_BY_SELLER_ONLY'}));
      const policy = {policy_id: id, lineage_id: lineage || id, version, coop_tenant: coop, asset_ids: assetIds, deductions: terms.deductions, shares: terms.shares, membership,
        hold_period_days: p.hold_period_days, value_date_rule: p.value_date_rule, payout_rails: rails, supersedes, superseded_by: null, weight_basis: 'DECLARED_BY_SELLER_NOT_RESEARCH_ESTIMATE',
        status: 'DRAFT', note: p.note || null, created_by: actor.user_id, created_at_ms: now, approved_by: null, approved_at_ms: null, approval_reason: null};
      policy.policy_hash = policyHashOf(policy);
      tx.put(this.s.policies, id, policy);
      return {subject: id, policy: this.policyView(policy), audit_summary: {policy_id: id, version, lineage: policy.lineage_id, policy_hash: policy.policy_hash, shares: terms.shares.length}};
    }},
  APPROVE_DISTRIBUTION_POLICY: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['policy_id', 'reason'], properties: {policy_id: S.id('DPL'), reason}},
    run(tx, actor, p, now) {
      const pol = this.coopRecordOr404(this.s.policies, p.policy_id, actor, 'POLICY_NOT_FOUND');
      ensure(pol.status === 'DRAFT', 'POLICY_NOT_DRAFT', 409);
      ensure(pol.created_by !== actor.user_id, 'APPROVER_MUST_DIFFER_FROM_CREATOR', 409);
      ensure(pol.policy_hash === policyHashOf(pol), 'POLICY_HASH_MISMATCH', 409);
      for (const id of pol.asset_ids) { const a = this.s.assets.get(id); ensure(a.market_status !== 'DELISTED', 'ASSET_DELISTED', 409);
        const cur = this.s.policyByAsset.get(id); if (cur && cur !== pol.supersedes) fail('ASSET_ALREADY_HAS_ACTIVE_POLICY:' + id, 409); }
      if (pol.supersedes) {
        const prev = this.s.policies.get(pol.supersedes);
        ensure(prev.status === 'ACTIVE', 'SUPERSEDED_POLICY_NOT_ACTIVE', 409);
        tx.update(this.s.policies, prev.policy_id, {status: 'SUPERSEDED', superseded_by: pol.policy_id});
        for (const id of prev.asset_ids) if (this.s.policyByAsset.get(id) === prev.policy_id) tx.delete(this.s.policyByAsset, id);
      }
      tx.update(this.s.policies, pol.policy_id, {status: 'ACTIVE', approved_by: actor.user_id, approved_at_ms: now, approval_reason: p.reason});
      for (const id of pol.asset_ids) tx.put(this.s.policyByAsset, id, pol.policy_id);
      return {subject: pol.policy_id, policy: this.policyView(this.s.policies.get(pol.policy_id)), audit_summary: {policy_id: pol.policy_id, version: pol.version, policy_hash: pol.policy_hash, created_by: pol.created_by}};
    }},
  DISTRIBUTE_SETTLEMENT: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['settlement_id'], properties: {settlement_id: S.id('STL')}},
    run(tx, actor, p, now) {
      const st = this.s.settlements.get(p.settlement_id);
      if (!st || st.seller_tenant !== actor.tenant_id) fail('SETTLEMENT_NOT_FOUND', 404);
      const pid = this.s.policyByAsset.get(st.asset_id), pol = pid && this.s.policies.get(pid);
      ensure(pol && pol.status === 'ACTIVE' && pol.coop_tenant === actor.tenant_id, 'NO_ACTIVE_POLICY_FOR_ASSET', 409);
      const run = this.createRun(tx, st, pol, now, 'MANUAL_FOR_EARLIER_SETTLEMENT');
      return {subject: run.run_id, run: this.runView(run), audit_summary: {settlement_id: st.settlement_id, run_id: run.run_id, frozen: run.status === 'FROZEN'}};
    }},
  PREPARE_PAYOUTS: {roles: ['COOP_ADMIN'], schema: {type: 'object', properties: {currency: {type: 'string', enum: SETTLEMENT_CURRENCIES}}}, run(tx, actor, p, now) { return this.preparePayouts(tx, actor, p, now); }},
  EXECUTE_DUE_PAYOUTS: {roles: ['COOP_ADMIN'], schema: {type: 'object', properties: {}}, run(tx, actor, p, now) { return this.executeDuePayouts(tx, actor, p, now); }},
  CONFIRM_PAYOUT_ARRIVAL: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['payout_id'], properties: {payout_id: S.id('PAY')}},
    run(tx, actor, p, now) {
      const pay = this.coopRecordOr404(this.s.payouts, p.payout_id, actor, 'PAYOUT_NOT_FOUND');
      ensure(pay.status === 'SENT_AWAITING_ARRIVAL', 'PAYOUT_NOT_AWAITING_ARRIVAL', 409);
      this.completePayout(tx, pay.payout_id, now, 'simulated arrival notice recorded' + (pay.in_flight_at_freeze ? ' (sent before the freeze)' : ''));
      return {subject: pay.payout_id, payout: this.payoutView(this.s.payouts.get(pay.payout_id)), audit_summary: {payout_id: pay.payout_id, in_flight_at_freeze: pay.in_flight_at_freeze}};
    }},
  RETURN_PAYOUT: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['payout_id', 'reason'], properties: {payout_id: S.id('PAY'), reason}}, run(tx, actor, p, now) { return this.returnPayout(tx, actor, p, now); }},
  RELEASE_HOLDBACK: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['run_id', 'reason'], properties: {run_id: S.id('DRN'), reason}}, run(tx, actor, p, now) { return this.releaseHoldback(tx, actor, p, now); }},
  ADJUST_DISTRIBUTION: {roles: ['COOP_ADMIN'], schema: {type: 'object', required: ['run_id', 'kind', 'reason'], properties: {run_id: S.id('DRN'), kind: {type: 'string', enum: ['DELIST_REVERSAL', 'POLICY_CORRECTION']},
    policy_id: S.id('DPL'), reason: {type: 'string', minLength: 20, maxLength: 2000}}}, run(tx, actor, p, now) { return this.adjustDistribution(tx, actor, p, now); }},
  SET_PAYOUT_FAILURE: {roles: ['MARKET_ADMIN'], schema: {type: 'object', required: ['rail', 'count'], properties: {rail: {type: 'string', enum: RAIL_IDS}, count: {type: 'integer', minimum: 0, maximum: 100}}},
    run(tx, actor, p) { tx.setVar(this.s.payoutFailure, p.rail, p.count); return {subject: 'payout-failure:' + p.rail, count: p.count}; }}
};
