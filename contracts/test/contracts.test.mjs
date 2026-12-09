// Research contracts on the in-process EVM: access control, DvP state machine, escrow isolation, reentrancy,
// approval abuse, pause, denial of service by a refusing receiver, integer bounds, and the mock labels.
import test from 'node:test';
import assert from 'node:assert/strict';
import {system, ok, reverts, idOf, ctx, ASSET_ID, MAX} from './helpers.mjs';
import {actor} from '../lib/local-chain.mjs';

const OPEN = 1n, SETTLED = 2n, REFUNDED = 3n;

test('every contract states that it is a technical mock without value or registry rights', async () => {
  const {token, asset, dvp} = await system();
  assert.match(await token.call('BOUNDARY'), /No value.*not a stablecoin/);
  assert.match(await asset.call('BOUNDARY'), /not a registry right, not a certified credit/);
  assert.match(await dvp.call('BOUNDARY'), /No value moves, no registry right is transferred/);
  assert.equal(await token.call('decimals'), 6n);
});

test('access control: only the operator opens, only the pauser pauses, only issuers mint, only parties fund', async () => {
  const s = await system();
  reverts(await s.open('DVP-000001', {from: s.attacker}), 'AccessControlUnauthorizedAccount');
  reverts(await s.dvp.send(s.attacker, 'pause'), 'AccessControlUnauthorizedAccount');
  reverts(await s.token.send(s.attacker, 'mint', s.attacker, 1n), 'AccessControlUnauthorizedAccount');
  reverts(await s.asset.send(s.attacker, 'mint', s.attacker, ASSET_ID, 1n), 'AccessControlUnauthorizedAccount');
  reverts(await s.asset.send(s.attacker, 'setEligible', s.attacker, true), 'AccessControlUnauthorizedAccount');
  ok(await s.open('DVP-000001'));
  ok(await s.token.send(s.buyer, 'approve', s.escrow.address, 28_400_000n));
  reverts(await s.dvp.send(s.attacker, 'fundPayment', idOf('DVP-000001')), 'NotParty');
  reverts(await s.dvp.send(s.seller, 'fundPayment', idOf('DVP-000001')), 'NotParty');
  reverts(await s.dvp.send(s.buyer, 'fundUnits', idOf('DVP-000001')), 'NotParty');
  // The escrow obeys only its settlement contract, so a party's approval cannot be used by anyone else.
  reverts(await s.escrow.send(s.attacker, 'pullFunds', idOf('DVP-000001'), s.buyer, 1n), 'OnlySettlement');
  reverts(await s.escrow.send(s.operator, 'releaseUnits', idOf('DVP-000001'), s.attacker, ASSET_ID, 1n), 'OnlySettlement');
  assert.equal(await s.token.call('balanceOf', s.attacker), 0n);
});

test('open validates terms and an id is used once, ever', async () => {
  const s = await system();
  for (const bad of [{amount: 0n}, {quantity: 0n}, {ttl: 0n}, {context: ctx(0)}, {to: s.seller}, {to: '0x' + '0'.repeat(40)}]) reverts(await s.open('DVP-000009', bad), 'InvalidTerms');
  reverts(await s.dvp.send(s.operator, 'open', '0x' + '0'.repeat(64), s.buyer, s.seller, ASSET_ID, 1n, 1n, s.chain.time + 100n, ctx(1)), 'InvalidTerms');
  ok(await s.open('DVP-000001'));
  reverts(await s.open('DVP-000001'), 'IdAlreadyUsed');
  await s.chain.warp(3601);
  ok(await s.dvp.send(s.attacker, 'refund', idOf('DVP-000001')));
  reverts(await s.open('DVP-000001'), 'IdAlreadyUsed');             // not even after a refund: no replay of an id
});

test('delivery versus payment: both legs move in one call, exactly once; balances are conserved', async () => {
  const s = await system();
  const supply = await s.token.call('totalSupply'), units = await s.asset.call('totalSupply', ASSET_ID);
  ok(await s.open('DVP-000001'));
  reverts(await s.dvp.send(s.buyer, 'settle', idOf('DVP-000001')), 'NotFullyFunded');
  await s.fundBoth('DVP-000001');
  reverts(await s.dvp.send(s.buyer, 'fundPayment', idOf('DVP-000001')), 'AlreadyFunded');
  assert.equal(await s.escrow.call('fundsHeld', idOf('DVP-000001')), 28_400_000n);
  assert.equal(await s.asset.call('balanceOf', s.escrow.address, ASSET_ID), 2n);
  const r = ok(await s.dvp.send(s.attacker, 'settle', idOf('DVP-000001')));      // anyone may trigger a fully funded settlement
  assert.deepEqual(r.logs.filter(l => l.address === s.dvp.address).map(l => l.event), ['Settled']);
  assert.equal(await s.token.call('balanceOf', s.seller), 28_400_000n);
  assert.equal(await s.asset.call('balanceOf', s.buyer, ASSET_ID), 2n);
  assert.equal(await s.asset.call('balanceOf', s.seller, ASSET_ID), 98n);
  assert.equal(await s.escrow.call('fundsHeld', idOf('DVP-000001')), 0n);
  assert.equal((await s.dvp.call('settlementOf', idOf('DVP-000001'))).status, SETTLED);
  reverts(await s.dvp.send(s.buyer, 'settle', idOf('DVP-000001')), 'NotOpen');
  await s.chain.warp(3601);
  reverts(await s.dvp.send(s.buyer, 'refund', idOf('DVP-000001')), 'NotOpen');
  assert.equal(await s.token.call('totalSupply'), supply);
  assert.equal(await s.asset.call('totalSupply', ASSET_ID), units);
});

