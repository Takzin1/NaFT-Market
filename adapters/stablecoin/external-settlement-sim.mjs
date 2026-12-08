/**
 * Simulated asynchronous external settlement (P83/P84, stablecoin settlement research).
 *
 * A real stablecoin transfer settles outside the market: it is included in a block, gathers
 * confirmations, can be reorganised out, and at some point becomes final (or is reverted for
 * good). Its notices can arrive late, twice, or in another order. Once the external transfer is
 * final it cannot be undone by the market: the internal journal must follow the outside world,
 * not the other way round.
 *
 * This module has two parts, both pure and deterministic (no clock, no Math.random, no I/O):
 *
 *   createExternalSettlementTracker  turns notices into internal-ledger effects. Funds stay in the
 *       clearing account until finality; the settlement is posted once, at finality; a reverted
 *       transfer releases the clearing account; a notice that contradicts a posted outcome is
 *       recorded for human review and changes nothing. There is no operation that rolls back a
 *       posted outcome: a correction is a new instruction decided by a person.
 *
 *   simulateExternalChain  a seeded generator of the notices a chain and its notifiers could send:
 *       inclusion delay, confirmations, shallow and deep reorganisations, reverts, dropped
 *       transfers, redelivered and repeated notices, reordering within a window, and contradicting
 *       notices after finality. It also returns what "really" happened, so a run can be scored.
 *
 * Boundaries: nothing here sends, signs or connects. There is no chain ID, no contract address and
 * no RPC client; `submit` refuses with REAL_TRANSFER_FORBIDDEN. The testnet allowlist stays empty
 * (adapters/stablecoin/testnet-allowlist.json). The tracker is not wired into MarketService: the
 * sandbox settles in its internal ledger (adapters/stablecoin/simulated.mjs). Block ids, depths and
 * rates are synthetic research parameters, not measurements of any chain or token.
 */
import {fail} from '../../packages/shared/errors.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';

export const NOTICE_KINDS = Object.freeze(['INCLUDED', 'CONFIRMED', 'REORGED_OUT', 'FINALIZED', 'REVERTED_FINAL', 'DROPPED']);
export const EFFECTS = Object.freeze(['HOLD_IN_CLEARING', 'NONE', 'DUPLICATE_IGNORED', 'STALE_IGNORED', 'POST_FINAL_SETTLEMENT', 'POST_FINAL_PAYMENT_HOLD_DELIVERY',
  'RELEASE_CLEARING', 'REVIEW_REQUIRED', 'ORPHAN_NOTICE', 'MISMATCH_REJECTED']);
export const EXTERNAL_BOUNDARY = 'Simulation only: no transaction is built for a network, signed, sent or tracked on a real chain. A posted outcome is never rolled back inside the market; a correction is a new, human-approved instruction.';

const POSTED = new Set(['POSTED_FINAL', 'POSTED_PAYMENT_DELIVERY_HELD']);

function checkFinality(f) {
  if (f && f.kind === 'EXPLICIT') return Object.freeze({kind: 'EXPLICIT'});
  if (f && f.kind === 'DEPTH' && Number.isSafeInteger(f.depth) && f.depth >= 1) return Object.freeze({kind: 'DEPTH', depth: f.depth});
  fail('EXTERNAL_FINALITY_POLICY_INVALID', 400);
}

/**
 * finality: {kind: 'EXPLICIT'} posts only on a FINALIZED notice; {kind: 'DEPTH', depth: k} also
 * posts once a block has k confirmations (probabilistic finality; a deeper reorganisation then
 * contradicts a posted outcome and is reported for review).
 */
