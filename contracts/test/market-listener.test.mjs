// Method D end to end: the market executes a DvP settlement, the research contracts settle it on the in-process chain,
// and the event listener feeds the market through the same notice command a provider uses. Covers finality by depth,
// a reorganisation before and after finality, a binding mismatch that must not settle, timeouts and reconciliation
// against the chain statement.
import test from 'node:test';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {SETTLEMENT_NOTICE_SOURCE} from '../../packages/market-core/settlement-service.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {TENANTS, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {A, T0, fixtures} from '../../tests/helpers.mjs';
import {createChainListener} from '../lib/listener.mjs';
import {system, ok, idOf} from './helpers.mjs';

const source = {user_id: SETTLEMENT_NOTICE_SOURCE, tenant_id: 'INTERNAL', roles: ['INTERNAL_EVENT_SOURCE']};

async function world() {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal: new MemoryJournal(), clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'evm-test-' + String(++n).padStart(6, '0')});
  const execute = () => {
    const p = ex(A.seller, 'PROPOSE_DVP_SETTLEMENT', {asset_id: 'AST-000001', quantity: '2', buyer_tenant: 'T-FOOD', currency: 'SIM-USDC', price: '14.2', method: 'ONCHAIN_LOCAL', deadline_ms: clock.now + 3600000}).settlement;
    const a = ex(A.buyer, 'ACCEPT_DVP_SETTLEMENT', {dvp_id: p.dvp_id}).settlement;
    return ex(A.admin, 'EXECUTE_DVP_SETTLEMENT', {dvp_id: a.dvp_id, expected_context_hash: a.context_hash});
  };
  const chain = await system();
  const settlementOf = id => { const st = market.s.dvpSettlements.get(id); return st && {instruction_id: st.instruction?.instruction_id, amount_minor: st.buyer_pays.toString(), quantity_atoms: st.quantity.toString(), context_hash: st.context_hash}; };
  const lastSequence = id => Math.max(0, ...[...market.s.dvpNotices.values()].filter(x => x.dvp_id === id).map(x => x.sequence));
  const listener = createChainListener({chain: chain.chain, dvp: chain.dvp, depth: 2, settlementOf, lastSequence});
  // Same command, same idempotency rule as the signed internal endpoint.
  const ingest = body => market.execute(source, {type: 'INGEST_SETTLEMENT_NOTICE', payload: {body}, idempotency_key: 'stn-' + hashObject(body).slice(0, 40)});
  const poll = () => { const r = listener.poll(); return {...r, effects: r.notices.map(b => [b.kind, ingest(b).effect])}; };
  const openOnChain = (exec, overrides = {}) => chain.open(exec.settlement.dvp_id, {amount: BigInt(exec.settlement.minor.buyer_pays), quantity: BigInt(exec.settlement.minor.quantity_atoms),
    context: '0x' + exec.settlement.context_hash, ...overrides});
  const status = id => market.s.dvpSettlements.get(id).status;
  const postings = id => market.s.ledger.entries.filter(e => e.kind === 'SETTLEMENT' && e.ref === id).length;
  return {market, clock, ex, execute, chain, listener, poll, openOnChain, status, postings};
}

test('settled on chain, final after two confirmations, posted once; the chain statement reconciles cleanly', async () => {
  const w = await world();
  const exec = w.execute(), id = exec.settlement.dvp_id;
  assert.equal(exec.settlement.status, 'EXECUTING');
  ok(await w.openOnChain(exec));
  assert.deepEqual(w.poll().effects, [['ACCEPTED', 'HOLD_IN_FLIGHT']]);
  await w.chain.fundBoth(id, BigInt(exec.settlement.minor.buyer_pays));
  ok(await w.chain.dvp.send(w.chain.operator, 'settle', idOf(id)));
  assert.deepEqual(w.poll().effects, [['INCLUDED', 'HOLD_IN_FLIGHT']]);
  assert.equal(w.status(id), 'CONFIRMING');
  assert.deepEqual(w.poll().effects, [], 'nothing new, nothing sent');
  await w.chain.chain.mine(1);
  assert.deepEqual(w.poll().effects, [['CONFIRMED', 'POST_FINAL_SETTLEMENT']]);
  assert.equal(w.status(id), 'SETTLED');
  assert.equal(w.postings(id), 2);
  await w.chain.chain.mine(3);
  assert.deepEqual(w.poll().effects, [], 'later confirmations change nothing');
  const run = w.ex(A.admin, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: w.listener.statement(w.clock.now), registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: w.clock.now, items: []}});
  assert.equal(run.run.human, 0, JSON.stringify(run.run.findings));
  assert.equal(run.run.settlements_checked, 1);
  assert.equal(w.market.invariants().ok, true);
});

