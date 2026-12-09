// Phase IV: settlement provider adapters (mock and local research only). Interface conformance, idempotent delivery,
// notices that the market's own schema accepts, statements, and the fail-closed wallet and custody providers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PROVIDER_INTERFACES, INTEGRATION_STATES, FAILURE_CLASSES, assertImplements} from '../../adapters/settlement-providers/interfaces.mjs';
import {createMockProviderSet, createMockTransferProvider, createMockWalletProvider, createRefusingCustodyProvider, createMockFiatProvider,
  PROVIDER_SCENARIOS, SETTLEMENT_UNIT_CANDIDATES} from '../../adapters/settlement-providers/mock-providers.mjs';
import {NOTICE_SCHEMA, DVP_PROVIDERS} from '../../packages/market-core/settlement-service.mjs';
import {validate} from '../../packages/shared/schema.mjs';
import {MarketError} from '../../packages/shared/errors.mjs';

const code = fn => { try { fn(); } catch (e) { assert.ok(e instanceof MarketError, String(e)); return e.code; } return null; };
const instruction = (provider, n = 1) => ({provider_id: provider.descriptor.provider_id, dvp_id: 'DVP-' + String(n).padStart(6, '0'), instruction_id: 'DVI-' + String(n).padStart(6, '0'),
  amount_minor: '28400000', quantity_atoms: '2', participant_ref: 'SYN-P-U-BUYER-FOOD'});

test('every shipped provider declares its interfaces, carries no real value and is never INTEGRATED', () => {
  const set = createMockProviderSet();
  const all = [...Object.values(set), createMockWalletProvider(), createRefusingCustodyProvider(), createMockFiatProvider()];
  const declared = new Set();
  for (const p of all) {
    assert.equal(p.descriptor.real_value, false, p.descriptor.provider_id);
    assert.equal(p.descriptor.network, 'NONE');
    assert.ok(INTEGRATION_STATES.includes(p.descriptor.integration) && p.descriptor.integration !== 'CANDIDATE_NOT_INTEGRATED');
    for (const i of p.descriptor.interfaces) { assertImplements(p, i); declared.add(i); }
  }
  assert.deepEqual([...declared].sort(), Object.keys(PROVIDER_INTERFACES).sort(), 'all six interfaces have an implementation');
  assert.ok(!INTEGRATION_STATES.includes('INTEGRATED'));
  // The provider ids the market accepts are exactly the shipped external ones plus the internal ledger.
  assert.deepEqual(Object.values(set).map(p => p.descriptor.provider_id).sort(), Object.values(DVP_PROVIDERS).filter(x => x !== 'internal-ledger').sort());
  // A descriptor that claims real value, or lacks a boundary or an operation, is refused.
  const base = createMockTransferProvider({provider_id: 'mock-escrow-agent', method: 'ESCROW', layer: 'payment'});
  assert.equal(code(() => assertImplements({...base, descriptor: {...base.descriptor, real_value: true}}, 'SettlementProvider')), 'PROVIDER_BOUNDARY_INVALID');
  assert.equal(code(() => assertImplements({...base, descriptor: {...base.descriptor, integration: 'INTEGRATED'}}, 'SettlementProvider')), 'PROVIDER_BOUNDARY_INVALID');
  assert.equal(code(() => assertImplements({...base, statement: undefined}, 'SettlementProvider')), 'PROVIDER_OPERATION_MISSING:SettlementProvider.statement');
  assert.equal(code(() => assertImplements(base, 'WalletProvider')), 'PROVIDER_INTERFACE_NOT_DECLARED:WalletProvider');
});

test('delivery is idempotent per instruction; a second instruction for the same settlement is refused', () => {
  const {ESCROW: p} = createMockProviderSet();
  const i = instruction(p);
  const first = p.requestTransfer(i);
  assert.equal(first.status, 'ACCEPTED_FOR_PROCESSING');
  const again = p.requestTransfer(i);
  assert.deepEqual([again.status, again.external_ref, again.deliveries], ['DUPLICATE_DELIVERY_IGNORED', first.external_ref, 2]);
  assert.equal(code(() => p.requestTransfer({...i, instruction_id: 'DVI-000099'})), 'PROVIDER_SECOND_INSTRUCTION_REFUSED');
  assert.equal(code(() => p.requestTransfer({...i, provider_id: 'mock-registry-transfer'})), 'PROVIDER_MISMATCH');
  assert.equal(p.statement(1).items.length, 1, 'one transfer, however often it was delivered');
});