export function createExternalSettlementTracker({finality = {kind: 'EXPLICIT'}} = {}) {
  const policy = checkFinality(finality);
  const records = new Map(), seenNotices = new Set(), orphans = [], reviews = [];
  const counts = Object.fromEntries(EFFECTS.map(e => [e, 0]));
  const done = (effect, rec, extra) => { counts[effect]++; return Object.assign({effect, instruction_id: rec ? rec.instruction_id : null, status: rec ? rec.status : null, internal: rec ? rec.internal : null}, extra || {}); };
  const review = (rec, reason, notice) => { reviews.push({instruction_id: rec.instruction_id, reason, notice_id: notice.notice_id, status_kept: rec.status, internal_kept: rec.internal}); rec.reviews.push(reason); };

  function post(rec, notice, deliverable) {
    rec.status = 'FINAL'; rec.block = notice.block; rec.final_notice = notice.notice_id; rec.execution = 'SUCCESS';
    if (deliverable(rec)) { rec.internal = 'POSTED_FINAL'; return done('POST_FINAL_SETTLEMENT', rec); }
    // The payment leg is final outside; the asset leg is held (e.g. the asset was suspended). Not undone: a person decides.
    rec.internal = 'POSTED_PAYMENT_DELIVERY_HELD';
    review(rec, 'DELIVERY_HELD_AFTER_EXTERNAL_FINALITY', notice);
    return done('POST_FINAL_PAYMENT_HOLD_DELIVERY', rec);
  }

  return Object.freeze({
    policy, boundary: EXTERNAL_BOUNDARY,
    /** Record an instruction. Funds of the trade stay in its clearing account until an outcome is final. */
    instruct({instruction_id, amount_minor, unit, beneficiary_ref}) {
      if (typeof instruction_id !== 'string' || !/^XST-[0-9]{6,}$/.test(instruction_id) || typeof amount_minor !== 'bigint' || amount_minor <= 0n ||
        typeof unit !== 'string' || typeof beneficiary_ref !== 'string') fail('EXTERNAL_INSTRUCTION_INVALID', 400);
      if (records.has(instruction_id)) fail('EXTERNAL_INSTRUCTION_DUPLICATE', 409);
      const rec = {instruction_id, amount_minor, unit, beneficiary_ref, status: 'INSTRUCTED', internal: 'HELD_IN_CLEARING', block: null, depth: 0,
        execution: null, dead_blocks: new Set(), reorgs: 0, dropped: false, final_notice: null, reviews: []};
      records.set(instruction_id, rec);
      return done('HOLD_IN_CLEARING', rec);
    },
    /** A real transfer is out of scope. */
    submit() { fail('REAL_TRANSFER_FORBIDDEN', 403); },
    /**
     * Apply one notice. `deliverable(record)` says whether the asset leg may be delivered when the
     * payment becomes final (for example: the asset is listable and its evidence epoch unchanged).
     */
    apply(notice, {deliverable = () => true} = {}) {
      if (!notice || typeof notice.notice_id !== 'string' || !NOTICE_KINDS.includes(notice.kind) || typeof notice.instruction_id !== 'string') fail('EXTERNAL_NOTICE_INVALID', 400);
      if (notice.kind !== 'DROPPED' && (typeof notice.block !== 'string' || !notice.block)) fail('EXTERNAL_NOTICE_INVALID', 400);
      if (seenNotices.has(notice.notice_id)) return done('DUPLICATE_IGNORED', records.get(notice.instruction_id) || null);
      seenNotices.add(notice.notice_id);
      const rec = records.get(notice.instruction_id);
      if (!rec) { orphans.push(notice.notice_id); return done('ORPHAN_NOTICE', null); }
      if ((notice.amount_minor !== undefined && notice.amount_minor !== rec.amount_minor) || (notice.unit !== undefined && notice.unit !== rec.unit)) {
        review(rec, 'NOTICE_DOES_NOT_MATCH_INSTRUCTION', notice);
        return done('MISMATCH_REJECTED', rec);
      }
      const k = notice.kind, b = notice.block;
      if (rec.status === 'FINAL' || rec.status === 'REVERTED') {
        // The outcome is posted. A notice that agrees with it, or a late notice about another
        // (abandoned) block, changes nothing. A notice that disagrees is recorded for a person;
        // the posted outcome and the internal records stay as they are.
        const sameBlock = b === rec.block, finalKind = rec.status === 'FINAL' ? 'FINALIZED' : 'REVERTED_FINAL';
        const agrees = k === 'DROPPED' || (sameBlock && (k === finalKind || ((k === 'INCLUDED' || k === 'CONFIRMED') && (!notice.execution || notice.execution === rec.execution))))
          || (!sameBlock && (k === 'INCLUDED' || k === 'CONFIRMED' || k === 'REORGED_OUT'));
        if (agrees) return done('STALE_IGNORED', rec);
        review(rec, (rec.status === 'FINAL' ? 'CONTRADICTS_FINAL_OUTCOME:' : 'CONTRADICTS_REVERSAL:') + k, notice);
        return done('REVIEW_REQUIRED', rec);
      }
      // Not final yet: INSTRUCTED or INCLUDED.
      switch (k) {
        case 'DROPPED':
          if (rec.status === 'INCLUDED') return done('STALE_IGNORED', rec);   // a late notice: the transfer was seen in a block since
          rec.dropped = true;                        // not final: funds stay in clearing; re-instruction is a human decision
          return done('NONE', rec);
        case 'REORGED_OUT':
          rec.dead_blocks.add(b);                    // remembered, so a late inclusion notice for this block is ignored
          if (rec.block !== b) return done('STALE_IGNORED', rec);
          rec.block = null; rec.depth = 0; rec.execution = null; rec.status = 'INSTRUCTED'; rec.reorgs++;
          return done('NONE', rec);
        case 'INCLUDED':
        case 'CONFIRMED': {
          if (rec.dead_blocks.has(b)) return done('STALE_IGNORED', rec);
          const depth = Number.isSafeInteger(notice.depth) && notice.depth >= 1 ? notice.depth : 1;
          if (rec.block !== null && rec.block !== b) {
            // Two live blocks for one transfer: the newer notice is taken only if it is deeper (the other one will be reorganised out).
            if (depth <= rec.depth) return done('STALE_IGNORED', rec);
          }
          if (rec.block !== b) rec.execution = null;
          rec.depth = Math.max(rec.block === b ? rec.depth : 0, depth); rec.block = b; rec.status = 'INCLUDED'; rec.dropped = false;
          if (notice.execution === 'SUCCESS' || notice.execution === 'REVERTED') rec.execution = notice.execution;
          if (policy.kind === 'DEPTH' && rec.depth >= policy.depth && rec.execution) {
            // Probabilistic finality: the block is deep enough; its execution result is taken as final.
            if (rec.execution === 'SUCCESS') return post(rec, notice, deliverable);
            rec.status = 'REVERTED'; rec.internal = 'RELEASED'; rec.final_notice = notice.notice_id;
            return done('RELEASE_CLEARING', rec);
          }
          return done('NONE', rec);
        }
        case 'FINALIZED':
          if (rec.dead_blocks.has(b)) { review(rec, 'FINALIZED_BLOCK_WAS_REORGED_OUT', notice); return done('REVIEW_REQUIRED', rec); }
          return post(rec, notice, deliverable);
        case 'REVERTED_FINAL':
          if (rec.dead_blocks.has(b)) { review(rec, 'REVERTED_BLOCK_WAS_REORGED_OUT', notice); return done('REVIEW_REQUIRED', rec); }
          rec.status = 'REVERTED'; rec.block = b; rec.execution = 'REVERTED'; rec.internal = 'RELEASED'; rec.final_notice = notice.notice_id;
          return done('RELEASE_CLEARING', rec);
      }
      return fail('EXTERNAL_NOTICE_INVALID', 400);
    },
    record(id) { const r = records.get(id); return r ? view(r) : null; },
    records() { return [...records.values()].map(view); },
    reviews() { return reviews.slice(); },
    orphans() { return orphans.slice(); },
    counts() { return Object.assign({}, counts); },
    /** Internal invariants: posted at most once and never moved back; released only on a final reversal. */
    invariantProblems() {
      const problems = [];
      for (const r of records.values()) {
        if (POSTED.has(r.internal) && r.status !== 'FINAL') problems.push('POSTED_WITHOUT_FINAL:' + r.instruction_id);
        if (r.internal === 'RELEASED' && r.status !== 'REVERTED') problems.push('RELEASED_WITHOUT_FINAL_REVERSAL:' + r.instruction_id);
        if (r.internal === 'HELD_IN_CLEARING' && (r.status === 'FINAL' || r.status === 'REVERTED')) problems.push('FINAL_OUTCOME_NOT_POSTED:' + r.instruction_id);
      }
      return problems;
    }
  });
}
const view = r => ({instruction_id: r.instruction_id, amount_minor: r.amount_minor.toString(), unit: r.unit, status: r.status, internal: r.internal, block: r.block, depth: r.depth, execution: r.execution,
  reorgs: r.reorgs, dropped: r.dropped, final_notice: r.final_notice, reviews: r.reviews.slice()});

