/**
 * Token mirror of market credit records on the in-process research EVM (MockCreditToken), and an independent check of
 * its event log.
 *
 *   creditTerms(record)                      the on-chain terms for a record that a registry has issued
 *   expectedTokenState(record)               what the token of a record should show
 *   mirrorActions(record, onchain, options)  the contract calls that bring the token in line with the record
 *   readTokenState(token, ids, addresses)    reads the contract
 *   verifyCreditToken({...})                 rebuilds the token state from the event log alone and compares it with
 *                                            the contract and with the market records; returns findings
 *
 * The market record, and the registry it names, are the reference. A token is not a registry right, and the verifier
 * never treats a token balance as a holder: it lists units held outside the registry holder as information, never as a
 * transfer of rights. Nothing here touches a network or a key. This module imports no market code; records are passed in.
 */
import {createHash} from 'node:crypto';
import {labelToBytes32, keccakHex} from './abi.mjs';

export const BOUNDARY = 'Research token mirror on an in-process EVM. The market record and the registry it names are the reference; '
  + 'a token is not a registry right, not a certified credit, not a J-Credit and not an offset claim, and holding one conveys nothing.';
export const VERIFICATION_STATUS = ['None', 'Verified', 'Disputed', 'Invalidated'];
export const RETIREMENT_STATUS = ['None', 'Pending', 'PartiallyRetired', 'FullyRetired'];
export const REQUEST_STATUS = ['None', 'Pending', 'Confirmed', 'Cancelled'];
export const KIND = Object.freeze({CREDIT_REFERENCE: keccakHex('CREDIT_REFERENCE'), EVIDENCE_ROOT: keccakHex('EVIDENCE_ROOT'),
  REGISTRY_REFERENCE: keccakHex('REGISTRY_REFERENCE'), ISSUANCE_REFERENCE: keccakHex('ISSUANCE_REFERENCE')});
/** Token units are integer millionths of the registry quantity (the rights engine keeps six decimals). */
export const UNIT_DECIMALS = 6;
export const TERM_FIELDS = ['creditReferenceId', 'evidenceRootHash', 'methodologyVersion', 'registryReference', 'issuanceReference', 'quantity'];
const ZERO = '0x' + '0'.repeat(40);
const HEX64 = /^[0-9a-f]{64}$/;

const fail = code => { const e = new Error(code); e.code = code; throw e; };
const sha = text => '0x' + createHash('sha256').update(text, 'utf8').digest('hex');
const hex32 = (h, what) => { if (!HEX64.test(h || '')) fail('MIRROR_HASH_INVALID:' + what); return '0x' + h; };
const lastEntry = (record, transition) => [...record.history].reverse().find(e => e.transition === transition) || null;

/** A decimal with at most six places as integer token units. */
export function toUnits(decimal) {
  const m = /^(0|[1-9][0-9]{0,30})(?:\.([0-9]{1,6}))?$/.exec(String(decimal));
  if (!m) fail('MIRROR_QUANTITY_INVALID');
  return BigInt(m[1]) * 10n ** BigInt(UNIT_DECIMALS) + BigInt((m[2] || '').padEnd(UNIT_DECIMALS, '0'));
}
/** CRL-000001 -> 1n. The token id is the record number, so it can be read back without a lookup table. */
export function tokenIdOf(creditId) {
  const m = /^CRL-([0-9]{6,12})$/.exec(creditId || '');
  if (!m || BigInt(m[1]) === 0n) fail('MIRROR_CREDIT_ID_INVALID');
  return BigInt(m[1]);
}

/**
 * The terms recorded on chain for a credit record. Only a record that a registry has confirmed (record.registry set,
 * from the CONFIRM_ISSUANCE history entry) has terms.
 * - creditReferenceId: the record id as bytes32 text;
 * - evidenceRootHash: the record's evidence Merkle root (RFC 6962, SHA-256);
 * - methodologyVersion: the hash of the frozen methodology pack the record was quantified with (it pins id and version);
 * - registryReference: SHA-256 of "registry_id:registry_reference";
 * - issuanceReference: the hash of the CONFIRM_ISSUANCE history entry (it commits to the registry event the market applied);
 * - quantity: the registry-confirmed quantity in token units. The research estimate is never used for it.
 */