test('every scenario yields notices the market schema accepts, with increasing sequences; finality follows the provider kind', () => {
  for (const [method, p] of Object.entries(createMockProviderSet())) {
    let n = 0;
    for (const scenario of PROVIDER_SCENARIOS) {
      const i = instruction(p, ++n);
      p.requestTransfer(i);
      if (['DUPLICATE', 'CONFLICT'].includes(scenario)) p.step(i.dvp_id, 'ACCEPT');
      const notices = p.step(i.dvp_id, scenario);
      for (const body of notices) {
        validate(NOTICE_SCHEMA, body, 'body');
        assert.equal(body.provider_id, p.descriptor.provider_id);
        assert.equal(body.instruction_id, i.instruction_id);
      }
      if (scenario === 'FINALIZE') {
        assert.equal(notices[0].kind, method === 'ONCHAIN_LOCAL' ? 'CONFIRMED' : 'FINALIZED', method);
        assert.equal(notices[0].amount_minor, i.amount_minor);
        assert.equal(p.getFinality(notices[0].external_ref).final, true);
      }
      if (['DOUBLE_PAY', 'UNKNOWN_TX'].includes(scenario)) assert.deepEqual(notices, [], 'these appear only in the statement');
    }
  }
  // Sequences continue after the market's last recorded sequence (a restarted mock never reuses one).
  const {ONCHAIN_LOCAL: chain} = createMockProviderSet();
  const i = instruction(chain);
  chain.requestTransfer(i);
  assert.equal(chain.step(i.dvp_id, 'ACCEPT', {lastSequence: 7})[0].sequence, 8);
  // Depth finality: one confirmation is not final, two are.
  const inc = chain.step(i.dvp_id, 'INCLUDE')[0];
  assert.equal(chain.getFinality(inc.external_ref).final, false);
  const conf = chain.step(i.dvp_id, 'CONFIRM')[0];
  assert.equal(conf.confirmations, 2);
  assert.equal(chain.getFinality(conf.external_ref).final, true);
  assert.match(chain.getFinality(conf.external_ref).basis, /PROBABILISTIC/);
  const reorg = chain.step(i.dvp_id, 'REORG')[0];
  assert.deepEqual([reorg.kind, chain.getFinality(reorg.external_ref).final], ['REORGED_OUT', false]);
  assert.equal(code(() => chain.step(i.dvp_id, 'SOMETHING_ELSE')), 'PROVIDER_SCENARIO_UNKNOWN');
  assert.equal(code(() => chain.step('DVP-999999', 'ACCEPT')), 'PROVIDER_TRANSFER_UNKNOWN');
});

test('statements: payment layer reports amounts, registry layer quantities; extra lines only from failure scenarios', () => {
  const {ESCROW: pay, EXTERNAL_REGISTRY: reg} = createMockProviderSet();
  const i = instruction(pay), j = instruction(reg);
  pay.requestTransfer(i); reg.requestTransfer(j);
  pay.step(i.dvp_id, 'AMOUNT_MISMATCH');
  const ps = pay.statement(5), rs = reg.statement(5);
  assert.deepEqual(ps.items[0], {external_ref: ps.items[0].external_ref, dvp_id: i.dvp_id, status: 'FINAL', amount_minor: String(BigInt(i.amount_minor) - 1n)});
  assert.deepEqual(Object.keys(rs.items[0]).sort(), ['dvp_id', 'external_ref', 'quantity_atoms', 'status']);
  pay.step(i.dvp_id, 'DOUBLE_PAY'); pay.step(i.dvp_id, 'UNKNOWN_TX');
  assert.equal(pay.statement(6).items.length, 3);
  assert.ok(pay.statement(6).items.every(x => x.quantity_atoms === undefined), 'a payment statement never claims quantities');
  for (const c of ['REJECTED', 'TIMEOUT', 'UNAVAILABLE', 'NOT_A_CODE']) assert.ok(FAILURE_CLASSES.includes(pay.classifyFailure(c)));
  assert.equal(pay.classifyFailure('TIMEOUT'), 'UNKNOWN', 'an unknown outcome is never classified as retryable');
  assert.equal(pay.classifyFailure('NOT_A_CODE'), 'UNKNOWN');
});

test('wallet cannot sign, custody is refused, settlement-unit candidates are not integrated', () => {
  const wallet = createMockWalletProvider();
  assert.equal(wallet.canSign(), false);
  assert.match(wallet.addressOf('SYN-P-U-BUYER-FOOD'), /^synthetic-wallet:[0-9a-f]{40}$/);
  assert.equal(code(() => wallet.addressOf('0xabc')), 'SYNTHETIC_PARTICIPANT_REQUIRED');
  const custody = createRefusingCustodyProvider();
  assert.equal(custody.custodyStatus().offered, false);
  assert.equal(code(() => custody.requestTransfer({})), 'CUSTODY_NOT_OFFERED');
  for (const c of SETTLEMENT_UNIT_CANDIDATES) {
    assert.equal(c.status, 'CANDIDATE_NOT_INTEGRATED');
    assert.match(c.integration, /^NONE/);
    assert.ok(c.verified.every(v => /^https:\/\/www\.fsa\.go\.jp\//.test(v.source) && /^\d{4}-\d{2}-\d{2}$/.test(v.checked)), 'only primary-source facts are listed as verified');
    assert.ok(c.not_verified.length > 0);
  }
  assert.ok(!JSON.stringify(SETTLEMENT_UNIT_CANDIDATES).match(/0x[0-9a-fA-F]{40}/), 'no contract address');
});