// ------------------------------------------------------------------------------------ simulator
/** Small seeded generator (mulberry32). Deterministic for a given seed; not for security. */
export function prng(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), permille: p => next() * 1000 < p};
}

export const PROFILES = Object.freeze({
  calm: Object.freeze({includeDelay: [1, 2], finalizeAfter: 6, shallowReorgPermille: 0, deepReorgPermille: 0, flipOnReincludePermille: 0, revertPermille: 0, dropPermille: 0, duplicatePermille: 0, repeatPermille: 0, reorderWindow: 1, contradictPermille: 0}),
  noisy: Object.freeze({includeDelay: [1, 4], finalizeAfter: 6, shallowReorgPermille: 150, deepReorgPermille: 0, flipOnReincludePermille: 0, revertPermille: 50, dropPermille: 50, duplicatePermille: 200, repeatPermille: 100, reorderWindow: 6, contradictPermille: 0}),
  adversarial: Object.freeze({includeDelay: [1, 6], finalizeAfter: 8, shallowReorgPermille: 200, deepReorgPermille: 80, flipOnReincludePermille: 300, revertPermille: 80, dropPermille: 80, duplicatePermille: 300, repeatPermille: 200, reorderWindow: 12, contradictPermille: 30})
});

/**
 * Generate the notices for `count` instructions. Inclusion and confirmation notices carry the
 * execution result (SUCCESS or REVERTED) of the transfer in that block. A shallow reorganisation
 * happens at depth 1-2, a deep one at a depth between 3 and finalizeAfter - 1 (so a DEPTH policy of
 * 3 or more can be caught by it); after a reorganisation the transfer is included again, and its
 * result can differ in the new block (flipOnReincludePermille: the state it ran against changed).
 * Returns {instructions, notices, truth} where truth[id] = {outcome: 'FINAL'|'REVERTED', block}.
 */
