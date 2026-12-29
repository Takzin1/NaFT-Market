// PROJECT VERITAS Gate B inside MarketService.execute: ten assurance layers of a credit, three claim checks, and
// registry reconciliation v2 (statement quality and finding fingerprints). Synthetic registry only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {stateHash, encodeState, decodeState} from '../../packages/market-core/snapshot.mjs';
import {TENANTS} from '../../apps/market-api/sandbox-config.mjs';
import {A} from '../helpers.mjs';
import {rightsEnvironment, MOCK, MIN} from '../veritas-helpers.mjs';

const ASSET = 'AST-000004';
const codeOf = fn => { try { fn(); } catch (e) { return e.code; } return null; };
const ok = m => { const inv = m.invariants(); assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true); };

test('ten layers stay separate along the lifecycle; units with a buyer do not move the registry holder', async () => {
  const env = await rightsEnvironment();
  const {market, ex, submit, party, toIssued, reconcile2, tick} = env;
  const cid = submit('ACT-RICE-A1');
  const layers = () => Object.fromEntries(market.creditAssurance(cid, A.seller).layers.map(l => [l.layer, l.status]));
  assert.deepEqual(layers(), {RESEARCH_CLAIM: 'DECLARED', EVIDENCE_PACKAGE: 'HASHES_MATCH', QUANTIFICATION_RESULT: 'NOT_QUANTIFIED', VERIFICATION_ATTESTATION: 'NONE', REGISTRY_RECORD: 'NONE',
    LEGAL_RIGHTS_BASIS: 'NOT_ESTABLISHED', MARKET_ASSET: 'NOT_LINKED', TOKEN_REPRESENTATION: 'NONE', RETIREMENT_RECORD: 'NOT_RETIRED', DISPUTE_RECORD: 'NONE'});
  assert.deepEqual(market.creditAssurance(cid, A.seller).claim_checks.map(c => c.status), ['NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_APPLICABLE']);
  toIssued(cid);
  assert.equal(layers().REGISTRY_RECORD, 'CONFIRMED_NOT_RECONCILED');
  tick();
  assert.equal(reconcile2().effect, 'FULL');
  const issued = market.creditAssurance(cid, A.seller);
  assert.equal(issued.layers.find(l => l.layer === 'REGISTRY_RECORD').status, 'CONFIRMED_RECONCILED');
  assert.equal(issued.layers.find(l => l.layer === 'VERIFICATION_ATTESTATION').status, 'ATTESTED_CURRENT');
  assert.equal(issued.layers.find(l => l.layer === 'VERIFICATION_ATTESTATION').certification, 'NOT_CERTIFIED');
  assert.equal(issued.layers.find(l => l.layer === 'LEGAL_RIGHTS_BASIS').status, 'NOT_ESTABLISHED');
  assert.deepEqual(issued.claim_checks.map(c => [c.check, c.status]), [['DOUBLE_ISSUANCE', 'PASS'], ['DOUBLE_COUNTING', 'PASS'], ['DOUBLE_TRANSFER', 'PASS']]);
  assert.match(issued.purchase_decision, /^NOT_MADE/);
  party(cid, 'LIST', {asset_id: ASSET});
  assert.equal(layers().MARKET_ASSET, 'LISTABLE');
  // A buyer takes sandbox units of the linked asset: the token layer changes, the registry holder does not.
  const sell = [...market.s.orders.values()].find(o => o.asset_id === ASSET && o.side === 'SELL' && o.status === 'OPEN');
  const fill = ex(A.buyer, 'PLACE_ORDER', {asset_id: ASSET, side: 'BUY', currency: sell.currency, price: market.orderView(sell, sell.tenant).price, quantity: '1'});
  assert.equal(fill.trades.length, 1);
  const after = market.creditAssurance(cid, A.seller);
  assert.equal(after.layers.find(l => l.layer === 'TOKEN_REPRESENTATION').status, 'UNITS_OUTSIDE_REGISTRY_HOLDER');
  assert.ok(after.layers.find(l => l.layer === 'TOKEN_REPRESENTATION').accounts_outside_registry_holder >= 1);
  assert.equal(after.layers.find(l => l.layer === 'REGISTRY_RECORD').registry_holder, 'T-FARM');
  assert.equal(after.layers.find(l => l.layer === 'REGISTRY_RECORD').status, 'CONFIRMED_RECONCILED');
  assert.equal(JSON.stringify(after).includes('TENANT:T-FOOD'), false, 'other tenants\' account names are not shown');
  // Who may read: the registrant and staff; another tenant gets 404.
  assert.equal(codeOf(() => market.creditAssurance(cid, A.buyer2)), 'CREDIT_NOT_FOUND');
  assert.equal(market.creditAssurance(cid, A.risk).credit_id, cid);
  ok(market);
});

