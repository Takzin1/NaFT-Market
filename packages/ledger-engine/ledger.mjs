/**
 * Double-entry internal ledger for simulated settlement units and synthetic asset units.
 *
 * Every journal entry balances to zero per instrument. Only declared issuer accounts may
 * hold a negative balance (they are the sources of simulated funds and synthetic units),
 * so the sum over all accounts of every instrument is always zero and no participant
 * balance can go negative. Instruments: settlement currency codes and `ASSET:<asset_id>`.
 */
import {fail} from '../shared/errors.mjs';

export const ACCOUNTS = Object.freeze({
  available: tenant => 'TENANT:' + tenant + ':AVAILABLE',
  reserved: tenant => 'TENANT:' + tenant + ':RESERVED',
  clearing: settlementId => 'CLEARING:' + settlementId,
  fees: 'MARKET:FEES',
  retired: 'RETIRED:SIMULATED',
  simIssuer: currencyCode => 'SIM-ISSUER:' + currencyCode,
  registryIssuer: 'REGISTRY-ISSUER:NFTM-SYNTHETIC-REGISTRY',
  // P82 producer distribution (all simulated; amounts move only inside this ledger).
  dist: (coopTenant, bucket) => 'DIST:' + coopTenant + ':' + bucket,          // MRV_COST | COOP_FEE | HOLDBACK | ROUNDING | ADJUSTMENT_RESERVE
  producer: (producerRef, bucket) => 'PRODUCER:' + producerRef + ':' + bucket, // ACCRUED | RELEASABLE | FROZEN | PAID
  payout: payoutId => 'PAYOUT:' + payoutId,                                     // funds of an open payout instruction
  // Carbon Exchange: units of one retirement request, held until the (mock) registry confirms or rejects it.
  retirementPending: requestId => 'RETIREMENT-PENDING:' + requestId,
  // Phase IV DvP layers, one set per settlement (so a reservation is never shared or netted with another one):
  dvpReserved: dvpId => 'DVP-RESERVED:' + dvpId,   // reserved for this settlement, not yet executing
  dvpPending: dvpId => 'DVP-PENDING:' + dvpId,     // pending settlement: in flight (methods A, C, D)
  dvpEscrow: dvpId => 'DVP-ESCROW:' + dvpId        // held by the mock escrow agent (method B)
});
/** Kinds of the Phase IV entries. Entries written before Phase IV carry no kind (their shape is unchanged). */
export const ENTRY_KINDS = Object.freeze(['RESERVATION', 'PENDING_SETTLEMENT', 'SETTLEMENT', 'RELEASE', 'REVERSAL']);
/** Statement printed with every ledger view: the internal ledger is not anyone's official books. */
export const LEDGER_BOUNDARY = 'Internal research ledger of the sandbox. It is not the operator\'s official accounting books, not a registry and not a bank or custody record.';
const ISSUER = /^(SIM-ISSUER:|REGISTRY-ISSUER:)/;

export class Ledger {
  constructor() { this.balances = new Map(); this.entries = []; }
  key(account, instrument) { return account + '|' + instrument; }
  balance(account, instrument) { return this.balances.get(this.key(account, instrument)) || 0n; }
  /**
   * postings: [{account, instrument, amount: BigInt}] — must sum to zero per instrument.
   * kind, external_ref and reverses are optional and only stored when given (Phase IV entries).
   */
  post(tx, {at, ref, memo, postings, kind, external_ref: externalRef, reverses}) {
    if (kind !== undefined && !ENTRY_KINDS.includes(kind)) fail('INTERNAL_LEDGER_KIND', 500);
    if (!Array.isArray(postings)) fail('INTERNAL_LEDGER_POSTINGS', 500);
    postings = postings.filter(p => p.amount !== 0n);           // a zero leg (e.g. a fee that rounds to nothing) is not posted
    if (!postings.length) return null;
    if (postings.length < 2) fail('INTERNAL_LEDGER_POSTINGS', 500);
    const sums = new Map();
    for (const p of postings) {
      if (typeof p.amount !== 'bigint' || p.amount === 0n || typeof p.account !== 'string' || typeof p.instrument !== 'string') fail('INTERNAL_LEDGER_POSTING', 500);
      sums.set(p.instrument, (sums.get(p.instrument) || 0n) + p.amount);
    }
    for (const [instrument, sum] of sums) if (sum !== 0n) fail('LEDGER_UNBALANCED:' + instrument, 500);
    const next = new Map();
    for (const p of postings) {
      const k = this.key(p.account, p.instrument), value = (next.has(k) ? next.get(k) : this.balance(p.account, p.instrument)) + p.amount;
      next.set(k, value);
    }
    for (const [k, value] of next) {
      if (value < 0n && !ISSUER.test(k)) fail('INSUFFICIENT_BALANCE', 409);
    }
    for (const [k, value] of next) tx.put(this.balances, k, value);
    const entry = {id: this.entries.length + 1, at, ref, memo, postings: postings.map(p => ({account: p.account, instrument: p.instrument, amount: p.amount.toString()}))};
    if (kind !== undefined) entry.kind = kind;
    if (externalRef !== undefined) entry.external_ref = externalRef;
    if (reverses !== undefined) entry.reverses = reverses;
    tx.push(this.entries, entry);
    return entry;
  }
  /** Move `amount` of `instrument` from one account to another. */
  transfer(tx, {at, ref, memo, from, to, instrument, amount, kind, external_ref: externalRef}) {
    if (amount === 0n) return null;
    return this.post(tx, {at, ref, memo, kind, external_ref: externalRef, postings: [{account: from, instrument, amount: -amount}, {account: to, instrument, amount}]});
  }
  /**
   * Correct a posted entry with a new entry that negates it. The original is never changed or removed;
   * an entry can be reversed once, and a reversal is refused when the money or units have moved on
   * (it would make a non-issuer balance negative).
   */
  reverse(tx, entryId, {at, ref, memo}) {
    const original = this.entries[entryId - 1];
    if (!original || original.id !== entryId) fail('LEDGER_ENTRY_NOT_FOUND', 404);
    if (original.kind === 'REVERSAL') fail('LEDGER_REVERSAL_OF_REVERSAL', 409);
    if (this.entries.some(e => e.reverses === entryId)) fail('LEDGER_ENTRY_ALREADY_REVERSED', 409);
    return this.post(tx, {at, ref, memo, kind: 'REVERSAL', reverses: entryId,
      postings: original.postings.map(p => ({account: p.account, instrument: p.instrument, amount: -BigInt(p.amount)}))});
  }
  /** Invariant check: every instrument sums to zero and no non-issuer account is negative. */
  trialBalance() {
    const sums = new Map(), negatives = [];
    for (const [k, v] of this.balances) {
      const [account, instrument] = k.split('|');
      sums.set(instrument, (sums.get(instrument) || 0n) + v);
      if (v < 0n && !ISSUER.test(account)) negatives.push(k);
    }
    const unbalanced = [...sums].filter(([, v]) => v !== 0n).map(([i]) => i);
    return {balanced: unbalanced.length === 0 && negatives.length === 0, unbalanced, negatives, instruments: sums.size, entries: this.entries.length};
  }
  accountsOf(prefix) {
    const out = [];
    for (const [k, v] of this.balances) { const [account, instrument] = k.split('|'); if (account.startsWith(prefix) && v !== 0n) out.push({account, instrument, amount: v}); }
    return out;
  }
}
