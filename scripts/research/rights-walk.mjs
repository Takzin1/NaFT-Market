#!/usr/bin/env node
/**
 * Seeded random walk over the rights commands of synthetic credits (research and property check).
 *
 * The walk drives one MarketService through the same commands the API uses: submissions (including a second
 * submission of an existing claim under new evidence ids), party and staff transitions with plausible and
 * implausible evidence, evidence updates, mock registry answers, reconciliations, and changes made on the registry
 * side only. Most commands are refused; that is expected. After every step it checks, independently of the engine:
 *
 *   P1  the market invariants hold (MarketService.invariants());
 *   P2  every credit is in one of the 12 states of the rights model;
 *   P3  every history chain verifies (hash chain and record) and follows the transition table: each entry starts
 *       from the state the previous entry reached, is allowed from that state, and reaches the declared target;
 *   P4  no entry follows a terminal state (RETIRED, INVALIDATED);
 *   P5  the holder changes only with CONFIRM_TRANSFER, and the issued quantity only with CONFIRM_ISSUANCE;
 *   P6  no claim (activity and monitoring period) is issued twice;
 *   P7  every refusal is a MarketError with a code; anything else is reported as UNEXPECTED.
 *
 * It is not a proof: the walk covers what its action list and seed reach. The output lists the transitions it
 * reached and the codes of the refusals, so the coverage is visible.
 *
 *   node scripts/research/rights-walk.mjs [--seed 1] [--steps 1500]
 */