test('reconciliation v2: first detected, continuing, stale and partial statements clear nothing, resolved, recurred', async () => {
  const env = await rightsEnvironment();
  const {market, mock, submit, staff, toIssued, reconcile2, statement, ex, tick, state} = env;
  const cid = submit('ACT-RICE-A1');
  toIssued(cid);
  tick();
  const first = reconcile2();
  assert.deepEqual([first.schema, first.effect, first.matched, first.transitions], ['nftm-reconciliation/2', 'FULL', 1, []]);
  assert.equal(env.journal.read().at(-1).execution_version, 5);
  const ref = market.s.credits.get(cid).registry.registry_reference;
  // 1. The registry shows another holder: first detected, the credit is disputed.
  mock.alterEntry(ref, {holder_tenant: 'T-TRADE'});
  tick();
  const r2 = reconcile2();
  assert.deepEqual(r2.transitions.map(t => [t.transition, t.code]), [['FIRST_DETECTED', 'HOLDER_MISMATCH']]);
  assert.equal(state(cid), 'DISPUTED');
  const findingsAfter = () => [...market.s.creditFindings.values()].filter(f => f.credit_id === cid);
  assert.equal(findingsAfter().length, 1);
  assert.equal(findingsAfter()[0].episode, 1);
  // 2. The same difference again: continuing, no second finding, no second alert.
  const alerts = market.s.alerts.size;
  tick();
  assert.deepEqual(reconcile2().transitions.map(t => t.transition), ['CONTINUING']);
  assert.equal(findingsAfter().length, 1);
  assert.equal(market.s.alerts.size, alerts);
  // The registry is corrected. 3. A stale statement (older than the last one) changes nothing.
  mock.alterEntry(ref, {holder_tenant: 'T-FARM'});
  tick();
  const stale = reconcile2({asOf: env.clock.now - 10 * MIN});
  assert.equal(stale.effect, 'RECORDED_ONLY');
  assert.ok(stale.quality.reasons.includes('AS_OF_BEFORE_LAST_STATEMENT'));
  assert.equal(findingsAfter()[0].status, 'OPEN');
  assert.ok([...market.s.alerts.values()].some(a => a.kind === 'CREDIT_REGISTRY_STATEMENT_NOT_APPLIED'));
  // Older than the maximum age (24 h by default): recorded only.
  tick();
  assert.equal(reconcile2({asOf: env.clock.now - 25 * 3600 * 1000}).quality.reasons.includes('OLDER_THAN_MAX_AGE'), true);
  // 4. A partial statement without the entry: no MISSING_IN_REGISTRY, nothing cleared.
  tick();
  const partialEmpty = reconcile2({complete: false, entries: [], total: 1});
  assert.deepEqual([partialEmpty.effect, partialEmpty.covered, partialEmpty.transitions], ['NO_CLEARING', 0, []]);
  // 5. A partial statement with the matching entry: still nothing cleared, the credit is not marked reconciled.
  tick();
  const partialMatch = reconcile2({complete: false, total: 2});
  assert.equal(partialMatch.effect, 'NO_CLEARING');
  assert.equal(findingsAfter()[0].status, 'OPEN');
  assert.equal(market.s.credits.get(cid).registry.reconciled, false);
  // A statement claiming to be complete with fewer entries than its total is partial.
  tick();
  assert.deepEqual(reconcile2({complete: true, total: 3}).quality.reasons, ['ENTRY_COUNT_DIFFERS_FROM_TOTAL']);
  // 6. Out of sequence, the same statement again, the same number with other content.
  tick();
  const lastSeq = market.s.creditStatementCursors.get(MOCK).statement_seq;
  assert.equal(reconcile2({statement_seq: lastSeq - 1}).quality.reasons.includes('OLDER_THAN_LAST_STATEMENT'), true);
  const cursor = market.s.creditStatementCursors.get(MOCK);
  tick();
  const again = statement({statement_seq: 99, complete: false, total: 2});
  ex(A.risk, 'RECONCILE_CREDIT_REGISTRY_V2', {registry_id: MOCK, statement: again});
  assert.notEqual(market.s.creditStatementCursors.get(MOCK).statement_hash, cursor.statement_hash);
  assert.equal(codeOf(() => ex(A.risk, 'RECONCILE_CREDIT_REGISTRY_V2', {registry_id: MOCK, statement: again})), 'CREDIT_STATEMENT_ALREADY_RECONCILED');
  const conflict = ex(A.risk, 'RECONCILE_CREDIT_REGISTRY_V2', {registry_id: MOCK, statement: {...again, entries: [], total_entries: 0}}).reconciliation;
  assert.deepEqual([conflict.effect, conflict.quality.conflict], ['RECORDED_ONLY', true]);
  assert.ok([...market.s.alerts.values()].some(a => a.kind === 'CREDIT_REGISTRY_STATEMENT_NOT_APPLIED' && a.severity === 'HIGH'));
  // 7. A complete, fresh, in-sequence statement resolves the fingerprint; the credit stays disputed until two people restore it.
  tick();
  const resolved = reconcile2({statement_seq: 100});
  assert.deepEqual(resolved.transitions.map(t => t.transition), ['RESOLVED']);
  assert.equal(findingsAfter()[0].status, 'RESOLVED_BY_RECONCILIATION');
  assert.equal(state(cid), 'DISPUTED');
  assert.equal(staff(cid, 'RESTORE').status, 'PROPOSED');
  assert.equal(staff(cid, 'RESTORE', undefined, A.admin).state, 'ISSUED');
  // 8. The difference comes back: recurred, a second episode and a second finding; the credit is disputed again.
  mock.alterEntry(ref, {holder_tenant: 'T-TRADE'});
  tick();
  assert.deepEqual(reconcile2({statement_seq: 101}).transitions.map(t => t.transition), ['RECURRED']);
  assert.equal(state(cid), 'DISPUTED');
  assert.deepEqual(findingsAfter().map(f => [f.status, f.episode]), [['RESOLVED_BY_RECONCILIATION', 1], ['OPEN', 2]]);
  const [fp] = market.findingFingerprints({registry_id: MOCK});
  assert.deepEqual([fp.code, fp.status, fp.episodes.length, fp.finding_ids.length, fp.occurrences], ['HOLDER_MISMATCH', 'OPEN', 2, 2, 3]);
  assert.equal(fp.episodes[0].resolved_run, resolved.reconciliation_id);
  // Every run is kept, including the ones recorded only.
  const runs = [...market.s.creditReconciliations.values()].filter(r => r.schema === 'nftm-reconciliation/2');
  assert.equal(runs.length, 13);
  assert.equal(runs.filter(r => r.effect === 'RECORDED_ONLY').length, 4);
  ok(market);
});