export function simulateExternalChain({seed, count, profile = PROFILES.noisy, amount_minor = 1000n, unit = 'SIM-JPYC'}) {
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(count) || count < 1) fail('EXTERNAL_SIMULATION_INVALID', 400);
  const r = prng(seed), events = [], instructions = [], truth = {};
  let noticeSeq = 0, blockSeq = 0;
  const notice = (tick, fields) => { const n = Object.assign({notice_id: 'N' + String(++noticeSeq).padStart(7, '0')}, fields); events.push({tick, n}); return n; };
  for (let i = 1; i <= count; i++) {
    const id = 'XST-' + String(i).padStart(6, '0');
    instructions.push({instruction_id: id, amount_minor, unit, beneficiary_ref: 'BEN-' + String(i).padStart(6, '0')});
    let tick = i + r.int(profile.includeDelay[0], profile.includeDelay[1]);
    if (r.permille(profile.dropPermille)) { notice(tick, {kind: 'DROPPED', instruction_id: id}); tick += r.int(1, 3); }
    let reverted = r.permille(profile.revertPermille), finalBlock = null;
    for (let attempt = 0; attempt < 4 && finalBlock === null; attempt++) {
      const block = 'B' + String(++blockSeq).padStart(6, '0');
      if (attempt > 0 && r.permille(profile.flipOnReincludePermille)) reverted = !reverted;
      const execution = reverted ? 'REVERTED' : 'SUCCESS';
      notice(tick, {kind: 'INCLUDED', instruction_id: id, block, depth: 1, execution, amount_minor, unit});
      const lastTry = attempt === 3;
      const reorgAt = !lastTry && r.permille(profile.deepReorgPermille) ? r.int(3, profile.finalizeAfter - 1)
        : !lastTry && r.permille(profile.shallowReorgPermille) ? r.int(1, 2) : null;
      let depth = 1;
      for (; depth < profile.finalizeAfter; depth++) {
        if (reorgAt !== null && depth === reorgAt) break;
        notice(tick + depth, {kind: 'CONFIRMED', instruction_id: id, block, depth: depth + 1, execution});
      }
      if (reorgAt !== null) { notice(tick + depth, {kind: 'REORGED_OUT', instruction_id: id, block}); tick += depth + r.int(1, 2); continue; }
      finalBlock = block;
      notice(tick + depth, reverted ? {kind: 'REVERTED_FINAL', instruction_id: id, block} : {kind: 'FINALIZED', instruction_id: id, block});
      if (r.permille(profile.contradictPermille)) notice(tick + depth + r.int(1, 3), {kind: 'REORGED_OUT', instruction_id: id, block});   // a faulty notifier
    }
    truth[id] = {outcome: reverted ? 'REVERTED' : 'FINAL', block: finalBlock};
  }
  // Redelivery (same notice id) and repetition (same fact, new notice id) by a second notifier.
  for (const e of events.slice()) {
    if (r.permille(profile.duplicatePermille)) events.push({tick: e.tick + r.int(0, 3), n: e.n});
    if (r.permille(profile.repeatPermille)) events.push({tick: e.tick + r.int(0, 3), n: Object.assign({}, e.n, {notice_id: 'N' + String(++noticeSeq).padStart(7, '0')})});
  }
  // Order by tick, then shuffle inside a sliding window (late and out-of-order delivery).
  events.sort((x, y) => x.tick - y.tick || (x.n.notice_id < y.n.notice_id ? -1 : x.n.notice_id > y.n.notice_id ? 1 : 0));
  const out = events.map(e => e.n), w = profile.reorderWindow;
  if (w > 1) for (let i = 0; i < out.length; i++) { const j = Math.min(out.length - 1, i + r.int(0, w - 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return {instructions, notices: out, truth};
}

/**
 * Run a simulation through a tracker and score it against the generated truth. `suspendedEvery`
 * makes every n-th instruction's asset non-deliverable at finality (an asset suspended meanwhile).
 */
export function runExternalScenario({seed, count, profile, finality, suspendedEvery = 0}) {
  const sim = simulateExternalChain({seed, count, profile});
  const t = createExternalSettlementTracker({finality});
  for (const ins of sim.instructions) t.instruct(ins);
  const position = new Map(), postedAt = new Map();
  sim.notices.forEach((n, i) => {
    const before = t.record(n.instruction_id);
    t.apply(n, {deliverable: rec => !(suspendedEvery > 0 && Number(rec.instruction_id.slice(4)) % suspendedEvery === 0)});
    const after = t.record(n.instruction_id);
    if (before && after && before.internal === 'HELD_IN_CLEARING' && after.internal !== 'HELD_IN_CLEARING') postedAt.set(n.instruction_id, i);
    if (!position.has(n.instruction_id)) position.set(n.instruction_id, i);
  });
  let unsafe = 0, reorganisedBlock = 0, matched = 0, pending = 0;
  for (const rec of t.records()) {
    const truth = sim.truth[rec.instruction_id];
    if (rec.internal === 'HELD_IN_CLEARING') { pending++; continue; }
    const internalOutcome = rec.internal === 'RELEASED' ? 'REVERTED' : 'FINAL';
    if (internalOutcome !== truth.outcome) unsafe++;
    else if (rec.block !== truth.block) reorganisedBlock++;     // same outcome, but posted on a block that was later reorganised out
    else matched++;
  }
  const lags = [...postedAt].map(([id, i]) => i - position.get(id)).sort((a, b) => a - b);
  const byReason = {};
  for (const v of t.reviews()) { const k = v.reason.split(':')[0]; byReason[k] = (byReason[k] || 0) + 1; }
  return {seed, count, finality: t.policy, notices: sim.notices.length, counts: t.counts(), outcome_matches_truth: matched, posted_on_reorganised_block: reorganisedBlock,
    posted_outcome_differs_from_truth: unsafe, still_held_in_clearing: pending, reviews: t.reviews().length, reviews_by_reason: byReason, invariant_problems: t.invariantProblems(),
    notices_to_posting: lags.length ? {p50: lags[Math.floor(lags.length * 0.5)], max: lags[lags.length - 1]} : null,
    digest: hashObject({records: t.records(), reviews: t.reviews(), counts: t.counts()})};
}
