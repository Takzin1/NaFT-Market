// Phase IV fault schedule. Seeded random interleavings of DvP commands and faults, with the safety properties checked
// after every step:
//   - delayed, duplicated, reordered and contradicting provider notices; reorganisations; timeouts and unknown outcomes;
//   - journal write failures (a failed fsync or a partial write) and crashes with a torn tail, followed by a restart;
//   - "external success, internal failure": the provider has finished, but the market failed to record the notice;
//   - halts and participant restrictions while settlements are in flight; reconciliation runs; two-person resolutions.
// The mock providers stand for external systems: they keep their state across market restarts.
//
// Properties (P1-P8) are named where they are checked. A finding of this test is a bug in the market, never a reason to
// relax a property. The run is deterministic per seed; NFTM_FAULT_SEEDS and NFTM_FAULT_STEPS raise the budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync, appendFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal} from '../../packages/market-core/journal.mjs';
import {SETTLEMENT_NOTICE_SOURCE, DVP_LIMITS} from '../../packages/market-core/settlement-service.mjs';
import {canTransition, isTerminal, IN_FLIGHT, PRE_EXECUTION, DVP_STATES} from '../../packages/settlement-engine/dvp.mjs';
import {createMockProviderSet} from '../../adapters/settlement-providers/mock-providers.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {TENANTS, actorOf, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {A, T0, fixtures} from '../helpers.mjs';
import {startApp} from '../http-helpers.mjs';
import {settlementNoticeKey} from '../../apps/market-api/server.mjs';
import {signEvent} from '../../packages/risk-engine/risk.mjs';

const SEEDS = Number(process.env.NFTM_FAULT_SEEDS || 4), STEPS = Number(process.env.NFTM_FAULT_STEPS || 200);
const source = {user_id: SETTLEMENT_NOTICE_SOURCE, tenant_id: 'INTERNAL', roles: ['INTERNAL_EVENT_SOURCE']};
const peer = actorOf('u-risk-appeal');
const EVIDENCE = 'e'.repeat(64);
const REVIEW = {reason: 'SIGNAL_REVIEW', evidence_reference: EVIDENCE, risk_classification: 'LOW'};
const PARTIES = ['SYN-P-U-BUYER-FOOD', 'SYN-P-U-SELLER-FARM'];
const METHODS = ['INTERNAL_ATOMIC', 'ESCROW', 'EXTERNAL_REGISTRY', 'ONCHAIN_LOCAL'];
// Weighted towards progress, so that every kind of outcome is reached in a short run.
const SCENARIOS = ['ACCEPT', 'INCLUDE', 'INCLUDE', 'CONFIRM', 'CONFIRM', 'FINALIZE', 'FINALIZE', 'FINALIZE', 'FINALIZE', 'REJECT', 'REVERT_FINAL', 'TIMEOUT',
  'UNKNOWN', 'REORG', 'DUPLICATE', 'REORDER', 'CONFLICT', 'AMOUNT_MISMATCH', 'DOUBLE_PAY', 'UNKNOWN_TX'];
const ACTIONS = [['propose', 12], ['accept', 12], ['execute', 12], ['cancel', 2], ['provider', 20], ['deliver', 20], ['outbox', 2], ['time', 5], ['halt', 2],
  ['restrict', 2], ['reconcile', 3], ['resolve', 7], ['crash', 3], ['appendFault', 4]];
// Allowed causes of a transition into FAILED: definitive evidence from the provider, or two people. Never a timeout or an unknown outcome.
const FAILED_CAUSE = /^(NOTICE:(REJECTED|REVERTED_FINAL):|RECONCILIATION_DEFINITIVE_FAILURE:|TWO_PERSON_RESOLUTION:)/;
// Allowed causes of leaving RECONCILIATION_REQUIRED: the provider's own definitive evidence (final, or a definitive failure),
// a reconciliation finding, or two people. Never another timeout, an unknown outcome or an in-flight notice.
const LEAVE_REVIEW_CAUSE = /^(NOTICE:(CONFIRMED|FINALIZED|REJECTED|REVERTED_FINAL):|RECONCILIATION_FINAL_EVIDENCE:|RECONCILIATION_DEFINITIVE_FAILURE:|TWO_PERSON_RESOLUTION:)/;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const plain = x => JSON.parse(JSON.stringify(x, (k, v) => typeof v === 'bigint' ? v.toString() + 'n' : v instanceof Map ? [...v] : v));
/** Everything a restart must reproduce exactly. */
const digest = m => hashObject(plain({d: [...m.s.dvpSettlements], n: [...m.s.dvpNotices], x: [...m.s.dvpExceptions], r: [...m.s.dvpReconciliations], e: [...m.s.dvpExternalRefs],
  b: [...m.s.ledger.balances], le: m.s.ledger.entries.length, a: m.s.audit.head, c: m.s.counters, i: [...m.s.idempotency.keys()], h: m.s.market.halted, j: m.journal.head}));
