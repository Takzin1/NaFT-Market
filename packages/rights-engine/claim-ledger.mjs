/**
 * Claim ledger: three separate checks over synthetic registry data (PROJECT VERITAS Gate B-1).
 *
 *   DOUBLE_ISSUANCE  the same claim (activity, methodology, overlapping monitoring period) or the same serial
 *                    numbers issued more than once
 *   DOUBLE_COUNTING  one reduction counted by two instruments: the same field or activity and period under
 *                    another methodology, the same evidence root, or the same units retired twice
 *   DOUBLE_TRANSFER  units transferred by a party that no longer holds them: competing transfers, re-transfer of
 *                    a partly transferred range, transfer after retirement or after the block's validity ended
 *
 * The three checks never share a verdict: a FAIL in one does not change another. Each is PASS, FAIL or UNKNOWN.
 * UNKNOWN means the data cannot decide (a sequence gap from a delayed registry, units the ledger does not know,
 * a missing activity or period). Unknown is reported for a person to review; it is not turned into FAIL.
 *
 * Registry events are applied in the registry's sequence order, not the order they arrived. An event repeated
 * with the same content is ignored; the same event id with different content is a finding. Events after a gap
 * in the sequence are not applied: the ranges they touch stay UNKNOWN until the gap is filled.
 *
 * Input is synthetic registry data. A PASS here is a consistency check of that data, not a registry statement,
 * a certification or a legal right.
 */
import {hashObject} from '../shared/canonical.mjs';
import {ensure} from '../shared/errors.mjs';