export function creditTerms(record) {
  if (!record || !record.registry) fail('MIRROR_CREDIT_NOT_ISSUED_BY_REGISTRY');
  const issuance = lastEntry(record, 'CONFIRM_ISSUANCE');
  if (!issuance) fail('MIRROR_ISSUANCE_ENTRY_MISSING');
  if (!record.quantification || !record.quantification.pack_hash) fail('MIRROR_METHODOLOGY_PACK_MISSING');
  return {
    creditReferenceId: labelToBytes32(record.credit_id),
    evidenceRootHash: hex32(record.evidence_root, 'evidence_root'),
    methodologyVersion: hex32(record.quantification.pack_hash, 'pack_hash'),
    registryReference: sha(record.registry.registry_id + ':' + record.registry.registry_reference),
    issuanceReference: hex32(issuance.entry_hash, 'issuance_entry'),
    quantity: toUnits(record.registry.issued_quantity),
  };
}

/** The token state a record calls for: its verification status, and whether outstanding units must be held. */
export function expectedTokenState(record) {
  const status = record.state === 'INVALIDATED' ? 'Invalidated' : record.state === 'DISPUTED' ? 'Disputed' : 'Verified';
  return {status, hold_outstanding_units: record.state === 'RETIRED' || record.state === 'INVALIDATED'};
}

/**
 * Contract calls that bring the token of `record` in line with the record, as [{fn, args, from_role}], in order.
 * `onchain` is readTokenState(...)[id] or null. `addresses` maps tenants to addresses (the first mint goes to the
 * registry holder's address). Pending retirement requests are confirmed only when the record is RETIRED, with the hash
 * of the CONFIRM_RETIREMENT history entry.
 */
export function mirrorActions(record, onchain, {addresses = {}, pendingRequests = []} = {}) {
  const id = tokenIdOf(record.credit_id), out = [];
  const reason = sha('MIRROR:' + record.credit_id + ':' + record.state + ':' + record.history[record.history.length - 1].entry_hash);
  const want = expectedTokenState(record);
  if (!onchain || onchain.status === 'None') {
    if (!record.registry || want.status !== 'Verified' || record.state === 'RETIRED' || !record.registry.reconciled) return out;
    const terms = creditTerms(record), to = addresses[record.holder_tenant];
    if (!to) fail('MIRROR_HOLDER_ADDRESS_UNKNOWN:' + record.holder_tenant);
    out.push({fn: 'defineCredit', args: [id, termsTuple(terms)], from_role: 'ISSUER_ROLE'});
    out.push({fn: 'mint', args: [to, id, terms.quantity], from_role: 'ISSUER_ROLE'});
    return out;
  }
  if (onchain.status !== want.status && onchain.status !== 'Invalidated') out.push({fn: 'setVerificationStatus', args: [id, VERIFICATION_STATUS.indexOf(want.status), reason], from_role: 'OPERATOR_ROLE'});
  const confirming = record.state === 'RETIRED' ? pendingRequests.filter(p => p.id === id) : [];
  if (confirming.length) {
    const retirement = lastEntry(record, 'CONFIRM_RETIREMENT');
    for (const r of confirming) out.push({fn: 'confirmRetirement', args: [r.request_no, hex32(retirement.entry_hash, 'retirement_entry')], from_role: 'REGISTRY_MIRROR_ROLE'});
  }
  // Units that would still be outstanding after a retirement or an invalidation are held, so that they cannot circulate.
  const remaining = onchain.supply - confirming.reduce((n, r) => n + r.amount, 0n);
  if (want.hold_outstanding_units && remaining > 0n && !onchain.locked) out.push({fn: 'lock', args: [id, reason], from_role: 'OPERATOR_ROLE'});
  return out;
}