const eio = code => Object.assign(new Error(code), {code});

async function world(seed) {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-dvp-faults-'));
  const rng = mulberry32(seed), pick = xs => xs[Math.floor(rng() * xs.length)];
  const clock = {now: T0};
  const real = {openSync, writeSync, fsyncSync, closeSync, ftruncateSync, fstatSync};
  const fault = {armed: null, fired: false};
  const fire = () => { fault.armed = null; fault.fired = true; };
  const io = {...real,
    writeSync: (fd, b, o, l) => { if (fault.armed === 'PARTIAL') { fire(); real.writeSync(fd, b, o, Math.floor(l / 2)); throw eio('EIO'); } return real.writeSync(fd, b, o, l); },
    fsyncSync: fd => { if (fault.armed === 'FSYNC') { fire(); throw eio('EIO'); } return real.fsyncSync(fd); }};
  // A crashed writer leaves its lock behind; the restarted process sees it as stale (the probe says the old pid is gone).
  const open = () => { const journal = new FileJournal(dir, {io, isProcessAlive: () => false}); return new MarketService({tenants: TENANTS, config: {institutional: true}, journal, clock: () => clock.now}); };
  let market = open();
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  const providers = createMockProviderSet();
  return {dir, rng, pick, clock, fault, providers, get market() { return market; }, restart() { market = open(); return market; }};
}