test('deadline: no settlement after it, no refund before it, and the two never overlap', async () => {
  const s = await system();
  ok(await s.open('DVP-000001', {ttl: 600n}));
  await s.fundBoth('DVP-000001');
  reverts(await s.dvp.send(s.buyer, 'refund', idOf('DVP-000001')), 'DeadlineNotPassed');
  const deadline = (await s.dvp.call('settlementOf', idOf('DVP-000001'))).deadline;
  await s.chain.warp(Number(deadline - s.chain.time) + 1);
  reverts(await s.dvp.send(s.buyer, 'settle', idOf('DVP-000001')), 'DeadlinePassed');
  const r = ok(await s.dvp.send(s.seller, 'refund', idOf('DVP-000001')));
  assert.equal(r.logs.find(l => l.event === 'Refunded').args.amountReturned, 28_400_000n);
  assert.equal(await s.token.call('balanceOf', s.buyer), 1_000_000_000n);
  assert.equal(await s.asset.call('balanceOf', s.seller, ASSET_ID), 100n);
  assert.equal((await s.dvp.call('settlementOf', idOf('DVP-000001'))).status, REFUNDED);
  // Partly funded: only the funded leg comes back.
  ok(await s.open('DVP-000002', {ttl: 600n}));
  ok(await s.dvp.send(s.seller, 'fundUnits', idOf('DVP-000002')));
  await s.chain.warp(601);
  const partial = ok(await s.dvp.send(s.attacker, 'refund', idOf('DVP-000002')));
  assert.deepEqual([partial.logs.find(l => l.event === 'Refunded').args.amountReturned, partial.logs.find(l => l.event === 'Refunded').args.quantityReturned], [0n, 2n]);
});

test('reentrancy: a buyer contract that re-enters settle and refund from the receive hook gets nothing', async () => {
  const s = await system();
  const evil = await s.chain.deploy('ReentrantBuyer', [s.dvp.address], s.attacker);
  ok(await s.asset.send(s.operator, 'setEligible', evil.address, true));
  ok(await s.token.send(s.operator, 'mint', evil.address, 28_400_000n));
  ok(await s.open('DVP-000001', {to: evil.address}));
  ok(await evil.send(s.attacker, 'approveToken', s.token.address, s.escrow.address, 28_400_000n));
  ok(await evil.send(s.attacker, 'fund', idOf('DVP-000001')));
  ok(await s.dvp.send(s.seller, 'fundUnits', idOf('DVP-000001')));
  ok(await evil.send(s.attacker, 'arm', idOf('DVP-000001'), false));
  ok(await s.dvp.send(s.operator, 'settle', idOf('DVP-000001')));
  assert.equal(await evil.call('reentryAttempts'), 1n);
  assert.equal(await evil.call('reentrySucceeded'), 0n);
  assert.equal(await s.asset.call('balanceOf', evil.address, ASSET_ID), 2n);
  assert.equal(await s.token.call('balanceOf', s.seller), 28_400_000n);
  assert.equal(await s.token.call('balanceOf', s.escrow.address), 0n);
  assert.equal(await s.asset.call('balanceOf', s.escrow.address, ASSET_ID), 0n);
});

test('a receiver that refuses blocks only its own settlement; after the deadline both legs return', async () => {
  const s = await system();
  const evil = await s.chain.deploy('ReentrantBuyer', [s.dvp.address], s.attacker);
  ok(await s.asset.send(s.operator, 'setEligible', evil.address, true));
  ok(await s.token.send(s.operator, 'mint', evil.address, 28_400_000n));
  ok(await s.open('DVP-000001', {to: evil.address, ttl: 600n}));
  ok(await s.open('DVP-000002', {ttl: 600n}));
  ok(await evil.send(s.attacker, 'approveToken', s.token.address, s.escrow.address, 28_400_000n));
  ok(await evil.send(s.attacker, 'fund', idOf('DVP-000001')));
  ok(await s.dvp.send(s.seller, 'fundUnits', idOf('DVP-000001')));
  ok(await evil.send(s.attacker, 'arm', idOf('DVP-000001'), true));
  reverts(await s.dvp.send(s.operator, 'settle', idOf('DVP-000001')), 'Error');
  await s.fundBoth('DVP-000002');
  ok(await s.dvp.send(s.operator, 'settle', idOf('DVP-000002')));          // other settlements are unaffected
  await s.chain.warp(601);
  ok(await s.dvp.send(s.operator, 'refund', idOf('DVP-000001')));         // ERC-20 back to the contract buyer has no hook
  assert.equal(await s.token.call('balanceOf', evil.address), 28_400_000n);
  assert.equal(await s.asset.call('balanceOf', s.seller, ASSET_ID), 98n);
});