test('a reorganisation before finality is waited out; the settlement is posted once after it is included again', async () => {
  const w = await world();
  const exec = w.execute(), id = exec.settlement.dvp_id;
  ok(await w.openOnChain(exec));
  await w.chain.fundBoth(id, BigInt(exec.settlement.minor.buyer_pays));
  w.poll();
  ok(await w.chain.dvp.send(w.chain.operator, 'settle', idOf(id)));
  assert.deepEqual(w.poll().effects, [['INCLUDED', 'HOLD_IN_FLIGHT']]);
  await w.chain.chain.reorg(1);                                  // the settling block is dropped; the legs are back in escrow
  assert.equal((await w.chain.dvp.call('settlementOf', idOf(id))).status, 1n);
  assert.deepEqual(w.poll().effects, [['REORGED_OUT', 'REORG_WAIT']]);
  assert.equal(w.status(id), 'CONFIRMING');
  assert.equal(w.postings(id), 0);
  ok(await w.chain.dvp.send(w.chain.operator, 'settle', idOf(id)));
  await w.chain.chain.mine(1);
  assert.deepEqual(w.poll().effects, [['INCLUDED', 'HOLD_IN_FLIGHT'], ['CONFIRMED', 'POST_FINAL_SETTLEMENT']]);
  assert.equal(w.postings(id), 2);
  assert.equal(w.market.invariants().ok, true);
});

test('a reorganisation deeper than the finality depth is not rolled back internally; it goes to human review', async () => {
  const w = await world();
  const exec = w.execute(), id = exec.settlement.dvp_id;
  ok(await w.openOnChain(exec));
  await w.chain.fundBoth(id, BigInt(exec.settlement.minor.buyer_pays));
  ok(await w.chain.dvp.send(w.chain.operator, 'settle', idOf(id)));
  await w.chain.chain.mine(1);
  w.poll();
  assert.equal(w.status(id), 'SETTLED');
  const balances = JSON.stringify([...w.market.s.ledger.balances], (k, v) => typeof v === 'bigint' ? v.toString() : v);
  await w.chain.chain.reorg(2);                                  // deeper than the assumed depth: the model's finality was wrong
  const r = w.poll();
  assert.deepEqual(r.effects, [['REORGED_OUT', 'CONTRADICTION_REVIEW']]);
  assert.equal(w.status(id), 'SETTLED', 'the internal record is not silently reversed');
  assert.equal(JSON.stringify([...w.market.s.ledger.balances], (k, v) => typeof v === 'bigint' ? v.toString() : v), balances);
  const run = w.ex(A.admin, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: w.listener.statement(w.clock.now), registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: w.clock.now, items: []}});
  // The contradicting notice opened its exception when it arrived; the run adds what the statement shows (no Settled event any more).
  const exceptions = [...w.market.s.dvpExceptions.values()].filter(x => x.dvp_id === id).map(x => x.kind).sort();
  assert.deepEqual(exceptions, ['CHAIN_REORG', 'UNCONFIRMED_SETTLEMENT'], JSON.stringify(exceptions));
  assert.deepEqual(run.run.findings.filter(f => f.dvp_id === id).map(f => [f.kind, f.resolution]), [['UNCONFIRMED_SETTLEMENT', 'HUMAN_APPROVAL']]);
  assert.equal(w.market.invariants().ok, true);
});

test('terms that differ from the market record get no notices; the timeout requires reconciliation instead of settling', async () => {
  const w = await world();
  const exec = w.execute(), id = exec.settlement.dvp_id;
  ok(await w.openOnChain(exec, {amount: BigInt(exec.settlement.minor.buyer_pays) - 1n}));
  await w.chain.fundBoth(id, BigInt(exec.settlement.minor.buyer_pays) - 1n);
  ok(await w.chain.dvp.send(w.chain.operator, 'settle', idOf(id)));
  await w.chain.chain.mine(2);
  const r = w.poll();
  assert.deepEqual(r.notices, []);
  assert.deepEqual(r.binding_mismatches, [{dvp_id: id, problems: ['AMOUNT']}]);
  assert.equal(w.status(id), 'EXECUTING');
  w.clock.now = w.market.s.dvpSettlements.get(id).confirm_by_ms;      // the later of the deadline and the confirmation limit
  w.market.runMaintenance();
  assert.equal(w.status(id), 'RECONCILIATION_REQUIRED');
  assert.equal(w.postings(id), 0, 'never settled on wrong terms');
  const run = w.ex(A.admin, 'RUN_SETTLEMENT_RECONCILIATION', {payment_statement: w.listener.statement(w.clock.now), registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: w.clock.now, items: []}});
  assert.ok(run.run.findings.some(f => f.dvp_id === id && f.kind === 'AMOUNT_MISMATCH' && f.resolution === 'HUMAN_APPROVAL'));
  // A different context hash is caught the same way.
  const other = w.execute();
  ok(await w.openOnChain(other, {context: '0x' + 'f'.repeat(64)}));
  assert.deepEqual(w.poll().binding_mismatches.find(m => m.dvp_id === other.settlement.dvp_id).problems, ['CONTEXT_HASH']);
  assert.equal(w.market.invariants().ok, true);
});