async function runSchedule(seed) {
  const w = await world(seed), {rng, pick, clock, fault, providers} = w;
  const stats = Object.fromEntries(ACTIONS.map(([a]) => [a, 0]));
  const outcomes = {refused: 0, journal_failures: 0, restarts: 0, torn_tails: 0, notices_applied: 0, notices_redelivered_after_failure: 0, internal_failure_after_external_final: 0};
  const refusals = {};
  const inbox = [];                       // notices "in the network": delivered later, possibly twice, in any order
  const seen = new Map();                 // dvp_id -> {history, instruction_id}
  const lostFinals = new Set();           // dvp ids whose final notice failed to record while the provider was final
  let n = 0, mustRestart = false;
  const key = () => 'fs-' + seed + '-' + String(++n).padStart(6, '0');

  const exec = (actor, type, payload, k = key()) => {
    try { return {ok: true, result: w.market.execute(actor, {type, payload, idempotency_key: k})}; }
    catch (e) {
      // Only refusals of the market are expected. A JavaScript error or a journal failure that was not injected is a bug.
      assert.ok(typeof e.code === 'string' && Number.isInteger(e.status), 'unexpected error in ' + type + ': ' + (e.stack || e));
      if (e.code === 'JOURNAL_UNAVAILABLE') { assert.ok(fault.fired || mustRestart, 'journal failure without an injected fault'); mustRestart = true; }
      else { outcomes.refused++; refusals[type + ':' + e.code] = (refusals[type + ':' + e.code] || 0) + 1; }
      return {ok: false, code: e.code};
    }
  };
  const ingest = body => exec(source, 'INGEST_SETTLEMENT_NOTICE', {body}, 'stn-' + hashObject(body).slice(0, 40));
  const settlements = pred => [...w.market.s.dvpSettlements.values()].filter(pred);
  const instructionOf = st => ({provider_id: st.provider_id, dvp_id: st.dvp_id, instruction_id: st.instruction.instruction_id, amount_minor: st.buyer_pays.toString(), quantity_atoms: st.quantity.toString(), participant_ref: null});
  const lastSequence = id => Math.max(0, ...[...w.market.s.dvpNotices.values()].filter(x => x.dvp_id === id).map(x => x.sequence));
  // The provider's own final record, compared on the fields its layer reports (a registry reports units, a payment provider the amount).
  const externalFinal = st => {
    const p = providers[st.method], t = p ? p.getStatus(st.dvp_id) : null;
    if (!t || t.status !== 'FINAL') return false;
    const item = p.statement(clock.now).items.find(i => i.external_ref === t.external_ref);
    return (item.amount_minor === undefined || item.amount_minor === st.buyer_pays.toString()) && (item.quantity_atoms === undefined || item.quantity_atoms === st.quantity.toString());
  };
  const deliverOutbox = () => { for (const st of settlements(s => s.instruction && IN_FLIGHT.includes(s.status) && providers[s.method])) providers[st.method].requestTransfer(instructionOf(st)); };

  const totalsOf = m => { const t = new Map(); for (const [k, v] of m.s.ledger.balances) { const i = k.split('|')[1]; if (!/^(SIM-ISSUER|REGISTRY-ISSUER):/.test(k)) t.set(i, (t.get(i) || 0n) + v); } return t; };
  const baseline = totalsOf(w.market);

  function check(label) {
    const m = w.market;
    // P1: every market invariant (ledger zero-sum and no negative balance, reservations, in-flight layers, one execution, one posting, ...).
    const inv = m.invariants();
    assert.deepEqual(inv.problems, [], label);
    // P2: no value is created or destroyed outside the issuers (nothing is minted during the schedule).
    assert.deepEqual(plain(totalsOf(m)), plain(baseline), label + ': totals outside the issuers');
    for (const st of m.s.dvpSettlements.values()) {
      const before = seen.get(st.dvp_id);
      // P3: history is append-only, every step is in the transition table, and a terminal state never changes.
      if (before) {
        assert.deepEqual(plain(st.history.slice(0, before.history.length)), plain(before.history), label + ': history rewritten for ' + st.dvp_id);
        if (isTerminal(before.history.at(-1).to)) assert.equal(st.status, before.history.at(-1).to, label + ': terminal state changed for ' + st.dvp_id);
        // P4: one instruction per settlement, forever.
        if (before.instruction_id) assert.equal(st.instruction?.instruction_id, before.instruction_id, label + ': second instruction for ' + st.dvp_id);
      }
      for (const h of st.history.slice(1)) {
        assert.ok(canTransition(h.from, h.to), label + ': transition outside the table ' + h.from + '->' + h.to);
        // P5: a timeout or an unknown outcome never becomes FAILED; leaving review needs final evidence or two people.
        if (h.to === 'FAILED') assert.match(h.cause, FAILED_CAUSE, label + ': FAILED by ' + h.cause);
        if (h.from === 'RECONCILIATION_REQUIRED') assert.match(h.cause, LEAVE_REVIEW_CAUSE, label + ': left review by ' + h.cause);
      }
      // P6: a settlement under review always has an exception a person can see.
      if (st.status === 'RECONCILIATION_REQUIRED') assert.ok([...m.s.dvpExceptions.values()].some(x => x.dvp_id === st.dvp_id), label + ': review without exception ' + st.dvp_id);
      seen.set(st.dvp_id, {history: structuredClone(st.history), instruction_id: st.instruction?.instruction_id ?? null});
    }
  }

  function restart(label) {
    // P7: a restart reproduces exactly the acknowledged state (durability and deterministic replay).
    const ack = digest(w.market);
    if (rng() < 0.5) { appendFileSync(join(w.dir, 'journal.jsonl'), '{"seq":' + (w.market.journal.count + 1) + ',"previous_hash":"' + w.market.journal.head.slice(0, 9)); outcomes.torn_tails++; }
    const m = w.restart();
    outcomes.restarts++;
    mustRestart = false;
    assert.equal(digest(m), ack, label + ': restart changed the acknowledged state');
    // The outbox is delivered again after a restart; providers recognise every instruction they already have.
    deliverOutbox();
    check(label + ' after restart');
  }

  const actions = {
    propose() {
      // Units flow both ways, so the schedule does not run out of them: the food company sells back what it bought.
      const back = w.market.s.ledger.balance('TENANT:T-FOOD:AVAILABLE', 'ASSET:AST-000001') > 0n && rng() < 0.5;
      exec(back ? A.buyer : A.seller, 'PROPOSE_DVP_SETTLEMENT', {asset_id: 'AST-000001', quantity: pick(['1', '1', '2', '3']), buyer_tenant: back ? 'T-FARM' : 'T-FOOD', currency: 'SIM-USDC',
        price: pick(['13.9', '14.2', '15']), method: pick(METHODS), deadline_ms: clock.now + DVP_LIMITS.min_deadline_ms + Math.floor(rng() * 2 * 3600 * 1000)});
    },
    accept() { const st = pick(settlements(s => s.status === 'PENDING')); if (st) exec(st.buyer_tenant === 'T-FARM' ? A.seller : A.buyer, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: st.dvp_id}); },
    execute() {
      const st = pick(settlements(s => s.status === 'PREPARED'));
      if (!st) return;
      let r = exec(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: st.dvp_id, expected_context_hash: st.context_hash});
      if (!r.ok && r.code === 'DVP_CONTEXT_STALE') {
        const again = exec(A.admin, 'PREPARE_DVP_SETTLEMENT', {dvp_id: st.dvp_id});
        if (again.ok) r = exec(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: st.dvp_id, expected_context_hash: again.result.settlement.context_hash});
      }
      if (r.ok) { deliverOutbox(); if (rng() < 0.3) deliverOutbox(); }        // at-least-once delivery of the outbox
    },
    cancel() { const st = pick(settlements(s => PRE_EXECUTION.includes(s.status))); if (st) exec(rng() < 0.5 ? A.seller : A.admin, 'CANCEL_DVP_SETTLEMENT', {dvp_id: st.dvp_id, reason: 'SYNTHETIC_SCENARIO'}); },
    provider() {
      const st = pick(settlements(s => s.instruction && providers[s.method]));
      if (!st) return;
      const p = providers[st.method];
      p.requestTransfer(instructionOf(st));
      try { for (const body of p.step(st.dvp_id, pick(SCENARIOS), {lastSequence: lastSequence(st.dvp_id)})) inbox.push(body); }
      catch (e) { assert.match(e.code, /^PROVIDER_NOTHING_TO_/); }
    },
    deliver() {
      if (!inbox.length) return;
      const body = inbox.splice(Math.floor(rng() * inbox.length), 1)[0];          // any order
      const r = ingest(body);
      if (r.ok) outcomes.notices_applied++;
      if (rng() < 0.25) inbox.push(structuredClone(body));                        // and sometimes twice
    },
    outbox() { deliverOutbox(); },
    time() {
      clock.now += pick([1000, 60 * 1000, 60 * 1000, 10 * 60 * 1000, 10 * 60 * 1000, DVP_LIMITS.confirmation_timeout_ms, 2 * 3600 * 1000]);
      try { w.market.runMaintenance(); }
      catch (e) { assert.equal(e.code, 'JOURNAL_UNAVAILABLE'); mustRestart = true; }
    },
    halt() { if (!w.market.s.market.halted) exec(A.admin, 'HALT_MARKET', {reason: 'Synthetic halt in the fault schedule.'}); },
    restrict() { exec(A.risk, 'DECIDE_PARTICIPANT', {...REVIEW, action: 'RESTRICT', participant_id: pick(PARTIES)}); },
    // Halts and restrictions are short: each step lifts them with some probability, as an operator would after a check.
    recover() {
      if (w.market.s.market.halted && rng() < 0.25) exec(A.admin, 'RESUME_MARKET', {reason: 'Synthetic resume in the fault schedule.'});
      for (const id of PARTIES) if (w.market.s.participants.get(id)?.status === 'RESTRICTED' && rng() < 0.25) exec(A.risk, 'DECIDE_PARTICIPANT', {...REVIEW, action: 'RELEASE', participant_id: id});
    },
    reconcile() {
      const method = pick(['ESCROW', 'ONCHAIN_LOCAL']);
      exec(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: providers[method].statement(clock.now), registry_statement: providers.EXTERNAL_REGISTRY.statement(clock.now)});
    },
    resolve() {
      // A careful reviewer: proposes what the provider's own record shows, and a second person approves.
      const x = pick([...w.market.s.dvpExceptions.values()].filter(e => e.status !== 'RESOLVED'));
      if (!x) return;
      if (x.status === 'PROPOSED') { exec(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: x.exception_id, decision: rng() < 0.85 ? 'APPROVE' : 'REJECT'}); return; }
      const st = x.dvp_id ? w.market.s.dvpSettlements.get(x.dvp_id) : null, truth = st && providers[st.method] ? providers[st.method].getStatus(st.dvp_id) : null;
      let outcome = 'ACKNOWLEDGE', reason = 'DIFFERENCE_EXPLAINED', ref;
      if (st && st.status === 'RECONCILIATION_REQUIRED' && externalFinal(st)) { outcome = 'CONFIRM_SETTLED'; reason = 'EXTERNAL_FINALITY_CONFIRMED'; ref = truth.external_ref; }
      else if (st && st.status === 'RECONCILIATION_REQUIRED' && (!truth || truth.status === 'REVERTED')) { outcome = 'CONFIRM_FAILED'; reason = 'EXTERNAL_NON_EXECUTION_CONFIRMED'; }
      else if (st && st.status === 'SETTLED' && truth?.status === 'REVERTED' && !st.corrections.length) { outcome = 'REVERSE_SETTLEMENT'; reason = 'EXTERNAL_LEG_RETURNED'; }
      exec(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: x.exception_id, outcome, evidence_reference: EVIDENCE, reason, ...(ref ? {external_ref: ref} : {})});
    },
    crash() { restart('crash at step ' + n); },
    appendFault() {
      // The next journal append fails. Mostly while recording a final notice: the provider is done, the market has not recorded it.
      const flying = pick(settlements(s => ['EXECUTING', 'CONFIRMING'].includes(s.status) && providers[s.method] && !s.instruction.conflict));
      if (flying && rng() < 0.7) {
        const p = providers[flying.method];
        p.requestTransfer(instructionOf(flying));
        inbox.push(...p.step(flying.dvp_id, 'FINALIZE', {lastSequence: lastSequence(flying.dvp_id)}));
      }
      const finalIndex = inbox.findLastIndex(b => ['FINALIZED', 'CONFIRMED'].includes(b.kind) && b.amount_minor);
      const body = finalIndex >= 0 ? inbox.splice(finalIndex, 1)[0] : null;
      const before = digest(w.market);
      fault.armed = pick(['FSYNC', 'PARTIAL']);
      const r = body ? ingest(body) : exec(A.seller, 'PROPOSE_DVP_SETTLEMENT', {asset_id: 'AST-000001', quantity: '1', buyer_tenant: 'T-FOOD', currency: 'SIM-USDC', price: '14.2',
        method: 'ESCROW', deadline_ms: clock.now + 3600 * 1000});
      if (!fault.fired) { fault.armed = null; if (body) inbox.push(body); return; }       // refused before reaching the journal
      fault.fired = false;
      assert.deepEqual([r.ok, r.code], [false, 'JOURNAL_UNAVAILABLE']);
      outcomes.journal_failures++;
      // P8: a failed append leaves memory at the last acknowledged state, and the market stops writing until it restarts.
      assert.equal(digest(w.market), before, 'failed append changed memory');
      if (body) {
        const st = w.market.s.dvpSettlements.get(body.dvp_id);
        if (st && providers[st.method]?.getStatus(st.dvp_id)?.status === 'FINAL' && IN_FLIGHT.includes(st.status)) { outcomes.internal_failure_after_external_final++; lostFinals.add(st.dvp_id); }
        inbox.push(body);                                                         // the provider retries its notice
        outcomes.notices_redelivered_after_failure++;
      }
      restart('restart after a failed append at step ' + n);
    }
  };
  const total = ACTIONS.reduce((s, [, wgt]) => s + wgt, 0);
  for (let step = 0; step < STEPS; step++) {
    let r = rng() * total, name = ACTIONS.at(-1)[0];
    for (const [a, weight] of ACTIONS) { r -= weight; if (r < 0) { name = a; break; } }
    stats[name]++;
    actions[name]();
    if (mustRestart) restart('restart after a fail-stop at step ' + step);
    actions.recover();
    if (mustRestart) restart('restart after a fail-stop at step ' + step);
    check('seed ' + seed + ' step ' + step + ' (' + name + ')');
  }

  // Drain: every notice in the network arrives (in random order, some twice); then every provider's statement is reconciled.
  while (inbox.length) { actions.deliver(); if (mustRestart) restart('drain'); }
  for (const method of ['ESCROW', 'ONCHAIN_LOCAL']) {
    exec(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: providers[method].statement(clock.now), registry_statement: providers.EXTERNAL_REGISTRY.statement(clock.now)});
  }
  check('seed ' + seed + ' after drain');

  // P9: the market and the external records never disagree silently. Every disagreement is visible as an exception.
  const m = w.market, exceptionFor = id => [...m.s.dvpExceptions.values()].some(x => x.dvp_id === id);
  const trail = st => JSON.stringify({method: st.method, history: st.history.map(h => h.to + '<' + h.cause), provider: providers[st.method]?.getStatus(st.dvp_id),
    statement: providers[st.method]?.statement(clock.now).items.filter(i => i.dvp_id === st.dvp_id), buyer_pays: String(st.buyer_pays), quantity: String(st.quantity),
    notices: [...m.s.dvpNotices.values()].filter(x => x.dvp_id === st.dvp_id).map(x => x.sequence + ':' + x.kind + '=' + x.effect)});
  for (const st of m.s.dvpSettlements.values()) {
    const p = providers[st.method], t = p ? p.getStatus(st.dvp_id) : null, providerFinal = externalFinal(st);
    if (!p) { if (st.instruction) assert.equal(st.status, 'SETTLED', 'method A settles in its execution'); continue; }
    if (st.status === 'SETTLED' && !providerFinal) assert.ok(exceptionFor(st.dvp_id), 'settled without final external record and without exception: ' + trail(st));
    if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(st.status) && t?.status === 'FINAL') assert.ok(exceptionFor(st.dvp_id), 'external final, internal ' + st.status + ', no exception: ' + trail(st));
    if (IN_FLIGHT.includes(st.status) && st.status !== 'RECONCILIATION_REQUIRED') assert.ok(!providerFinal || st.instruction.conflict, 'external final but still ' + st.status + ' after reconciliation: ' + trail(st));
    if (!st.instruction) assert.equal(t, null, 'a provider has a transfer for a settlement that was never executed: ' + st.dvp_id);
  }
  // A final notice that failed to record was not lost: the retried notice or the statement brought it in.
  // (If the provider later contradicted itself, the market may have acted on its definitive statement; then the contradiction is an exception.)
  for (const id of lostFinals) {
    assert.ok(['SETTLED', 'RECONCILIATION_REQUIRED'].includes(m.s.dvpSettlements.get(id).status) || exceptionFor(id), 'final outcome lost after a journal failure: ' + trail(m.s.dvpSettlements.get(id)));
  }
  // Final restart: the replayed state equals the live one.
  restart('final restart');
  const byStatus = {}, reached = new Set(), effects = {};
  for (const st of w.market.s.dvpSettlements.values()) { byStatus[st.status] = (byStatus[st.status] || 0) + 1; for (const h of st.history) reached.add(h.to); }
  for (const x of w.market.s.dvpNotices.values()) effects[x.effect] = (effects[x.effect] || 0) + 1;
  w.market.journal.close();
  rmSync(w.dir, {recursive: true, force: true});
  return {stats, outcomes, refusals, byStatus, reached, effects, settlements: w.market.s.dvpSettlements.size, exceptions: w.market.s.dvpExceptions.size};
}