export const CLAIM_LEDGER_SCHEMA = 'nftm-claim-ledger-check/1';
export const CHECKS = Object.freeze(['DOUBLE_ISSUANCE', 'DOUBLE_COUNTING', 'DOUBLE_TRANSFER']);
export const EVENT_TYPES = Object.freeze(['TRANSFER', 'RETIREMENT']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const overlap = (a, b) => (a && b && DATE.test(a.start) && DATE.test(a.end) && DATE.test(b.start) && DATE.test(b.end))
  ? (a.start <= b.end && b.start <= a.end ? {start: a.start > b.start ? a.start : b.start, end: a.end < b.end ? a.end : b.end} : false)
  : null; // null: a period is missing, the overlap cannot be decided
const rangesOverlap = (a, b) => a.serial_start <= b.serial_end && b.serial_start <= a.serial_end;
const span = r => ({serial_start: r.serial_start, serial_end: r.serial_end});

function checkBlock(b) {
  ensure(b && typeof b.registry_id === 'string' && typeof b.block_id === 'string', 'CLAIM_LEDGER_BLOCK_INVALID', 400);
  ensure(Number.isSafeInteger(b.serial_start) && Number.isSafeInteger(b.serial_end) && b.serial_start >= 0 && b.serial_end >= b.serial_start, 'CLAIM_LEDGER_SERIALS_INVALID', 400);
  ensure(typeof b.holder === 'string' && b.holder.length > 0, 'CLAIM_LEDGER_HOLDER_INVALID', 400);
}
function checkEvent(e) {
  ensure(e && typeof e.registry_id === 'string' && typeof e.event_id === 'string' && Number.isSafeInteger(e.seq) && e.seq >= 1 && EVENT_TYPES.includes(e.type), 'CLAIM_LEDGER_EVENT_INVALID', 400);
  ensure(Number.isSafeInteger(e.serial_start) && Number.isSafeInteger(e.serial_end) && e.serial_end >= e.serial_start, 'CLAIM_LEDGER_SERIALS_INVALID', 400);
  ensure(typeof e.from === 'string' && (e.type !== 'TRANSFER' || (typeof e.to === 'string' && e.to !== e.from)), 'CLAIM_LEDGER_PARTY_INVALID', 400);
}

/** Holdings of one block as disjoint ranges [{serial_start, serial_end, holder, retired}], kept sorted. */
function splitAt(ranges, s, e) {
  const out = [];
  for (const r of ranges) {
    if (r.serial_end < s || r.serial_start > e) { out.push(r); continue; }
    if (r.serial_start < s) out.push({...r, serial_end: s - 1});
    out.push({...r, serial_start: Math.max(r.serial_start, s), serial_end: Math.min(r.serial_end, e)});
    if (r.serial_end > e) out.push({...r, serial_start: e + 1});
  }
  return out;
}

/**
 * @param input.blocks  issuance blocks: {registry_id, block_id, serial_start, serial_end, holder, activity_id, field_id,
 *                      methodology_id, methodology_version, monitoring: {start, end}, evidence_root?, valid_until?}
 * @param input.events  registry events: {registry_id, event_id, seq, type: TRANSFER|RETIREMENT, serial_start, serial_end, from, to?, at}
 * @param input.registry_heads  optional {registry_id: last sequence number the registry says it has published}
 */
export function checkClaimLedger({blocks = [], events = [], registry_heads = {}} = {}) {
  blocks.forEach(checkBlock); events.forEach(checkEvent);
  const findings = {DOUBLE_ISSUANCE: [], DOUBLE_COUNTING: [], DOUBLE_TRANSFER: []};
  const notes = [];
  const add = (check, verdict, code, detail) => findings[check].push({verdict, code, ...detail});
  const sorted = [...blocks].sort((a, b) => a.registry_id === b.registry_id ? a.serial_start - b.serial_start : a.registry_id < b.registry_id ? -1 : 1);

  // ---- issuance and counting: pairs of blocks
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    if (!a.activity_id || !a.methodology_id || !a.monitoring) add('DOUBLE_ISSUANCE', 'UNKNOWN', 'CLAIM_DATA_INCOMPLETE', {block_id: a.block_id});
    if (!a.field_id && !a.activity_id) add('DOUBLE_COUNTING', 'UNKNOWN', 'CLAIM_DATA_INCOMPLETE', {block_id: a.block_id});
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j], pair = {block_id: a.block_id, other_block_id: b.block_id};
      if (a.registry_id === b.registry_id && rangesOverlap(a, b)) add('DOUBLE_ISSUANCE', 'FAIL', 'SERIALS_ISSUED_TWICE', {...pair, serials: {serial_start: Math.max(a.serial_start, b.serial_start), serial_end: Math.min(a.serial_end, b.serial_end)}});
      const period = overlap(a.monitoring, b.monitoring);
      const sameActivity = a.activity_id && a.activity_id === b.activity_id, sameField = a.field_id && a.field_id === b.field_id;
      if (period === null && (sameActivity || sameField)) { add(a.methodology_id === b.methodology_id ? 'DOUBLE_ISSUANCE' : 'DOUBLE_COUNTING', 'UNKNOWN', 'PERIOD_MISSING', pair); continue; }
      if (period && sameActivity && a.methodology_id === b.methodology_id)
        add('DOUBLE_ISSUANCE', 'FAIL', 'SAME_CLAIM_ISSUED_TWICE', {...pair, period, methodology_versions: [a.methodology_version ?? null, b.methodology_version ?? null], registries: [a.registry_id, b.registry_id]});
      else if (period && (sameActivity || sameField) && a.methodology_id !== b.methodology_id)
        add('DOUBLE_COUNTING', 'FAIL', 'SAME_REDUCTION_OTHER_METHODOLOGY', {...pair, period, methodologies: [a.methodology_id, b.methodology_id], on: sameActivity ? 'activity' : 'field'});
      if (a.evidence_root && a.evidence_root === b.evidence_root) add('DOUBLE_COUNTING', 'FAIL', 'SAME_EVIDENCE_ROOT', pair);
    }
  }

  // ---- transfers and retirements: replay per registry in sequence order
  const holdings = new Map(sorted.map(b => [b.block_id, [{serial_start: b.serial_start, serial_end: b.serial_end, holder: b.holder, retired: false}]]));
  const byId = new Map();
  for (const e of events) {
    const seen = byId.get(e.event_id);
    if (!seen) { byId.set(e.event_id, {event: e, hash: hashObject(e)}); continue; }
    if (seen.hash === hashObject(e)) notes.push({code: 'DUPLICATE_EVENT_IGNORED', event_id: e.event_id});
    else add('DOUBLE_TRANSFER', 'FAIL', 'EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT', {event_id: e.event_id});
  }
  const unique = [...byId.values()].map(x => x.event);
  const registries = [...new Set(unique.map(e => e.registry_id).concat(Object.keys(registry_heads)))].sort();
  const pending = [];
  for (const reg of registries) {
    const list = unique.filter(e => e.registry_id === reg);
    const arrival = list.map(e => e.seq), ordered = list.slice().sort((x, y) => x.seq - y.seq);
    if (arrival.some((s, k) => k > 0 && s < arrival[k - 1])) notes.push({code: 'EVENTS_REORDERED_BY_SEQUENCE', registry_id: reg});
    const bySeq = new Map();
    for (const e of ordered) {
      if (bySeq.has(e.seq)) { add('DOUBLE_TRANSFER', 'FAIL', 'TWO_EVENTS_WITH_ONE_SEQUENCE', {registry_id: reg, seq: e.seq, event_ids: [bySeq.get(e.seq).event_id, e.event_id]}); continue; }
      bySeq.set(e.seq, e);
    }
    // The registry may say it has published more than arrived (registry_heads): the missing tail is a gap too.
    const head = Number.isSafeInteger(registry_heads[reg]) ? registry_heads[reg] : 0;
    const last = Math.max(head, ...bySeq.keys(), 0);
    for (let seq = 1; seq <= last; seq++) {
      const e = bySeq.get(seq);
      if (!e) {
        const waiting = [...bySeq.values()].filter(x => x.seq > seq);
        pending.push(...waiting);
        add('DOUBLE_TRANSFER', 'UNKNOWN', 'REGISTRY_SEQUENCE_GAP', {registry_id: reg, missing_seq: seq, waiting: waiting.map(x => x.event_id)});
        break;
      }
      applyEvent(e);
    }
  }
  function applyEvent(e) {
    const block = sorted.find(b => b.registry_id === e.registry_id && e.serial_start >= b.serial_start && e.serial_end <= b.serial_end);
    if (!block) { add('DOUBLE_TRANSFER', 'UNKNOWN', 'UNITS_NOT_IN_ANY_KNOWN_BLOCK', {event_id: e.event_id, serials: span(e)}); return; }
    let ranges = splitAt(holdings.get(block.block_id), e.serial_start, e.serial_end);
    const touched = ranges.filter(r => r.serial_start >= e.serial_start && r.serial_end <= e.serial_end);
    const retired = touched.filter(r => r.retired), others = touched.filter(r => !r.retired && r.holder !== e.from);
    const base = {event_id: e.event_id, block_id: block.block_id, serials: span(e)};
    if (e.type === 'RETIREMENT') {
      if (retired.length) add('DOUBLE_COUNTING', 'FAIL', 'UNITS_RETIRED_TWICE', {...base, retired_ranges: retired.map(span)});
      if (others.length) add('DOUBLE_TRANSFER', 'FAIL', 'RETIREMENT_BY_NON_HOLDER', {...base, holders: [...new Set(others.map(r => r.holder))]});
      if (retired.length || others.length) return;
      ranges = ranges.map(r => r.serial_start >= e.serial_start && r.serial_end <= e.serial_end ? {...r, retired: true, retired_by_event: e.event_id} : r);
    } else {
      if (retired.length) { add('DOUBLE_TRANSFER', 'FAIL', 'TRANSFER_AFTER_RETIREMENT', {...base, retired_ranges: retired.map(span)}); return; }
      if (block.valid_until && typeof e.at === 'string' && e.at.slice(0, 10) > block.valid_until) { add('DOUBLE_TRANSFER', 'FAIL', 'TRANSFER_AFTER_VALIDITY', {...base, valid_until: block.valid_until, at: e.at}); return; }
      if (others.length) { add('DOUBLE_TRANSFER', 'FAIL', 'TRANSFER_BY_NON_HOLDER', {...base, from: e.from, holders: [...new Set(others.map(r => r.holder))]}); return; }
      ranges = ranges.map(r => r.serial_start >= e.serial_start && r.serial_end <= e.serial_end ? {...r, holder: e.to} : r);
    }
    holdings.set(block.block_id, merge(ranges));
  }
  // Ranges touched by events waiting behind a gap cannot be decided yet.
  const undecided = pending.map(e => ({event_id: e.event_id, registry_id: e.registry_id, serials: span(e)}));
  const checks = CHECKS.map(check => {
    const f = findings[check];
    const status = f.some(x => x.verdict === 'FAIL') ? 'FAIL' : f.some(x => x.verdict === 'UNKNOWN') ? 'UNKNOWN' : 'PASS';
    return {check, status, findings: f, human_review_required: status !== 'PASS'};
  });
  return {schema: CLAIM_LEDGER_SCHEMA, checks, holdings: Object.fromEntries([...holdings].map(([k, v]) => [k, v])), undecided_events: undecided, notes,
    boundary: 'Consistency check of synthetic registry data. PASS is not a registry statement, a certification or a legal right; UNKNOWN needs a person, not a refusal.'};
}
function merge(ranges) {
  const out = [];
  for (const r of ranges.slice().sort((a, b) => a.serial_start - b.serial_start)) {
    const p = out.at(-1);
    if (p && p.holder === r.holder && p.retired === r.retired && p.serial_end + 1 === r.serial_start && (p.retired_by_event ?? null) === (r.retired_by_event ?? null)) p.serial_end = r.serial_end;
    else out.push({...r});
  }
  return out;
}