/** Pending retirement requests on the contract, as [{request_no, id, holder, amount}]. */
export async function pendingRetirements(token) {
  const out = [], count = await token.call('retirementCount');
  for (let n = 1n; n <= count; n++) {
    const [id, holder, amount, , status] = await token.call('retirements', n);
    if (REQUEST_STATUS[Number(status)] === 'Pending') out.push({request_no: n, id, holder, amount});
  }
  return out;
}
const termsTuple = t => [t.creditReferenceId, t.evidenceRootHash, t.methodologyVersion, t.registryReference, t.issuanceReference, t.quantity];

/** Reads the contract state of `ids` and the balances of `addresses` (tenant -> address). */
export async function readTokenState(token, ids, addresses = {}) {
  const out = {};
  for (const id of ids) {
    const [terms, status, locked, minted, retired, pending] = await token.call('creditOf', id);
    const balances = {};
    for (const a of Object.values(addresses)) { const b = await token.call('balanceOf', a, id); if (b) balances[a] = {balance: b, pending: await token.call('pendingRetirementOf', a, id)}; }
    out[id] = {id, terms, status: VERIFICATION_STATUS[Number(status)], locked, minted, retired, pending, supply: await token.call('totalSupply', id),
      retirement_status: RETIREMENT_STATUS[Number(await token.call('retirementStatus', id))], balances};
  }
  return out;
}

/** Stable text of one decoded event, so that the log can be hashed and compared outside the chain. */
const canonical = v => typeof v === 'bigint' ? '"' + v.toString() + '"' : Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v);
/** SHA-256 hash chain over the decoded events in log order: h_i = SHA-256(h_{i-1} || canonical(event_i)). */
export function eventLogHash(events) {
  let h = '0'.repeat(64);
  for (const e of events) h = createHash('sha256').update(h + canonical({block: e.block, log_index: e.log_index, event: e.event, args: e.args})).digest('hex');
  return h;
}

/**
 * Rebuilds every credit id from the token's events alone and compares the result with the contract (`onchain`, from
 * readTokenState) and with the market records (`records`, by credit id, with their history). Findings:
 *   EVENT_ORDER_INVALID, EVENT_TRANSFER_WHILE_BLOCKED, EVENT_MINT_EXCEEDS_QUANTITY, BURN_WITHOUT_RETIREMENT_CONFIRMATION
 *       the log itself is inconsistent (a correct contract cannot produce it: the log was altered or is incomplete);
 *   EVENT_STATE_DIFFERS_FROM_CONTRACT:<field>   the log and the contract disagree;
 *   TOKEN_WITHOUT_MARKET_RECORD, TOKEN_FOR_CREDIT_NOT_ISSUED_BY_REGISTRY, TERMS_DIFFER:<field>,
 *   STATUS_DIFFERS_FROM_RECORD, TOKEN_RETIRED_WITHOUT_REGISTRY_RETIREMENT, RETIREMENT_REFERENCE_DIFFERS,
 *   TOKEN_UNITS_OUTSTANDING_AFTER_RETIREMENT    the token and the market record disagree;
 *   TOKEN_UNITS_OUTSIDE_REGISTRY_HOLDER (severity INFO)   units are held by an address other than the registry holder's.
 *       This is reported so that nobody reads a token balance as a right; it changes nothing in the market.
 */