test('fault schedule: seeded interleavings of DvP commands, notice faults, journal failures and crashes keep every safety property', async () => {
  const totals = {settlements: 0, exceptions: 0, final_status: {}, notice_effects: {}, outcomes: {}}, reached = new Set();
  const add = (into, from) => { for (const [k, v] of Object.entries(from)) into[k] = (into[k] || 0) + v; };
  for (let i = 1; i <= SEEDS; i++) {
    const r = await runSchedule(i * 7919);
    totals.settlements += r.settlements; totals.exceptions += r.exceptions;
    add(totals.refusals ??= {}, r.refusals); add(totals.final_status, r.byStatus); add(totals.notice_effects, r.effects); add(totals.outcomes, r.outcomes);
    for (const s of r.reached) reached.add(s);
  }
  console.log('# fault schedule totals ' + JSON.stringify({seeds: SEEDS, steps: STEPS, ...totals, states_reached: [...reached].sort()}));
  // The schedule must reach what it claims to test: every state of the machine, and every kind of fault (a schedule that never settles proves nothing).
  assert.deepEqual([...reached].sort(), [...DVP_STATES].sort(), 'states never reached: ' + DVP_STATES.filter(s => !reached.has(s)).join(', '));
  for (const k of ['journal_failures', 'restarts', 'torn_tails', 'notices_redelivered_after_failure', 'internal_failure_after_external_final']) assert.ok(totals.outcomes[k] > 0, 'schedule never exercised ' + k);
  for (const e of ['POST_FINAL_SETTLEMENT', 'RECONCILIATION_REQUIRED', 'NOTICE_CONFLICT', 'STALE_IGNORED', 'REORG_WAIT', 'AUTO_RESOLVED_SETTLED']) assert.ok(totals.notice_effects[e] > 0, 'notice effect never reached: ' + e);
});