test('reconciliation v2: a complete statement without the entry is MISSING_IN_REGISTRY; an extra entry is a suspected double issuance', async () => {
  const env = await rightsEnvironment();
  const {market, mock, submit, toIssued, reconcile2, tick, state} = env;
  const cid = submit('ACT-RICE-A1');
  toIssued(cid);
  tick();
  reconcile2();
  tick();
  const missing = reconcile2({entries: []});
  assert.deepEqual(missing.transitions.map(t => [t.transition, t.code]), [['FIRST_DETECTED', 'MISSING_IN_REGISTRY']]);
  assert.equal(state(cid), 'DISPUTED');
  tick();
  mock.addForeignEntry({registry_reference: 'MCR-REF-EXTRA-1', credit_id: cid, status: 'ISSUED', holder_tenant: 'T-FARM', quantity: '60'});
  const extra = reconcile2();
  assert.deepEqual(extra.transitions.map(t => [t.transition, t.code]).sort(), [['FIRST_DETECTED', 'DOUBLE_ISSUANCE_SUSPECTED'], ['RESOLVED', 'MISSING_IN_REGISTRY']]);
  ok(market);
});

test('reconciliation v2 replays to the same state; v1 reconciliation and its journal lines are unchanged', async () => {
  const journal = new MemoryJournal();
  const env = await rightsEnvironment({journal});
  const {market, mock, submit, toIssued, reconcile2, ex, tick} = env;
  const cid = submit('ACT-RICE-A1');
  toIssued(cid);
  tick();
  // Version 1 still runs as execution version 4 and returns its old shape.
  const v1 = ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(env.clock.now)}).reconciliation;
  assert.equal(journal.read().at(-1).execution_version, 4);
  assert.equal(v1.schema, undefined);
  assert.equal(v1.matched, 1);
  mock.alterEntry(market.s.credits.get(cid).registry.registry_reference, {holder_tenant: 'T-TRADE'});
  tick();
  reconcile2();
  // Right after a first detection the finding and its fingerprint both hold the detail: the snapshot must still encode.
  assert.equal(stateHash(decodeState(encodeState(market.s))), stateHash(market.s));
  tick();
  reconcile2({complete: false});
  // Only version 2 lines are version 5; they do not turn on fencing for other commands.
  assert.deepEqual(market.fencingStatus(), {required: false, version: 4, source: 'NOT_REQUIRED'});
  const replayed = new MarketService({tenants: TENANTS, config: {institutional: true}, journal, clock: () => env.clock.now});
  assert.equal(replayed.recovery.mode === 'REPLAY' || replayed.recovery.replayed > 0, true);
  assert.equal(stateHash(replayed.s), stateHash(market.s));
  assert.deepEqual(replayed.findingFingerprints(), market.findingFingerprints());
  assert.deepEqual(replayed.fencingStatus(), market.fencingStatus());
  // A snapshot holds the fingerprints and statement cursors (no shared references between findings and fingerprints).
  assert.ok(market.s.creditFindingFingerprints.size > 0 && market.s.creditStatementCursors.size > 0);
  assert.equal(stateHash(decodeState(encodeState(market.s))), stateHash(market.s));
});

