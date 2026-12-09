// Test system for the research contracts on the in-process chain model. Not a test file.
import assert from 'node:assert/strict';
import {createLocalChain, actor} from '../lib/local-chain.mjs';
import {labelToBytes32} from '../lib/abi.mjs';

export const ASSET_ID = 1n;
export const MAX = (1n << 256n) - 1n;
export const ok = r => { assert.ok(r.ok, 'expected success, got ' + JSON.stringify(r.error, (k, v) => typeof v === 'bigint' ? v.toString() : v)); return r; };
export const reverts = (r, name) => { assert.equal(r.ok, false, 'expected a revert ' + name); assert.equal(r.error.name, name); return r; };
export const idOf = label => labelToBytes32(label);
export const ctx = n => '0x' + n.toString(16).padStart(64, '0');

export async function system({sellerUnits = 100n, buyerFunds = 1_000_000_000n} = {}) {
  const chain = await createLocalChain();
  const operator = actor('operator'), buyer = actor('buyer'), seller = actor('seller'), attacker = actor('attacker');
  const token = await chain.deploy('MockSettlementToken', ['SIM-USDC research mock (no value)', 'SIMUSDC-MOCK', 6, operator], operator);
  const asset = await chain.deploy('MockCarbonAsset', [operator], operator);
  const dvp = await chain.deploy('DvPSettlement', [token.address, asset.address, operator], operator);
  const escrow = chain.at('SettlementEscrow', await dvp.call('escrow'));
  ok(await asset.send(operator, 'defineAsset', ASSET_ID, '0x' + 'ab'.repeat(32)));
  for (const a of [buyer, seller, escrow.address]) ok(await asset.send(operator, 'setEligible', a, true));
  ok(await asset.send(operator, 'mint', seller, ASSET_ID, sellerUnits));
  ok(await token.send(operator, 'mint', buyer, buyerFunds));
  ok(await asset.send(seller, 'setApprovalForAll', escrow.address, true));
  const open = async (label, {amount = 28_400_000n, quantity = 2n, ttl = 3600n, context = ctx(1), from = operator, to = buyer, by = seller} = {}) =>
    dvp.send(from, 'open', idOf(label), to, by, ASSET_ID, quantity, amount, chain.time + ttl, context);
  const fundBoth = async (label, amount = 28_400_000n) => {
    ok(await token.send(buyer, 'approve', escrow.address, amount));
    ok(await dvp.send(buyer, 'fundPayment', idOf(label)));
    ok(await dvp.send(seller, 'fundUnits', idOf(label)));
  };
  return {chain, operator, buyer, seller, attacker, token, asset, dvp, escrow, open, fundBoth};
}