test('pause stops opening, funding and settling, never refunds; eligibility revocation fails closed', async () => {
  const s = await system();
  ok(await s.open('DVP-000001', {ttl: 600n}));
  await s.fundBoth('DVP-000001');
  ok(await s.dvp.send(s.operator, 'pause'));
  reverts(await s.dvp.send(s.buyer, 'settle', idOf('DVP-000001')), 'EnforcedPause');
  reverts(await s.open('DVP-000002'), 'EnforcedPause');
  await s.chain.warp(601);
  ok(await s.dvp.send(s.buyer, 'refund', idOf('DVP-000001')));
  ok(await s.dvp.send(s.operator, 'unpause'));
  // Revoking the buyer's eligibility mid-settlement: the delivery leg cannot reach the buyer, so nothing settles.
  ok(await s.open('DVP-000003', {ttl: 600n}));
  await s.fundBoth('DVP-000003');
  ok(await s.asset.send(s.operator, 'setEligible', s.buyer, false));
  reverts(await s.dvp.send(s.operator, 'settle', idOf('DVP-000003')), 'NotEligible');
  assert.equal((await s.dvp.call('settlementOf', idOf('DVP-000003'))).status, OPEN);
  await s.chain.warp(601);
  ok(await s.dvp.send(s.operator, 'refund', idOf('DVP-000003')));
  assert.equal(await s.asset.call('balanceOf', s.seller, ASSET_ID), 100n);
});

test('approval abuse and integer bounds: an allowance is spent only for the agreed amount; huge values revert cleanly', async () => {
  const s = await system();
  ok(await s.token.send(s.buyer, 'approve', s.escrow.address, MAX));
  ok(await s.open('DVP-000001', {amount: 5n}));
  ok(await s.dvp.send(s.buyer, 'fundPayment', idOf('DVP-000001')));
  assert.equal(await s.token.call('balanceOf', s.buyer), 1_000_000_000n - 5n, 'an unlimited allowance still moves only the agreed amount');
  // An attacker cannot open a settlement against the buyer, and a settlement naming the buyer is funded only by the buyer.
  reverts(await s.open('DVP-000002', {from: s.attacker, amount: 999_999_995n}), 'AccessControlUnauthorizedAccount');
  ok(await s.open('DVP-000003', {amount: MAX, quantity: MAX}));
  reverts(await s.dvp.send(s.buyer, 'fundPayment', idOf('DVP-000003')), 'ERC20InsufficientBalance');
  reverts(await s.dvp.send(s.seller, 'fundUnits', idOf('DVP-000003')), 'ERC1155InsufficientBalance');
  assert.equal(await s.escrow.call('fundsHeld', idOf('DVP-000003')), 0n, 'a reverted funding leaves no record');
});

test('mock retirement burns units and is recorded as a mock event, not a registry retirement', async () => {
  const s = await system();
  const r = ok(await s.asset.send(s.seller, 'retire', ASSET_ID, 3n, ctx(7)));
  assert.equal(r.logs.find(l => l.event === 'MockRetired').args.amount, 3n);
  assert.equal(await s.asset.call('retired', ASSET_ID), 3n);
  assert.equal(await s.asset.call('totalSupply', ASSET_ID), 97n);
  reverts(await s.asset.send(actor('stranger'), 'retire', ASSET_ID, 1n, ctx(7)), 'NotEligible');
  reverts(await s.asset.send(s.operator, 'defineAsset', ASSET_ID, ctx(9)), 'AssetAlreadyDefined');
  reverts(await s.asset.send(s.operator, 'mint', s.seller, 2n, 1n), 'UnknownAsset');
});

test('an escrow cannot be deployed without its settlement contract, token or asset (Slither missing-zero-check)', async () => {
  const s = await system();
  const zero = '0x' + '0'.repeat(40);
  for (const args of [[zero, s.token.address, s.asset.address], [s.dvp.address, zero, s.asset.address], [s.dvp.address, s.token.address, zero]]) {
    await assert.rejects(s.chain.deploy('SettlementEscrow', args, s.operator), /DEPLOY_FAILED:SettlementEscrow:.*ZeroAddress/);
  }
  assert.equal(await s.escrow.call('settlement'), s.dvp.address, 'the escrow created by DvPSettlement is bound to it');
});
