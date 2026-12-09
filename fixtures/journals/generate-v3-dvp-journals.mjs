#!/usr/bin/env node
/**
 * Writes the four version-3 DvP journals in this folder. They must come from the code that wrote execution version 3,
 * so run this script against a checkout of commit 8613c77, not against the current tree. (Commit 8b6adbb changed one
 * version-3 reconciliation rule in place; that rule now belongs to execution version 4.)
 *
 *   git worktree add --detach /tmp/nftm-v3 8613c77
 *   node fixtures/journals/generate-v3-dvp-journals.mjs --root /tmp/nftm-v3 --out fixtures/journals
 *
 * The scenarios are synthetic (sandbox personas, synthetic asset, SIM-USDC) and use a fixed clock. Two runs differ only in
 * the idempotency keys of the sandbox seed commands, which carry a time stamp, and so in the line hashes.
 *
 *   v3-resolved-finding     a finding is acknowledged by two people while the settlement is PREPARED; the settlement is
 *                           executed and the same statement is reconciled again.
 *   v3-second-transfer      an executing escrow settlement whose payment statement shows its final transfer and a second,
 *                           pending transfer.
 *   v3-ack-without-recheck  a settlement under review has two exceptions; each gets an ACKNOWLEDGE proposal, and both are
 *                           approved, the second after the first was resolved.
 *   v3-corrected-second-transfer
 *                           a settled escrow trade is reversed by two people after its transfer was reverted; a later
 *                           payment statement shows a second, final transfer for it.
 */
import {mkdirSync, mkdtempSync, rmSync, copyFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); if (i < 0 || !args[i + 1]) throw new Error('missing ' + name); return resolve(args[i + 1]); };
const root = opt('--root'), out = opt('--out');
const load = p => import(pathToFileURL(join(root, p)).href);

const {MarketService} = await load('packages/market-core/market-service.mjs');
const {FileJournal} = await load('packages/market-core/journal.mjs');
const {TENANTS, actorOf, seedInstitutionalSandbox, seedSandbox} = await load('apps/market-api/sandbox-config.mjs');
const {SETTLEMENT_NOTICE_SOURCE} = await load('packages/market-core/settlement-service.mjs');
const {A, T0, fixtures} = await load('tests/helpers.mjs');

const evidence = 'b'.repeat(64), peer = actorOf('u-risk-appeal');
const source = {user_id: SETTLEMENT_NOTICE_SOURCE, tenant_id: 'INTERNAL', roles: ['INTERNAL_EVENT_SOURCE']};

async function scenario(name, run) {
  const dir = mkdtempSync(join(tmpdir(), 'nftm-v3-'));
  const journal = new FileJournal(dir);
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal, clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'v3-fixture-' + String(++n).padStart(6, '0')});
  run(ex, market);
  const versions = [...new Set(journal.read().map(r => r.execution_version ?? 1))], lines = journal.count;
  journal.close();
  mkdirSync(out, {recursive: true});
  copyFileSync(join(dir, 'journal.jsonl'), join(out, name + '.jsonl'));
  rmSync(dir, {recursive: true, force: true});
  console.log(name + ': ' + lines + ' lines, execution versions ' + versions.join(','));
}

const propose = (ex, method) => ex(A.seller, 'PROPOSE_DVP_SETTLEMENT', {asset_id: 'AST-000001', quantity: '2', buyer_tenant: 'T-FOOD', currency: 'SIM-USDC', price: '14.2',
  method, deadline_ms: T0 + 3600000}).settlement;

await scenario('v3-resolved-finding', ex => {
  const prepared = ex(A.buyer, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: propose(ex, 'ESCROW').dvp_id}).settlement;
  const statements = {payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: []},
    registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: [{external_ref: 'synthetic-reg-x', dvp_id: prepared.dvp_id, quantity_atoms: prepared.minor.quantity_atoms, status: 'PENDING'}]}};
  const xid = ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', statements).run.exceptions[0];
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: xid, outcome: 'ACKNOWLEDGE', evidence_reference: evidence, reason: 'DIFFERENCE_EXPLAINED'});
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: xid, decision: 'APPROVE'});
  ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: prepared.dvp_id, expected_context_hash: prepared.context_hash});
  ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', statements);
});

await scenario('v3-second-transfer', ex => {
  const prepared = ex(A.buyer, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: propose(ex, 'ESCROW').dvp_id}).settlement;
  ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: prepared.dvp_id, expected_context_hash: prepared.context_hash});
  ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []},
    payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: [
      {external_ref: 'synthetic-first-transfer', dvp_id: prepared.dvp_id, amount_minor: prepared.minor.buyer_pays, status: 'FINAL'},
      {external_ref: 'synthetic-second-transfer', dvp_id: prepared.dvp_id, amount_minor: prepared.minor.buyer_pays, status: 'PENDING'}]}});
});

const executeEscrow = ex => {
  const prepared = ex(A.buyer, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: propose(ex, 'ESCROW').dvp_id}).settlement;
  return ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: prepared.dvp_id, expected_context_hash: prepared.context_hash});
};
const notice = (ex, exec, sequence, kind, fields = {}) => ex(source, 'INGEST_SETTLEMENT_NOTICE', {body: {notice_id: 'SYN-STN-' + String(sequence).padStart(6, '0'),
  provider_id: exec.settlement.provider_id, dvp_id: exec.settlement.dvp_id, instruction_id: exec.instruction.instruction_id, sequence, kind, ...fields}});

await scenario('v3-ack-without-recheck', (ex, market) => {
  const exec = executeEscrow(ex), id = exec.settlement.dvp_id;
  notice(ex, exec, 1, 'TIMEOUT');
  ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []},
    payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: [{external_ref: 'synthetic-first-transfer', dvp_id: id, amount_minor: exec.settlement.minor.buyer_pays, status: 'PENDING'}]}});
  const [first, second] = [...market.s.dvpExceptions.values()].filter(x => x.dvp_id === id).map(x => x.exception_id);
  for (const xid of [first, second]) ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: xid, outcome: 'ACKNOWLEDGE', evidence_reference: evidence, reason: 'DIFFERENCE_EXPLAINED'});
  for (const xid of [second, first]) ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: xid, decision: 'APPROVE'});
});

await scenario('v3-corrected-second-transfer', ex => {
  const exec = executeEscrow(ex), id = exec.settlement.dvp_id, amount = exec.settlement.minor.buyer_pays;
  notice(ex, exec, 1, 'FINALIZED', {external_ref: 'synthetic-first-transfer', amount_minor: amount, quantity_atoms: exec.settlement.minor.quantity_atoms});
  const xid = notice(ex, exec, 2, 'REVERTED_FINAL').exception_id;
  ex(A.risk, 'PROPOSE_SETTLEMENT_RESOLUTION', {exception_id: xid, outcome: 'REVERSE_SETTLEMENT', evidence_reference: evidence, reason: 'EXTERNAL_LEG_RETURNED'});
  ex(peer, 'APPROVE_SETTLEMENT_RESOLUTION', {exception_id: xid, decision: 'APPROVE'});
  ex(A.risk, 'RUN_SETTLEMENT_RECONCILIATION', {registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: T0, items: []},
    payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: T0, items: [
      {external_ref: 'synthetic-first-transfer', dvp_id: id, amount_minor: amount, status: 'REVERTED'},
      {external_ref: 'synthetic-second-transfer', dvp_id: id, amount_minor: amount, status: 'FINAL'}]}});
});
