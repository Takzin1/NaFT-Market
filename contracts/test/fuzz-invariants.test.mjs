// Model-based fuzzing of the DvP contracts. Random operations from every actor (the attacker included) are applied both to
// the contracts and to an independent JavaScript model of the intended rules. After every step the test requires that
//   - the chain accepted exactly the operations the model accepted,
//   - every balance equals the model's balance,
//   - total supply of the settlement token and of the asset never changes (no inflation),
//   - the escrow holds exactly the funded and not yet released legs (no double transfer, no stuck or missing value),
//   - a settlement's status only moves forward (Open -> Settled | Refunded), never back, never twice.
// Seeds are fixed so a failure is reproducible; NFTM_FUZZ_SEEDS and NFTM_FUZZ_STEPS raise the effort.
import test from 'node:test';
import assert from 'node:assert/strict';
import {system, idOf, ASSET_ID} from './helpers.mjs';

const SEEDS = Number(process.env.NFTM_FUZZ_SEEDS || 6), STEPS = Number(process.env.NFTM_FUZZ_STEPS || 160);
function prng(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), pick: list => list[Math.floor(next() * list.length)]};
}

async function run(seed) {
  const s = await system({sellerUnits: 40n, buyerFunds: 5_000_000n});
  const r = prng(seed), parties = [s.buyer, s.seller], everyone = [s.operator, s.buyer, s.seller, s.attacker];
  const labels = ['DVP-F00001', 'DVP-F00002', 'DVP-F00003', 'DVP-F00004', 'DVP-F00005'];
  const m = {paused: false, eligible: new Map([[s.buyer, true], [s.seller, true], [s.escrow.address, true]]), tok: new Map([[s.buyer, 5_000_000n]]), units: new Map([[s.seller, 40n]]),
    allowance: 0n, st: new Map()};
  const bal = (map, a) => map.get(a) || 0n, move = (map, from, to, v) => { map.set(from, bal(map, from) - v); map.set(to, bal(map, to) + v); };
  const supply = await s.token.call('totalSupply'), unitSupply = await s.asset.call('totalSupply', ASSET_ID);
  const stats = {ok: 0, refused: 0, settled: 0, refunded: 0};
  // Planned sequences (open, approve, fund, fund, settle for one id) are interleaved with random operations, so that the
  // settled path is reached as well as the refused and refunded ones. Whether a planned step succeeds is still decided by
  // the model, never assumed.
  const plan = [];
  for (let step = 0; step < STEPS; step++) {
    if (!plan.length && r.next() < 0.15) { const l = r.pick(labels); plan.push(...['open', 'approve', 'fundPayment', 'fundUnits', 'settle'].map(o => [o, l])); }
    const planned = plan.length && r.next() < 0.7 ? plan.shift() : null;
    const op = planned ? planned[0] : r.pick(['open', 'approve', 'fundPayment', 'fundUnits', 'settle', 'refund', 'warp', 'warp', 'pause', 'eligibility', 'escrowDirect']);
    const label = planned ? planned[1] : r.pick(labels), id = idOf(label), from = planned ? null : r.pick(everyone), x = m.st.get(label), at = s.chain.time + 12n;   // a sent call runs in the next block
    let expect, result, apply = () => {};
    if (op === 'open') {
      // Mostly the funded direction (buyer pays, seller delivers); sometimes reversed, which can never be funded.
      const buyer = r.next() < 0.8 ? s.buyer : s.seller, seller = buyer === s.buyer ? s.seller : s.buyer, quantity = BigInt(r.int(1, 6)), amount = BigInt(r.int(1, 900_000)), ttl = BigInt(r.int(30, 900));
      const who = !from || r.next() < 0.75 ? s.operator : from, deadline = s.chain.time + ttl;
      expect = who === s.operator && !m.paused && !x;
      result = await s.dvp.send(who, 'open', id, buyer, seller, ASSET_ID, quantity, amount, deadline, '0x' + 'c'.repeat(64));
      apply = () => m.st.set(label, {buyer, seller, quantity, amount, deadline, status: 'Open', pf: false, uf: false});
    } else if (op === 'fundPayment') {
      const who = x && (!from || r.next() < 0.7) ? x.buyer : from || s.buyer;
      expect = !m.paused && x && x.status === 'Open' && at <= x.deadline && who === x.buyer && !x.pf && who === s.buyer && m.allowance >= x.amount && bal(m.tok, who) >= x.amount;
      result = await s.dvp.send(who, 'fundPayment', id);
      apply = () => { x.pf = true; m.allowance -= x.amount; move(m.tok, who, s.escrow.address, x.amount); };
    } else if (op === 'fundUnits') {
      const who = x && (!from || r.next() < 0.7) ? x.seller : from || s.seller;
      expect = !m.paused && x && x.status === 'Open' && at <= x.deadline && who === x.seller && !x.uf && who === s.seller && m.eligible.get(who) && bal(m.units, who) >= x.quantity;
      result = await s.dvp.send(who, 'fundUnits', id);
      apply = () => { x.uf = true; move(m.units, who, s.escrow.address, x.quantity); };
    } else if (op === 'settle') {
      expect = !m.paused && x && x.status === 'Open' && at <= x.deadline && x.pf && x.uf && !!m.eligible.get(x.buyer);
      result = await s.dvp.send(from || s.operator, 'settle', id);
      apply = () => { x.status = 'Settled'; move(m.tok, s.escrow.address, x.seller, x.amount); move(m.units, s.escrow.address, x.buyer, x.quantity); stats.settled++; };
    } else if (op === 'refund') {
      expect = x && x.status === 'Open' && at > x.deadline && (!x.uf || !!m.eligible.get(x.seller));
      result = await s.dvp.send(from || s.operator, 'refund', id);
      apply = () => { x.status = 'Refunded'; if (x.pf) move(m.tok, s.escrow.address, x.buyer, x.amount); if (x.uf) move(m.units, s.escrow.address, x.seller, x.quantity); stats.refunded++; };
    } else if (op === 'warp') {
      await s.chain.warp(r.int(20, 700));
      continue;
    } else if (op === 'approve') {
      const v = x && r.next() < 0.7 ? x.amount : BigInt(r.int(0, 2_000_000));   // often exactly what one settlement needs
      expect = true; result = await s.token.send(s.buyer, 'approve', s.escrow.address, v); apply = () => { m.allowance = v; };
    } else if (op === 'pause') {
      const want = !m.paused && r.next() < 0.4 ? true : false, who = r.next() < 0.6 ? s.operator : from;   // unpausing is more likely than pausing
      // OpenZeppelin refuses a pause while paused and an unpause while not paused.
      expect = who === s.operator && want !== m.paused;
      result = await s.dvp.send(who, want ? 'pause' : 'unpause');
      apply = () => { m.paused = want; };
    } else if (op === 'eligibility') {
      const target = r.pick(parties), v = r.next() < 0.7;
      expect = from === s.operator; result = await s.asset.send(from, 'setEligible', target, v); apply = () => m.eligible.set(target, v);
    } else {
      expect = false; result = await s.escrow.send(from, r.pick(['pullFunds', 'releaseFunds']), id, from, 1n);
    }
    assert.equal(result.ok, !!expect, `seed ${seed} step ${step} ${op}${planned ? ' (planned)' : ''} ${label} by ${from}: chain ${result.ok ? 'accepted' : 'refused ' + result.error?.name} but the model ${expect ? 'accepts' : 'refuses'}`);
    if (result.ok) { apply(); stats.ok++; } else stats.refused++;
    // Invariants after every step.
    for (const a of [s.buyer, s.seller, s.attacker, s.operator, s.escrow.address]) {
      assert.equal(await s.token.call('balanceOf', a), bal(m.tok, a), `seed ${seed} step ${step}: token balance of ${a}`);
      assert.equal(await s.asset.call('balanceOf', a, ASSET_ID), bal(m.units, a), `seed ${seed} step ${step}: units of ${a}`);
    }
    assert.equal(await s.token.call('totalSupply'), supply);
    assert.equal(await s.asset.call('totalSupply', ASSET_ID), unitSupply);
    let heldFunds = 0n, heldUnits = 0n;
    for (const [l, y] of m.st) {
      if (y.status === 'Open') { heldFunds += y.pf ? y.amount : 0n; heldUnits += y.uf ? y.quantity : 0n; }
      const chainView = await s.dvp.call('settlementOf', idOf(l));
      assert.equal(chainView.status, {Open: 1n, Settled: 2n, Refunded: 3n}[y.status], `seed ${seed} step ${step}: status of ${l}`);
      assert.equal(await s.escrow.call('fundsHeld', idOf(l)), y.status === 'Open' && y.pf ? y.amount : 0n);
    }
    assert.equal(bal(m.tok, s.escrow.address), heldFunds);
    assert.equal(bal(m.units, s.escrow.address), heldUnits);
    assert.equal(bal(m.tok, s.attacker), 0n, 'the attacker never gains anything');
  }
  return stats;
}

test(`model-based fuzzing: ${SEEDS} seeds x ${STEPS} steps; chain and model agree and conservation holds after every step`, async () => {
  const totals = {ok: 0, refused: 0, settled: 0, refunded: 0};
  for (let seed = 1; seed <= SEEDS; seed++) { const st = await run(seed * 7919); for (const k in totals) totals[k] += st[k]; }
  // The run must actually exercise both outcomes; otherwise it would prove little.
  assert.ok(totals.settled > 0 && totals.refunded > 0 && totals.refused > totals.ok / 4, JSON.stringify(totals));
  console.log('# fuzz totals ' + JSON.stringify(totals));
});