import {readFileSync} from 'node:fs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {MarketError} from '../../packages/shared/errors.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {RIGHTS_STATES, TERMINAL_STATES, TRANSITIONS, verifyHistory} from '../../packages/rights-engine/rights-model.mjs';
import {createMockCreditRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, actorOf, loadNaftFixtures, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY';
const REASON = 'Synthetic sandbox decision recorded for the random walk.';
const T0 = Date.parse('2026-12-01T00:00:00Z');
const ASSETS = ['AST-000001', 'AST-000002', 'AST-000003', 'AST-000004', 'AST-000005'];
const A = {seller: actorOf('u-seller-farm'), buyer: actorOf('u-buyer-food'), risk: actorOf('u-risk'), admin: actorOf('u-admin')};
const HOLDER_ACTOR = {'T-FARM': A.seller, 'T-FOOD': A.buyer};
const PARTY = ['QUANTIFY', 'REQUEST_VERIFICATION', 'REQUEST_ISSUANCE', 'LIST', 'UNLIST', 'REQUEST_TRANSFER', 'REQUEST_RETIREMENT'];
const STAFF = ['VERIFY', 'REJECT_VERIFICATION', 'DISPUTE', 'REFRESH_VERIFICATION', 'RESTORE', 'INVALIDATE'];

/** mulberry32: a 32-bit seeded generator, the same family the market simulation uses. */
function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Checks one history chain against the transition table (P3, P4). Returns a list of problems. */
export function historyProblems(record) {
  const problems = [];
  const chain = verifyHistory(record);
  if (chain !== null) problems.push('HISTORY_CHAIN:' + chain);
  let state = null;
  for (const [i, e] of record.history.entries()) {
    const t = TRANSITIONS[e.transition];
    if (!t) { problems.push('UNKNOWN_TRANSITION:' + i + ':' + e.transition); continue; }
    if (state !== null && TERMINAL_STATES.includes(state)) problems.push('AFTER_TERMINAL:' + i + ':' + e.transition);
    if (e.from !== state) problems.push('FROM_IS_NOT_PREVIOUS_TO:' + i + ':' + e.transition);
    if (i === 0 ? e.transition !== 'SUBMIT' : !t.from.includes(e.from)) problems.push('NOT_ALLOWED_FROM:' + i + ':' + e.transition + ':' + e.from);
    if (!['PREVIOUS', 'SAME'].includes(t.to) && e.to !== t.to) problems.push('WRONG_TARGET:' + i + ':' + e.transition + ':' + e.to);
    if (t.to === 'SAME' && e.to !== e.from) problems.push('SAME_TARGET_CHANGED:' + i + ':' + e.transition);
    if (!RIGHTS_STATES.includes(e.to)) problems.push('UNKNOWN_STATE:' + i + ':' + e.to);
    state = e.to;
  }
  if (state !== record.state) problems.push('STATE_IS_NOT_LAST_HISTORY_TARGET');
  return problems;
}

export async function rightsWalk({seed = 1, steps = 1500, returnMarket = false} = {}) {
  const r = random(seed), pick = list => list[Math.floor(r() * list.length)];
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal: new MemoryJournal(), clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures: loadNaftFixtures()});
  let n = 0, resubmissions = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'walk-' + seed + '-' + String(++n).padStart(7, '0')});
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const submittable = ACTIVITIES.filter(a => a.methodology.methodology_id !== 'JCR-AG-005');
  const credits = () => [...market.s.credits.values()];
  const docsOf = (aid, suffix) => DOCS.filter(d => d.activity_id === aid).map(d => ({...d, evidence_id: d.evidence_id + suffix}));
  const accepted = {}, refused = {}, unexpected = [], violations = [], actions = {};
  const count = (map, k) => { map[k] = (map[k] || 0) + 1; };

  const ACTIONS = [
    ['submit', () => credits().length < 8 ? 3 : 0.2, () => {
      const a = pick(submittable), used = credits().some(c => c.activity_id === a.activity_id);
      const suffix = used ? '-R' + (++resubmissions) : '';
      if (used) count(actions, 'resubmit_same_claim');
      return ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}, documents: docsOf(a.activity_id, suffix)});
    }],
    ['party', 10, () => {
      // Guided: mostly a transition the table allows from the current state, sometimes any (to exercise refusals).
      const c = pick(credits()), allowed = PARTY.filter(t => TRANSITIONS[t].from.includes(c.state));
      const t = allowed.length && r() < 0.75 ? pick(allowed) : pick(PARTY), actor = r() < 0.9 ? (HOLDER_ACTOR[c.holder_tenant] || A.seller) : pick([A.seller, A.buyer]);
      const q = c.quantification && c.quantification.quantity;
      // The declared quantity is the research estimate or one of the synthetic asset sizes (then flagged for review).
      const issued = c.registry ? c.registry.issued_quantity : null;
      const fits = ASSETS.filter(id => issued !== null && Number(market.s.assets.get(id).quantity_total) <= Number(issued));
      const evidence = t === 'REQUEST_ISSUANCE' ? {registry_id: MOCK, requested_quantity: r() < 0.5 && q && q !== '0' ? q : pick(['1', '40', '60', '755'])}
        : t === 'LIST' ? {asset_id: fits.length && r() < 0.75 ? pick(fits) : pick(ASSETS)} : t === 'REQUEST_TRANSFER' ? {to_tenant: pick(['T-FOOD', 'T-FARM'])}
        : t === 'REQUEST_RETIREMENT' ? {beneficiary_label: 'Synthetic beneficiary'} : undefined;
      return ex(actor, 'REQUEST_CREDIT_TRANSITION', {credit_id: c.credit_id, transition: t, ...(evidence ? {evidence} : {})});
    }],
    ['staff', 6, () => {
      const c = pick(credits()), pending = c.pending_decision;
      // Disputes are drawn rarely, so that credits also move forward; a pending two-person decision is usually completed.
      const allowed = STAFF.filter(t => TRANSITIONS[t].from.includes(c.state) && (t !== 'DISPUTE' || r() < 0.1) && (t !== 'INVALIDATE' || r() < 0.3));
      const t = pending && r() < 0.8 ? pending.transition : allowed.length && r() < 0.75 ? pick(allowed) : pick(STAFF);
      const other = pending && pending.proposed_by === A.risk.user_id ? A.admin : A.risk;
      const actor = pending && t === pending.transition && r() < 0.8 ? other : ['VERIFY', 'REJECT_VERIFICATION', 'REFRESH_VERIFICATION'].includes(t) && r() < 0.9 ? A.risk : pick([A.risk, A.admin]);
      const current = c.quantification ? c.quantification.result_hash : 'd'.repeat(64);
      const evidence = ['VERIFY', 'REFRESH_VERIFICATION'].includes(t) ? {statement_sha256: hashObject({walk: n}), attested_result_hash: r() < 0.8 ? current : 'd'.repeat(64)}
        : t === 'REJECT_VERIFICATION' ? {statement_sha256: hashObject({walk: n})} : t === 'DISPUTE' ? {dispute_code: 'REVIEW_REQUESTED'} : undefined;
      return ex(actor, 'DECIDE_CREDIT_TRANSITION', {credit_id: c.credit_id, transition: t, reason: REASON, ...(evidence ? {evidence} : {})});
    }],
    ['update_evidence', 0.3, () => {
      const c = pick(credits()), e = pick(c.evidence), doc = structuredClone(market.s.creditEvidence.get(e.evidence_id).versions.at(-1).doc);
      doc.content = {...doc.content, revision: String(n)};
      return ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: c.credit_id, document: doc, reason: REASON});
    }],
    ['registry_answer', 3, () => relay.step()],
    ['cancel_asset_orders', 1, () => {
      // Unlisting needs the asset unwound; the seeded resting orders of the seller are cancelled here.
      const asset = pick(ASSETS);
      for (const o of [...market.s.orders.values()]) if (o.asset_id === asset && o.tenant === A.seller.tenant_id && ['OPEN', 'PARTIALLY_FILLED'].includes(o.status)) ex(A.seller, 'CANCEL_ORDER', {order_id: o.order_id});
      return null;
    }],
    ['reconcile', 3, () => ex(pick([A.risk, A.admin]), 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(clock.now)})],
    ['registry_rejects_next_answer', 0.5, () => {
      const open = market.creditRegistryRequests({status: 'OPEN'});
      if (open.length) mock.setScenario(pick(open).request_id, 'REJECT');
      return null;
    }],
    ['registry_side_change', 0.3, () => {
      const refs = credits().filter(c => c.registry).map(c => c.registry.registry_reference);
      if (!refs.length) return null;
      const ref = pick(refs), holder = credits().find(c => c.registry && c.registry.registry_reference === ref).holder_tenant;
      // Either a holder the market was not told about, or the entry put back to the market's holder.
      mock.alterEntry(ref, {holder_tenant: r() < 0.3 ? 'T-TRADE' : holder});
      return null;
    }]
  ];
  const weightOf = a => typeof a[1] === 'function' ? a[1]() : a[1];
  const choose = () => {
    const w = ACTIONS.map(weightOf), total = w.reduce((s, x) => s + x, 0);
    let x = r() * total;
    for (let i = 0; i < ACTIONS.length; i++) { x -= w[i]; if (x < 0) return ACTIONS[i]; }
    return ACTIONS.at(-1);
  };

  const snapshot = () => new Map(credits().map(c => [c.credit_id, {holder: c.holder_tenant, issued: c.registry ? c.registry.issued_quantity : null, length: c.history.length}]));
  const statesSeen = new Set();
  for (let step = 1; step <= steps; step++) {
    // One second per step: the walk stays well inside the validity of the seeded participant records.
    clock.now += 1000;
    const [name, , fn] = credits().length ? choose() : ACTIONS[0];
    count(actions, name);
    const before = snapshot();
    try { fn(); }
    catch (e) {
      if (e instanceof MarketError && e.code) count(refused, String(e.code).split(':')[0]);
      else unexpected.push({step, action: name, error: String(e && e.stack || e).split('\n').slice(0, 3).join(' | ')});
    }
    const inv = market.invariants();
    if (!inv.ok) violations.push({step, property: 'P1', detail: inv.problems.slice(0, 5)});
    const issuedClaims = new Map();
    for (const c of credits()) {
      statesSeen.add(c.state);
      if (!RIGHTS_STATES.includes(c.state)) violations.push({step, property: 'P2', credit: c.credit_id, detail: c.state});
      const hp = historyProblems(c);
      if (hp.length) violations.push({step, property: hp.some(p => p.startsWith('AFTER_TERMINAL')) ? 'P4' : 'P3', credit: c.credit_id, detail: hp});
      const b = before.get(c.credit_id), added = c.history.slice(b ? b.length : 0).map(e => e.transition);
      for (const t of added) count(accepted, t);
      if (b && b.holder !== c.holder_tenant && !added.includes('CONFIRM_TRANSFER')) violations.push({step, property: 'P5', credit: c.credit_id, detail: 'HOLDER_CHANGED_WITHOUT_CONFIRM_TRANSFER'});
      const issuedNow = c.registry ? c.registry.issued_quantity : null;
      if (b && b.issued !== issuedNow && !added.includes('CONFIRM_ISSUANCE')) violations.push({step, property: 'P5', credit: c.credit_id, detail: 'ISSUED_QUANTITY_CHANGED_WITHOUT_CONFIRM_ISSUANCE'});
      if (c.registry && c.state !== 'INVALIDATED') {
        const claim = c.activity_id + '|' + c.monitoring.start + '|' + c.monitoring.end;
        if (issuedClaims.has(claim)) violations.push({step, property: 'P6', credit: c.credit_id, detail: 'SAME_CLAIM_ISSUED_AS:' + issuedClaims.get(claim)});
        issuedClaims.set(claim, c.credit_id);
      }
    }
  }
  for (const u of unexpected) violations.push({step: u.step, property: 'P7', detail: u.error});
  const final = credits();
  const result = {
    schema: 'nftm-rights-walk/1', seed, steps, data: 'SYNTHETIC',
    note: 'Seeded random commands against one in-process MarketService with the mock credit registry. Refusals are expected; a violation is a property that failed.',
    credits: final.length, commands_executed: n, actions, accepted_transitions: Object.fromEntries(Object.entries(accepted).sort()), refused_codes: Object.fromEntries(Object.entries(refused).sort()),
    states_reached: RIGHTS_STATES.filter(s => statesSeen.has(s)), states_not_reached: RIGHTS_STATES.filter(s => !statesSeen.has(s)),
    transitions_not_reached: Object.keys(TRANSITIONS).filter(t => !accepted[t]),
    final_states: final.reduce((m, c) => (m[c.state] = (m[c.state] || 0) + 1, m), {}),
    findings: [...market.s.creditFindings.values()].reduce((m, f) => (m[f.code + ':' + f.status] = (m[f.code + ':' + f.status] || 0) + 1, m), {}),
    longest_history: Math.max(0, ...final.map(c => c.history.length)),
    violations, properties: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'], ok: violations.length === 0
  };
  // The market is attached only on request and never serialised.
  if (returnMarket) Object.defineProperty(result, 'market', {value: market, enumerable: false});
  return result;
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('rights-walk.mjs')) {
  const arg = name => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
  const out = await rightsWalk({seed: Number(arg('--seed') || 1), steps: Number(arg('--steps') || 1500)});
  console.log(JSON.stringify(out, null, 2));
  if (!out.ok) process.exit(1);
}