test('the gap v2 closes: version 1 accepts a two-day-old statement and clears the finding; version 2 records it only', async () => {
  const env = await rightsEnvironment();
  const {market, mock, submit, toIssued, ex, tick, clock} = env;
  const cid = submit('ACT-RICE-A1');
  toIssued(cid);
  tick();
  const ref = market.s.credits.get(cid).registry.registry_reference;
  mock.alterEntry(ref, {holder_tenant: 'T-TRADE'});
  const v1 = asOf => ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(asOf)}).reconciliation;
  assert.deepEqual(v1(clock.now).findings.map(f => f.code), ['HOLDER_MISMATCH']);
  mock.alterEntry(ref, {holder_tenant: 'T-FARM'});
  tick();
  const twoDaysOld = clock.now - 48 * 3600 * 1000;
  // Version 1 has no freshness or sequence check: the old statement resolves the open finding.
  assert.equal(v1(twoDaysOld).matched, 1);
  assert.equal([...market.s.creditFindings.values()].filter(f => f.credit_id === cid && f.status === 'OPEN').length, 0);
  // Version 2 with the same as-of time: recorded only, nothing resolved or marked reconciled.
  mock.alterEntry(ref, {holder_tenant: 'T-TRADE'});
  tick();
  env.reconcile2();
  mock.alterEntry(ref, {holder_tenant: 'T-FARM'});
  tick();
  const old = env.reconcile2({asOf: twoDaysOld});
  assert.deepEqual([old.effect, old.quality.reasons], ['RECORDED_ONLY', ['OLDER_THAN_MAX_AGE', 'AS_OF_BEFORE_LAST_STATEMENT']]);
  assert.equal([...market.s.creditFindings.values()].filter(f => f.credit_id === cid && f.status === 'OPEN').length, 1);
});
