/**
 * Phase IV — three-layer reconciliation. Pure: same inputs, same findings (no clock, no I/O).
 *
 * Layers compared:
 *   1. the internal ledger and the DvP settlement records (what the journal produced),
 *   2. an external payment statement (mock escrow agent or local-chain observer: amounts, and quantities
 *      when the asset leg moves on the same system),
 *   3. an external registry statement (mock registry: transfers of the asset leg).
 *
 * Every finding says whether it may be fixed automatically or needs a two-person human decision:
 *   AUTO            the outside world gave final, consistent evidence (apply it exactly like a provider notice),
 *                   or the difference is informational (a stale notice, a reorganisation before finality).
 *   HUMAN_APPROVAL  amounts or quantities differ, something was paid twice, an external transfer has no
 *                   internal record, a final outcome contradicts the journal, or the registry changed after
 *                   settlement. Nothing is posted or released until two people decide.
 *
 * The statements are research inputs from mock adapters. A clean run proves that these records agree with each
 * other, not that any real transfer, registry entry or right exists.
 */
import {hashObject} from '../shared/canonical.mjs';

export const RECONCILIATION_ENGINE_VERSION = 'nftm-reconciliation/2';
/**
 * Rule sets by number. A journal line replays with the rules of the execution version that wrote it, so rule set 1 stays
 * available for lines of execution version 3. Rule set 2 (execution version 4) adds the double-transfer rule below.
 */
export const RECONCILIATION_RULES = Object.freeze({1: 'nftm-reconciliation/1', 2: RECONCILIATION_ENGINE_VERSION});
export const FINDING_KINDS = Object.freeze(['AMOUNT_MISMATCH', 'QUANTITY_MISMATCH', 'DOUBLE_POSTING', 'UNCONFIRMED_SETTLEMENT', 'UNKNOWN_EXTERNAL_TX',
  'DUPLICATE_NOTICE', 'CHAIN_REORG', 'REGISTRY_STATE_CHANGED', 'JOURNAL_EXTERNAL_MISMATCH']);
/** Which statement must show the external leg of each method. INTERNAL_ATOMIC has no external leg. */
export const EXPECTED_STATEMENT = Object.freeze({INTERNAL_ATOMIC: null, ESCROW: 'payment', EXTERNAL_REGISTRY: 'registry', ONCHAIN_LOCAL: 'payment'});
const EXECUTED = new Set(['EXECUTING', 'CONFIRMING', 'RECONCILIATION_REQUIRED', 'SETTLED', 'FAILED']);
const OPEN = new Set(['EXECUTING', 'CONFIRMING', 'RECONCILIATION_REQUIRED']);

function finding(kind, resolution, action, fields) {
  const f = {kind, resolution, action, dvp_id: fields.dvp_id ?? null, external_ref: fields.external_ref ?? null, provider_id: fields.provider_id ?? null,
    participant_ref: fields.participant_ref ?? null, detail: fields.detail ?? {}};
  return Object.assign({finding_id: 'F-' + hashObject(f).slice(0, 24)}, f);
}
const big = v => v === undefined || v === null ? null : BigInt(v);

/**
 * internal:  [{dvp_id, status, method, provider_id?, buyer_pays, quantity, conflict, external_refs: [{provider_id, external_ref}], settlement_entries, corrected?}]
 *            (amounts as strings or BigInt; settlement_entries = number of SETTLEMENT ledger entries with ref = dvp_id)
 * notices:   [{notice_id, dvp_id, kind, effect, reasons}]
 * payment / registry: {provider_id, items: [{external_ref, dvp_id, amount_minor?, quantity_atoms?, status: FINAL|PENDING|REVERTED|UNKNOWN, participant_ref?}]}
 */