export function verifyCreditToken({events, onchain = {}, records = {}, addresses = {}}) {
  const findings = [], add = (code, id, detail = {}, severity = 'HIGH') => findings.push({code, token_id: id == null ? null : id.toString(), severity, detail});
  const byAddress = Object.fromEntries(Object.entries(addresses).map(([t, a]) => [a.toLowerCase(), t]));
  const ids = new Map();
  const st = id => { if (!ids.has(id)) ids.set(id, {terms: null, status: 'None', locked: false, minted: 0n, retired: 0n, pending: 0n, balances: new Map(), pendingBy: new Map(), requests: new Map(), confirmations: []}); return ids.get(id); };
  const bal = (s, a) => s.balances.get(a) || 0n;
  let prev = null;
  for (const e of events) {
    if (prev && (e.block < prev.block || (e.block === prev.block && e.log_index <= prev.log_index))) add('EVENT_ORDER_INVALID', null, {block: e.block.toString(), log_index: e.log_index});
    prev = e;
    const a = e.args || {};
    if (e.event === 'CreditDefined') {
      const s = st(a.id);
      if (s.terms) add('EVENT_STATE_DIFFERS_FROM_CONTRACT:defined_twice', a.id);
      s.terms = {creditReferenceId: a.creditReferenceId, evidenceRootHash: a.evidenceRootHash, methodologyVersion: a.methodologyVersion, registryReference: a.registryReference,
        issuanceReference: a.issuanceReference, quantity: a.quantity};
      s.status = 'Verified';
    } else if (e.event === 'VerificationStatusChanged') st(a.id).status = VERIFICATION_STATUS[Number(a.to)];
    else if (e.event === 'CreditLocked') st(a.id).locked = true;
    else if (e.event === 'CreditUnlocked') st(a.id).locked = false;
    else if (e.event === 'RetirementRequested') {
      const s = st(a.id), h = a.holder.toLowerCase();
      s.requests.set(a.requestNo, {holder: h, amount: a.amount, status: 'Pending'});
      s.pending += a.amount; s.pendingBy.set(h, (s.pendingBy.get(h) || 0n) + a.amount);
    } else if (e.event === 'RetirementCancelled' || e.event === 'RetirementConfirmed') {
      const s = st(a.id), r = s.requests.get(a.requestNo), h = a.holder.toLowerCase();
      if (!r || r.status !== 'Pending') { add('EVENT_STATE_DIFFERS_FROM_CONTRACT:retirement_request', a.id, {request_no: a.requestNo.toString()}); continue; }
      r.status = e.event === 'RetirementConfirmed' ? 'Confirmed' : 'Cancelled';
      s.pending -= a.amount; s.pendingBy.set(h, (s.pendingBy.get(h) || 0n) - a.amount);
      if (r.status === 'Confirmed') { s.retired += a.amount; s.confirmations.push({request_no: a.requestNo, amount: a.amount, block: e.block, registryEventHash: a.registryEventHash}); }
    } else if (e.event === 'TransferSingle' || e.event === 'TransferBatch') {
      const pairs = e.event === 'TransferSingle' ? [[a.id, a.value]] : a.ids.map((id, i) => [id, a.values[i]]);
      const from = a.from.toLowerCase(), to = a.to.toLowerCase();
      for (const [id, value] of pairs) {
        const s = st(id);
        if (from === ZERO) {
          s.minted += value;
          if (!s.terms || s.minted > s.terms.quantity) add('EVENT_MINT_EXCEEDS_QUANTITY', id, {minted: s.minted.toString()});
        } else if (to === ZERO) {
          // A burn appears only next to the RetirementConfirmed of the same block (emitted right after it).
          const next = events.find(x => x.block === e.block && x.log_index > e.log_index && x.event === 'RetirementConfirmed' && x.args.id === id && x.args.amount === value);
          if (!next) add('BURN_WITHOUT_RETIREMENT_CONFIRMATION', id, {block: e.block.toString()});
        } else if (s.status !== 'Verified' || s.locked) add('EVENT_TRANSFER_WHILE_BLOCKED', id, {block: e.block.toString(), status: s.status, locked: s.locked});
        if (from !== ZERO) s.balances.set(from, bal(s, from) - value);
        if (to !== ZERO) s.balances.set(to, bal(s, to) + value);
      }
    }
  }
  const summary = [];
  for (const [id, s] of ids) {
    const c = onchain[id];
    // 1. The log against the contract.
    if (c) {
      const pairs = [['status', s.status, c.status], ['locked', s.locked, c.locked], ['minted', s.minted, c.minted], ['retired', s.retired, c.retired], ['pending', s.pending, c.pending],
        ['supply', s.minted - s.retired, c.supply]];
      for (const [field, fromLog, fromContract] of pairs) if (fromLog !== fromContract) add('EVENT_STATE_DIFFERS_FROM_CONTRACT:' + field, id, {log: String(fromLog), contract: String(fromContract)});
      for (const f of TERM_FIELDS) if (s.terms && s.terms[f] !== c.terms[f]) add('EVENT_STATE_DIFFERS_FROM_CONTRACT:' + f, id);
      for (const [addr, b] of s.balances) if (b !== 0n && (!c.balances[addr] || c.balances[addr].balance !== b)) add('EVENT_STATE_DIFFERS_FROM_CONTRACT:balance', id, {address: addr});
    }
    // 2. The token against the market record.
    const creditId = s.terms ? bytes32Label(s.terms.creditReferenceId) : null, record = creditId ? records[creditId] : null;
    if (!record) { add('TOKEN_WITHOUT_MARKET_RECORD', id, {credit_reference: creditId}); continue; }
    if (tokenIdOf(record.credit_id) !== id) add('TERMS_DIFFER:token_id', id, {credit_id: record.credit_id});
    if (!record.registry) { add('TOKEN_FOR_CREDIT_NOT_ISSUED_BY_REGISTRY', id, {credit_id: record.credit_id, state: record.state}); continue; }
    const want = creditTerms(record);
    for (const f of TERM_FIELDS) if (s.terms[f] !== want[f]) add('TERMS_DIFFER:' + f, id, {credit_id: record.credit_id, token: String(s.terms[f]), record: String(want[f])});
    const exp = expectedTokenState(record);
    if (s.status !== exp.status) add('STATUS_DIFFERS_FROM_RECORD', id, {credit_id: record.credit_id, record_state: record.state, token_status: s.status, expected: exp.status},
      exp.status !== 'Verified' && s.status === 'Verified' && !s.locked ? 'HIGH' : 'MEDIUM');
    const retirement = lastEntry(record, 'CONFIRM_RETIREMENT');
    if (record.state !== 'RETIRED' && s.retired > 0n) add('TOKEN_RETIRED_WITHOUT_REGISTRY_RETIREMENT', id, {credit_id: record.credit_id, record_state: record.state, retired: s.retired.toString()});
    for (const conf of s.confirmations) if (retirement && conf.registryEventHash !== '0x' + retirement.entry_hash) add('RETIREMENT_REFERENCE_DIFFERS', id, {request_no: conf.request_no.toString()});
    const outstanding = s.minted - s.retired;
    if (exp.hold_outstanding_units && outstanding > 0n && !s.locked) add('TOKEN_UNITS_OUTSTANDING_AFTER_RETIREMENT', id, {credit_id: record.credit_id, record_state: record.state, outstanding: outstanding.toString()});
    const holderAddress = (addresses[record.holder_tenant] || '').toLowerCase();
    const outside = [...s.balances].filter(([addr, b]) => b !== 0n && addr !== holderAddress).map(([addr, b]) => ({address: addr, tenant: byAddress[addr] || null, units: b.toString()}));
    if (outside.length) add('TOKEN_UNITS_OUTSIDE_REGISTRY_HOLDER', id, {credit_id: record.credit_id, registry_holder_tenant: record.holder_tenant, outside,
      note: 'Token units are not rights. The registry holder in the market record is unchanged.'}, 'INFO');
    summary.push({token_id: id.toString(), credit_id: record.credit_id, record_state: record.state, registry_holder_tenant: record.holder_tenant, token_status: s.status, locked: s.locked,
      minted: s.minted.toString(), retired: s.retired.toString(), pending: s.pending.toString(), outstanding: outstanding.toString()});
  }
  const blocking = findings.filter(f => f.severity !== 'INFO');
  return {ok: blocking.length === 0, findings, credits: summary, events: events.length, event_log_hash: eventLogHash(events), legal_rights_basis: 'NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS', boundary: BOUNDARY};
}
const bytes32Label = b => { try { return Buffer.from(b.replace(/^0x/, '').replace(/(00)+$/, ''), 'hex').toString('ascii'); } catch { return null; } };