test('concurrent HTTP requests: one execution per settlement, competing reservations never overdraw, a notice delivered many times applies once', async t => {
  const env = await startApp({institutional: true});
  t.after(env.close);
  const [seller, buyer, admin] = await Promise.all(['u-seller-farm', 'u-buyer-food', 'u-admin'].map(env.login));
  const post = (path, body, token, opts) => env.req('POST', '/api/v1' + path, body, {token, ...opts});
  const units = env.market.s.ledger.balance('TENANT:T-FARM:AVAILABLE', 'ASSET:AST-000001');
  // Competing proposals for more units than the seller has: each reservation succeeds or is refused whole.
  const proposals = await Promise.all(Array.from({length: 24}, () => post('/dvp-settlements', {asset_id: 'AST-000001', quantity: '9', buyer_tenant: 'T-FOOD', currency: 'SIM-USDC',
    price: '14.2', method: 'ESCROW', deadline_ms: Date.now() + 3600000}, seller)));
  const accepted = proposals.filter(r => r.status === 200), refused = proposals.filter(r => r.status !== 200);
  assert.ok(accepted.length >= 1 && refused.length >= 1, 'the run must contain both outcomes');
  for (const r of refused) assert.deepEqual([r.status, r.json.error.code], [409, 'INSUFFICIENT_UNITS']);
  const atoms = 9n * 10n ** BigInt(env.market.s.assets.get('AST-000001').quantity_decimals);
  assert.ok(BigInt(accepted.length) * atoms <= units && BigInt(accepted.length + 1) * atoms > units, 'reserved as many as fit, and no more');
  assert.equal(env.market.s.ledger.balance('TENANT:T-FARM:AVAILABLE', 'ASSET:AST-000001'), units - BigInt(accepted.length) * atoms);
  const id = accepted[0].json.result.settlement.dvp_id;
  const ready = (await post('/dvp-settlements/' + id + '/accept', {}, buyer)).json.result.settlement;
  // Twenty concurrent executions of one settlement (different idempotency keys): exactly one instruction.
  const runs = await Promise.all(Array.from({length: 20}, () => post('/dvp-settlements/' + id + '/execute', {expected_context_hash: ready.context_hash}, admin)));
  assert.equal(runs.filter(r => r.status === 200).length, 1);
  for (const r of runs.filter(x => x.status !== 200)) assert.deepEqual([r.status, r.json.error.code], [409, 'DVP_NOT_EXECUTABLE']);
  const st = env.market.s.dvpSettlements.get(id);
  assert.equal(st.history.filter(h => h.to === 'EXECUTING').length, 1);
  // One final notice, delivered twelve times at once on the signed internal path: posted once.
  const provider = env.app.settlementProviders.ESCROW;
  const [notice] = provider.step(id, 'FINALIZE');
  const signingKey = settlementNoticeKey(env.secret);
  const deliveries = await Promise.all(Array.from({length: 12}, () => {
    const ts = Date.now();
    return env.req('POST', '/api/v1/internal/settlement-notices', notice, {key: null, headers: {'x-nftm-timestamp': String(ts), 'x-nftm-signature': signEvent(signingKey, ts, notice)}});
  }));
  assert.ok(deliveries.every(r => r.status === 200), deliveries.map(r => r.status + ' ' + r.text).join('\n'));
  assert.equal(env.market.s.dvpSettlements.get(id).status, 'SETTLED');
  assert.equal(env.market.s.ledger.entries.filter(e => e.kind === 'SETTLEMENT' && e.ref === id).length, 2, 'one payment and one delivery entry');
  const inv = env.market.invariants();
  assert.deepEqual(inv.problems, []);
});