export function reconcile({internal, notices = [], payment = {provider_id: null, items: []}, registry = {provider_id: null, items: []}, rules = 2}) {
  if (!Number.isInteger(rules) || !Object.hasOwn(RECONCILIATION_RULES, rules)) throw new Error('RECONCILIATION_RULES_UNKNOWN:' + rules);
  const strict = rules >= 2;
  const out = [];
  const byDvp = new Map(internal.map(s => [s.dvp_id, s]));
  const refOwner = new Map();
  for (const s of internal) for (const r of s.external_refs || []) refOwner.set(r.provider_id + '|' + r.external_ref, s.dvp_id);
  const matched = new Set();
  let inScope = 0;
  const itemsFor = (statement, layer, s) => (statement.items || []).filter((item, i) => {
    const hit = item.dvp_id === s.dvp_id || refOwner.get(statement.provider_id + '|' + item.external_ref) === s.dvp_id;
    if (hit) matched.add(layer + ':' + i);
    return hit;
  });

  // Two final items for one settlement, and (rule set 2) more than one external transfer whatever their states, are decided by
  // a person and nothing is applied automatically. A second transfer that is still pending is a double payment in progress,
  // and a single final item may not be the transfer this instruction created. (Found by the Phase IV fault schedule.)
  const doubleTransfers = (s, layer, statement, items) => {
    const finals = items.filter(i => i.status === 'FINAL'), transfers = new Set(items.map(i => i.external_ref)).size;
    if (finals.length > 1) out.push(finding('DOUBLE_POSTING', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, provider_id: statement.provider_id, detail: {layer, final_items: finals.map(i => i.external_ref).sort()}}));
    if (strict && transfers > 1 && finals.length <= 1) out.push(finding('DOUBLE_POSTING', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, provider_id: statement.provider_id,
      detail: {layer, items: items.map(i => i.external_ref + ':' + i.status).sort()}}));
    return {finals, single: strict ? transfers === 1 : true};
  };

  for (const s of internal) {
    const buyerPays = big(s.buyer_pays), quantity = big(s.quantity);
    // Internal layer: a settlement is posted at most once.
    if (s.settlement_entries > 1) out.push(finding('DOUBLE_POSTING', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, detail: {layer: 'internal', settlement_entries: s.settlement_entries}}));
    if (s.status === 'SETTLED' && s.settlement_entries === 0) out.push(finding('JOURNAL_EXTERNAL_MISMATCH', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, detail: {layer: 'internal', reason: 'SETTLED_WITHOUT_POSTING'}}));
    const layer = EXPECTED_STATEMENT[s.method];
    let statement = layer === 'payment' ? payment : layer === 'registry' ? registry : null;
    // A settlement corrected by a two-person decision is closed: its external items are matched, and its status is not
    // compared again. Rule set 1 stopped there. Rule set 2 still reports a further transfer for it, because a transfer
    // that appears after the correction moves money or units again. (Found while writing formal/tla/DvPSettlement.tla.)
    if (s.corrected) {
      const items = {payment: itemsFor(payment, 'payment', s), registry: itemsFor(registry, 'registry', s)};
      if (strict && statement && !(s.provider_id && statement.provider_id && statement.provider_id !== s.provider_id)) doubleTransfers(s, layer, statement, items[layer]);
      continue;
    }
    // A statement from another provider of the same layer does not cover this settlement (one run per provider pair).
    if (statement && s.provider_id && statement.provider_id && statement.provider_id !== s.provider_id) {
      // ...but an item of that provider that claims this settlement is a transfer nobody instructed.
      for (const item of itemsFor(statement, layer, s)) out.push(finding('UNKNOWN_EXTERNAL_TX', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, external_ref: item.external_ref,
        provider_id: statement.provider_id, participant_ref: item.participant_ref, detail: {reason: 'PROVIDER_NOT_INSTRUCTED', instructed: s.provider_id, status: item.status}}));
      statement = null;
    }
    if (statement || !layer) inScope++;
    // Items in the other statement (or any statement for INTERNAL_ATOMIC) that point at this settlement are unexpected.
    for (const [other, st] of [['payment', payment], ['registry', registry]]) {
      if (other === layer) continue;
      for (const item of itemsFor(st, other, s)) out.push(finding('UNKNOWN_EXTERNAL_TX', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, external_ref: item.external_ref, provider_id: st.provider_id,
        participant_ref: item.participant_ref, detail: {reason: 'UNEXPECTED_LAYER', layer: other, status: item.status}}));
    }
    if (!statement) continue;
    const items = itemsFor(statement, layer, s);
    if (!EXECUTED.has(s.status)) {
      for (const item of items) out.push(finding('UNKNOWN_EXTERNAL_TX', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, external_ref: item.external_ref, provider_id: statement.provider_id,
        participant_ref: item.participant_ref, detail: {reason: 'EXTERNAL_TX_BEFORE_EXECUTION', status: s.status}}));
      continue;
    }
    const reverted = items.filter(i => i.status === 'REVERTED'), {finals, single} = doubleTransfers(s, layer, statement, items);
    const final = finals.length === 1 ? finals[0] : null;
    const mismatches = [];
    if (final && final.amount_minor !== undefined && big(final.amount_minor) !== buyerPays) mismatches.push(finding('AMOUNT_MISMATCH', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, external_ref: final.external_ref, provider_id: statement.provider_id,
      detail: {internal: buyerPays.toString(), external: String(final.amount_minor)}}));
    if (final && final.quantity_atoms !== undefined && big(final.quantity_atoms) !== quantity) mismatches.push(finding('QUANTITY_MISMATCH', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, external_ref: final.external_ref, provider_id: statement.provider_id,
      detail: {internal: quantity.toString(), external: String(final.quantity_atoms)}}));
    out.push(...mismatches);
    if (s.status === 'SETTLED') {
      if (!final && reverted.length) out.push(finding(layer === 'registry' ? 'REGISTRY_STATE_CHANGED' : 'JOURNAL_EXTERNAL_MISMATCH', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id,
        external_ref: reverted[0].external_ref, provider_id: statement.provider_id, detail: {internal: 'SETTLED', external: 'REVERTED'}}));
      else if (!final) out.push(finding('UNCONFIRMED_SETTLEMENT', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, provider_id: statement.provider_id,
        detail: {internal: 'SETTLED', external: items.length ? items.map(i => i.status).sort().join('+') : 'ABSENT'}}));
    } else if (s.status === 'FAILED') {
      if (final) out.push(finding('JOURNAL_EXTERNAL_MISMATCH', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, external_ref: final.external_ref, provider_id: statement.provider_id,
        detail: {internal: 'FAILED', external: 'FINAL'}}));
    } else if (OPEN.has(s.status)) {
      if (final && !mismatches.length && finals.length === 1 && single && !s.conflict) out.push(finding('UNCONFIRMED_SETTLEMENT', 'AUTO', 'APPLY_FINAL_EVIDENCE', {dvp_id: s.dvp_id, external_ref: final.external_ref,
        provider_id: statement.provider_id, detail: {internal: s.status, external: 'FINAL', amount_minor: final.amount_minor === undefined ? null : String(final.amount_minor), quantity_atoms: final.quantity_atoms === undefined ? null : String(final.quantity_atoms)}}));
      else if (!final && reverted.length && (strict ? single : !items.some(i => i.status === 'PENDING')) && !s.conflict) out.push(finding('UNCONFIRMED_SETTLEMENT', 'AUTO', 'APPLY_DEFINITIVE_FAILURE', {dvp_id: s.dvp_id,
        external_ref: reverted[0].external_ref, provider_id: statement.provider_id, detail: {internal: s.status, external: 'REVERTED'}}));
      else if (s.status === 'RECONCILIATION_REQUIRED') out.push(finding('UNCONFIRMED_SETTLEMENT', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: s.dvp_id, provider_id: statement.provider_id,
        detail: {internal: s.status, external: items.length ? items.map(i => i.status).sort().join('+') : 'ABSENT', conflict: !!s.conflict}}));
    }
  }
  // External items with no internal settlement at all.
  for (const [layer, statement] of [['payment', payment], ['registry', registry]]) {
    (statement.items || []).forEach((item, i) => {
      if (matched.has(layer + ':' + i)) return;
      const known = item.dvp_id && byDvp.has(item.dvp_id);
      if (!known) out.push(finding('UNKNOWN_EXTERNAL_TX', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: null, external_ref: item.external_ref, provider_id: statement.provider_id,
        participant_ref: item.participant_ref, detail: {layer, claimed_dvp_id: item.dvp_id ?? null, status: item.status}}));
    });
  }
  // Notice history.
  for (const n of notices) {
    if (n.effect === 'NOTICE_CONFLICT') out.push(finding('DUPLICATE_NOTICE', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: n.dvp_id, detail: {notice_id: n.notice_id, reason: 'SAME_ID_DIFFERENT_CONTENT'}}));
    else if (n.effect === 'STALE_IGNORED') out.push(finding('DUPLICATE_NOTICE', 'AUTO', 'NONE', {dvp_id: n.dvp_id, detail: {notice_id: n.notice_id, reason: 'STALE_OR_REORDERED'}}));
    else if (n.effect === 'ORPHAN_NOTICE') out.push(finding('UNKNOWN_EXTERNAL_TX', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION', {dvp_id: n.dvp_id, detail: {notice_id: n.notice_id, reason: 'ORPHAN_NOTICE'}}));
    else if (n.effect === 'REORG_WAIT') out.push(finding('CHAIN_REORG', 'AUTO', 'NONE', {dvp_id: n.dvp_id, detail: {notice_id: n.notice_id, reason: 'REORG_BEFORE_FINALITY'}}));
    else if (n.effect === 'CONTRADICTION_REVIEW') out.push(finding(n.kind === 'REORGED_OUT' ? 'CHAIN_REORG' : 'JOURNAL_EXTERNAL_MISMATCH', 'HUMAN_APPROVAL', 'OPEN_EXCEPTION',
      {dvp_id: n.dvp_id, detail: {notice_id: n.notice_id, reasons: n.reasons}}));
  }
  const unique = new Map();
  for (const f of out) if (!unique.has(f.finding_id)) unique.set(f.finding_id, f);
  const findings = [...unique.values()].sort((a, b) => (a.dvp_id || '').localeCompare(b.dvp_id || '') || a.kind.localeCompare(b.kind) || a.finding_id.localeCompare(b.finding_id));
  const summary = Object.fromEntries(FINDING_KINDS.map(k => [k, findings.filter(f => f.kind === k).length]));
  return {engine: RECONCILIATION_RULES[rules], findings, summary, auto: findings.filter(f => f.resolution === 'AUTO').length,
    human: findings.filter(f => f.resolution === 'HUMAN_APPROVAL').length, settlements_checked: internal.length, settlements_in_scope: inScope};
}
