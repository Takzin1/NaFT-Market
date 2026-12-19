// MockCreditToken on the in-process chain: access control, one-time bindings, minting bounded by the registry quantity,
// transfer holds, the retirement simulation, a seeded model-based run, and the event-log check against market credit
// records (token units are compared with the record and never read as rights).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createLocalChain, actor} from '../lib/local-chain.mjs';
import {keccakHex} from '../lib/abi.mjs';
import {ok, reverts} from './helpers.mjs';
import {creditTerms, mirrorActions, readTokenState, pendingRetirements, verifyCreditToken, eventLogHash, tokenIdOf, toUnits, KIND, VERIFICATION_STATUS}
  from '../lib/credit-token-mirror.mjs';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMockCreditRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, seedInstitutionalSandbox, seedSandbox} from '../../apps/market-api/sandbox-config.mjs';
import {A, T0, fixtures, REASON} from '../../tests/helpers.mjs';

const operator = actor('operator'), farm = actor('farm'), food = actor('food'), attacker = actor('attacker'), outsider = actor('outsider');
const h = n => '0x' + n.toString(16).padStart(64, '0');
const terms = (n, quantity = 100n) => [h(0x1000 + n), h(0x2000 + n), h(0x3000), h(0x4000 + n), h(0x5000 + n), quantity];
const ACCESS = 'AccessControlUnauthorizedAccount';

async function token({quantity = 100n} = {}) {
  const chain = await createLocalChain();
  const t = await chain.deploy('MockCreditToken', [operator], operator);
  for (const a of [farm, food]) ok(await t.send(operator, 'setEligible', a, true));
  ok(await t.send(operator, 'defineCredit', 1n, terms(1, quantity)));
  return {chain, t};
}

test('credit token: mock label, roles and references that bind to one id only', async () => {
  const chain = await createLocalChain();
  const t = await chain.deploy('MockCreditToken', [operator], operator);
  assert.match(await t.call('BOUNDARY'), /not a registry right, not a certified credit, not a J-Credit and not an offset claim/);
  for (const [fn, args] of [['defineCredit', [1n, terms(1)]], ['mint', [farm, 1n, 1n]], ['lock', [1n, h(1)]], ['setVerificationStatus', [1n, 2, h(1)]], ['setEligible', [attacker, true]],
    ['confirmRetirement', [1n, h(1)]]]) reverts(await t.send(attacker, fn, ...args), ACCESS);
  reverts(await t.send(operator, 'defineCredit', 0n, terms(1)), 'InvalidId');
  reverts(await t.send(operator, 'defineCredit', 1n, terms(1, 0n)), 'ZeroAmount');
  const empty = terms(1); empty[2] = h(0);
  reverts(await t.send(operator, 'defineCredit', 1n, empty), 'EmptyReference');
  ok(await t.send(operator, 'defineCredit', 1n, terms(1)));
  reverts(await t.send(operator, 'defineCredit', 1n, terms(2)), 'CreditAlreadyDefined');
  // The same record, evidence, registry entry or issuance event under a second id is refused (double issuance).
  for (const [i, kind] of [[0, KIND.CREDIT_REFERENCE], [1, KIND.EVIDENCE_ROOT], [3, KIND.REGISTRY_REFERENCE], [4, KIND.ISSUANCE_REFERENCE]]) {
    const again = terms(2); again[i] = terms(1)[i];
    const r = reverts(await t.send(operator, 'defineCredit', 2n, again), 'ReferenceAlreadyBound');
    assert.deepEqual(r.error.args, [kind, terms(1)[i], 1n]);
    assert.equal(await t.call('boundTo', kind, terms(1)[i]), 1n);
  }
  assert.equal(await t.call('boundTo', KIND.EVIDENCE_ROOT, h(0xdead)), 0n);
  // The methodology pack may be shared by many credits.
  ok(await t.send(operator, 'defineCredit', 2n, terms(2)));
  assert.equal(KIND.EVIDENCE_ROOT, keccakHex('EVIDENCE_ROOT'));
});

test('credit token: minting stops at the registry quantity and needs an eligible receiver', async () => {
  const {t} = await token({quantity: 100n});
  reverts(await t.send(operator, 'mint', outsider, 1n, 1n), 'NotEligible');
  reverts(await t.send(operator, 'mint', farm, 1n, 0n), 'ZeroAmount');
  reverts(await t.send(operator, 'mint', farm, 2n, 1n), 'UnknownCredit');
  reverts(await t.send(operator, 'mint', farm, 1n, 101n), 'ExceedsRegistryQuantity');
  ok(await t.send(operator, 'mint', farm, 1n, 99n));
  const r = reverts(await t.send(operator, 'mint', food, 1n, 2n), 'ExceedsRegistryQuantity');
  assert.deepEqual(r.error.args, [1n, 99n, 2n, 100n]);
  ok(await t.send(operator, 'mint', food, 1n, 1n));
  assert.equal(await t.call('totalSupply', 1n), 100n);
  ok(await t.send(operator, 'lock', 1n, h(9)));
  assert.equal((await t.call('creditOf', 1n))[2], true);
});

test('credit token: a transfer needs a verified, unlocked credit, eligible sides and free units; invalidation is final', async () => {
  const {t} = await token();
  ok(await t.send(operator, 'mint', farm, 1n, 100n));
  const send = (from, to, amount, by = from) => t.send(by, 'safeTransferFrom', from, to, 1n, amount, '0x');
  ok(await send(farm, food, 10n));
  reverts(await send(farm, outsider, 1n), 'NotEligible');
  reverts(await send(farm, food, 1n, attacker), 'ERC1155MissingApprovalForAll');
  ok(await t.send(operator, 'lock', 1n, h(1)));
  reverts(await t.send(operator, 'lock', 1n, h(1)), 'AlreadyLocked');
  reverts(await send(farm, food, 1n), 'Locked');
  reverts(await t.send(farm, 'requestRetirement', 1n, 1n, h(7)), 'Locked');
  ok(await t.send(operator, 'unlock', 1n, h(2)));
  reverts(await t.send(operator, 'unlock', 1n, h(2)), 'NotLocked');
  ok(await t.send(operator, 'setVerificationStatus', 1n, 2, h(3)));                 // Disputed
  reverts(await send(farm, food, 1n), 'CreditNotVerified');
  reverts(await t.send(operator, 'mint', farm, 1n, 1n), 'CreditNotVerified');
  reverts(await t.send(operator, 'setVerificationStatus', 1n, 2, h(3)), 'StatusChangeNotAllowed');
  reverts(await t.send(operator, 'setVerificationStatus', 1n, 1, h(0)), 'EmptyReference');
  ok(await t.send(operator, 'setVerificationStatus', 1n, 1, h(4)));                 // Verified again
  ok(await send(food, farm, 10n));
  ok(await t.send(operator, 'setVerificationStatus', 1n, 3, h(5)));                 // Invalidated
  reverts(await send(farm, food, 1n), 'CreditNotVerified');
  for (const s of [1, 2]) reverts(await t.send(operator, 'setVerificationStatus', 1n, s, h(6)), 'StatusChangeNotAllowed');
  assert.equal(VERIFICATION_STATUS[Number((await t.call('creditOf', 1n))[1])], 'Invalidated');
});

test('credit token: the retirement simulation sets units aside and burns them only on a registry-mirror confirmation', async () => {
  const {t} = await token();
  ok(await t.send(operator, 'mint', farm, 1n, 100n));
  reverts(await t.send(farm, 'requestRetirement', 1n, 101n, h(7)), 'InsufficientFreeUnits');
  reverts(await t.send(farm, 'requestRetirement', 1n, 1n, h(0)), 'EmptyReference');
  ok(await t.send(farm, 'requestRetirement', 1n, 40n, h(7)));
  assert.equal(await t.call('freeBalanceOf', farm, 1n), 60n);
  assert.equal(await t.call('retirementStatus', 1n), 1n);                           // Pending
  // Units set aside cannot move.
  const r = reverts(await t.send(farm, 'safeTransferFrom', farm, food, 1n, 61n, '0x'), 'InsufficientFreeUnits');
  assert.deepEqual(r.error.args, [farm, 1n, 60n, 61n]);
  reverts(await t.send(attacker, 'cancelRetirement', 1n, h(8)), 'NotRequestHolder');
  ok(await t.send(farm, 'cancelRetirement', 1n, h(8)));
  reverts(await t.send(farm, 'cancelRetirement', 1n, h(8)), 'RequestNotPending');
  assert.equal(await t.call('freeBalanceOf', farm, 1n), 100n);
  ok(await t.send(farm, 'requestRetirement', 1n, 30n, h(7)));                       // request 2
  reverts(await t.send(farm, 'confirmRetirement', 2n, h(9)), ACCESS);
  ok(await t.send(operator, 'setVerificationStatus', 1n, 2, h(3)));
  reverts(await t.send(operator, 'confirmRetirement', 2n, h(9)), 'CreditNotVerified');
  ok(await t.send(operator, 'setVerificationStatus', 1n, 1, h(4)));
  reverts(await t.send(operator, 'confirmRetirement', 2n, h(0)), 'EmptyReference');
  ok(await t.send(operator, 'confirmRetirement', 2n, h(9)));
  reverts(await t.send(operator, 'confirmRetirement', 2n, h(9)), 'RequestNotPending');
  assert.equal(await t.call('balanceOf', farm, 1n), 70n);
  assert.equal(await t.call('retirementStatus', 1n), 2n);                           // PartiallyRetired
  ok(await t.send(farm, 'requestRetirement', 1n, 70n, h(7)));
  ok(await t.send(operator, 'confirmRetirement', 3n, h(9)));
  assert.equal(await t.call('retirementStatus', 1n), 3n);                           // FullyRetired
  assert.equal(await t.call('totalSupply', 1n), 0n);
  const [, , , minted, retired, pending] = await t.call('creditOf', 1n);
  assert.deepEqual([minted, retired, pending], [100n, 100n, 0n]);
});

// A small seeded generator (mulberry32), so that a failing run can be repeated from its seed.
const rng = seed => () => { seed = (seed + 0x6D2B79F5) >>> 0; let x = seed; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };

test('credit token: a seeded model-based run keeps supply within the registry quantity and never moves blocked units', async ctx => {
  const seeds = Number(process.env.NFTM_FUZZ_SEEDS || 4), steps = Number(process.env.NFTM_FUZZ_STEPS || 120);
  let accepted = 0, refused = 0;
  const why = new Map(), acceptedOps = new Set();
  for (let seed = 1; seed <= seeds; seed++) {
    const rand = rng(seed), pick = xs => xs[Math.floor(rand() * xs.length)], amount = () => BigInt(1 + Math.floor(rand() * 40));
    const {chain, t} = await token({quantity: 200n});
    const holders = [farm, food], m = {status: 'Verified', locked: false, minted: 0n, retired: 0n, bal: new Map(holders.map(a => [a, 0n])), pend: new Map(holders.map(a => [a, 0n])), req: new Map(), n: 0n};
    const free = a => m.bal.get(a) - m.pend.get(a), active = () => m.status === 'Verified' && !m.locked;
    for (let i = 0; i < steps; i++) {
      const op = pick(['mint', 'mint', 'transfer', 'transfer', 'transfer', 'lock', 'unlock', 'status', 'request', 'request', 'cancel', 'confirm', 'confirm', 'unlock']);
      let r, expectOk;
      if (op === 'mint') { const a = pick(holders), x = amount(); expectOk = active() && m.minted + x <= 200n; r = await t.send(operator, 'mint', a, 1n, x); if (r.ok) { m.minted += x; m.bal.set(a, m.bal.get(a) + x); } }
      else if (op === 'transfer') { const [a, b] = rand() < 0.5 ? holders : [food, farm], x = amount(); expectOk = active() && free(a) >= x; r = await t.send(a, 'safeTransferFrom', a, b, 1n, x, '0x');
        if (r.ok) { m.bal.set(a, m.bal.get(a) - x); m.bal.set(b, m.bal.get(b) + x); } }
      else if (op === 'lock') { expectOk = !m.locked; r = await t.send(operator, 'lock', 1n, h(1)); if (r.ok) m.locked = true; }
      else if (op === 'unlock') { expectOk = m.locked; r = await t.send(operator, 'unlock', 1n, h(2)); if (r.ok) m.locked = false; }
      else if (op === 'status') { const s = rand() < 0.03 ? 'Invalidated' : m.status === 'Disputed' && rand() < 0.8 ? 'Verified' : pick(['Verified', 'Disputed']); expectOk = m.status !== 'Invalidated' && s !== m.status;
        r = await t.send(operator, 'setVerificationStatus', 1n, VERIFICATION_STATUS.indexOf(s), h(3)); if (r.ok) m.status = s; }
      else if (op === 'request') { const a = pick(holders), x = amount(); expectOk = active() && free(a) >= x; r = await t.send(a, 'requestRetirement', 1n, x, h(7));
        if (r.ok) { m.n += 1n; m.req.set(m.n, {a, x, s: 'Pending'}); m.pend.set(a, m.pend.get(a) + x); } }
      else {
        const open = [...m.req].filter(([, q]) => q.s === 'Pending'), [no, q] = open.length ? pick(open) : [m.n + 1n, null];
        if (op === 'cancel') { expectOk = !!q; r = await t.send(q ? q.a : farm, 'cancelRetirement', no, h(8)); if (r.ok) { q.s = 'Cancelled'; m.pend.set(q.a, m.pend.get(q.a) - q.x); } }
        else { expectOk = !!q && m.status === 'Verified'; r = await t.send(operator, 'confirmRetirement', no, h(9));
          if (r.ok) { q.s = 'Confirmed'; m.pend.set(q.a, m.pend.get(q.a) - q.x); m.bal.set(q.a, m.bal.get(q.a) - q.x); m.retired += q.x; } }
      }
      assert.equal(r.ok, expectOk, `seed ${seed} step ${i} ${op}: chain ${r.ok ? 'accepted' : 'refused ' + r.error.name}, model ${expectOk ? 'accepts' : 'refuses'}`);
      if (r.ok) { accepted++; acceptedOps.add(op); } else { refused++; why.set(op + ':' + r.error.name, (why.get(op + ':' + r.error.name) || 0) + 1); }
      const [, status, locked, minted, retired] = await t.call('creditOf', 1n);
      assert.deepEqual([VERIFICATION_STATUS[Number(status)], locked, minted, retired], [m.status, m.locked, m.minted, m.retired], `seed ${seed} step ${i}`);
      for (const a of holders) assert.equal(await t.call('freeBalanceOf', a, 1n), free(a), `seed ${seed} step ${i} free ${a}`);
      assert.ok(m.minted <= 200n && await t.call('totalSupply', 1n) === m.minted - m.retired);
    }
    // The event log alone gives the same state as the contract (no market record here, so only the log checks apply).
    const events = chain.events({address: t.address});
    const v = verifyCreditToken({events, onchain: await readTokenState(t, [1n], {farm, food})});
    assert.deepEqual(v.findings.filter(f => f.code !== 'TOKEN_WITHOUT_MARKET_RECORD'), [], `seed ${seed}`);
  }
  assert.ok(accepted > 0 && refused > 0);
  assert.deepEqual([...acceptedOps].sort(), ['cancel', 'confirm', 'lock', 'mint', 'request', 'status', 'transfer', 'unlock'], 'every operation is accepted at least once');
  ctx.diagnostic(`credit token model run: ${seeds} seeds x ${steps} steps, ${accepted} accepted, ${refused} refused (` + [...why].sort((x, y) => y[1] - x[1]).map(([k, n]) => k + ' ' + n).join(', ') + ')');
});

// ---------------------------------------------------------------------------------------------------------------
// The token against the market's credit records.

const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY';
const ADDRESSES = {'T-FARM': farm, 'T-FOOD': food};

async function world() {
  const clock = {now: T0};
  const market = new MarketService({tenants: TENANTS, config: {institutional: true}, journal: new MemoryJournal(), clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actorOf, type, payload) => market.execute(actorOf, {type, payload, idempotency_key: 'token-test-' + String(++n).padStart(6, '0')});
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const party = (cid, transition, evidence, by = A.seller) => ex(by, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition, ...(evidence ? {evidence} : {})});
  const staff = (cid, transition, evidence, by = A.risk) => ex(by, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition, reason: REASON, ...(evidence ? {evidence} : {})});
  const reconcile = () => ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(clock.now)}).reconciliation;
  const a = ACTIVITIES.find(x => x.activity_id === 'ACT-RICE-A1');
  const docs = DOCS.filter(d => d.activity_id === a.activity_id);
  const cid = ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}, documents: docs}).subject;
  party(cid, 'QUANTIFY');
  party(cid, 'REQUEST_VERIFICATION');
  staff(cid, 'VERIFY', {statement_sha256: 'c'.repeat(64), attested_result_hash: market.s.credits.get(cid).quantification.result_hash});
  party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: '60.5'});
  relay.step();
  reconcile();
  const chain = await createLocalChain();
  const t = await chain.deploy('MockCreditToken', [operator], operator);
  for (const x of Object.values(ADDRESSES)) ok(await t.send(operator, 'setEligible', x, true));
  const record = () => market.credit(cid, A.admin);
  const id = tokenIdOf(cid);
  const read = async () => (await readTokenState(t, [id], ADDRESSES))[id];
  const mirror = async () => { for (const act of mirrorActions(record(), await read(), {addresses: ADDRESSES, pendingRequests: await pendingRetirements(t)})) ok(await t.send(operator, act.fn, ...act.args)); };
  const verify = async (events = chain.events({address: t.address})) => verifyCreditToken({events, onchain: {[id]: await read()}, records: {[cid]: record()}, addresses: ADDRESSES});
  return {market, clock, ex, mock, relay, party, staff, reconcile, cid, id, chain, t, record, read, mirror, verify, docs};
}
const codes = v => v.findings.map(f => f.code).sort();

test('credit token mirror: an issued credit is minted at the registry quantity; units held elsewhere are not rights', async () => {
  const w = await world();
  const {market, cid, id, t, record} = w;
  // Terms come from the record: the registry quantity (never the research estimate) and hashes the record carries.
  const r = record(), want = creditTerms(r);
  assert.equal(want.quantity, toUnits('60.5'));
  assert.equal(want.quantity, 60_500_000n);
  assert.equal(want.evidenceRootHash, '0x' + r.evidence_root);
  assert.equal(want.methodologyVersion, '0x' + r.quantification.pack_hash);
  assert.equal(want.issuanceReference, '0x' + r.history.find(e => e.transition === 'CONFIRM_ISSUANCE').entry_hash);
  assert.notEqual(r.quantification.quantity, '60.5');
  assert.deepEqual(mirrorActions(r, null, {addresses: ADDRESSES}).map(a => a.fn), ['defineCredit', 'mint']);
  await w.mirror();
  assert.deepEqual(mirrorActions(record(), await w.read(), {addresses: ADDRESSES}), []);
  let v = await w.verify();
  assert.equal(v.ok, true);
  assert.deepEqual(v.findings, []);
  assert.equal(v.legal_rights_basis, 'NOT_ESTABLISHED_BY_MARKET_UNITS_OR_TOKENS');
  assert.equal(v.credits[0].minted, '60500000');
  // A token transfer changes nothing in the market: the registry holder in the record stays T-FARM.
  const history = market.s.credits.get(cid).history.length;
  ok(await t.send(farm, 'safeTransferFrom', farm, food, id, 500_000n, '0x'));
  v = await w.verify();
  assert.equal(v.ok, true);
  assert.deepEqual(v.findings.map(f => [f.code, f.severity]), [['TOKEN_UNITS_OUTSIDE_REGISTRY_HOLDER', 'INFO']]);
  assert.deepEqual(v.findings[0].detail.outside, [{address: food, tenant: 'T-FOOD', units: '500000'}]);
  assert.equal(market.s.credits.get(cid).holder_tenant, 'T-FARM');
  assert.equal(market.s.credits.get(cid).history.length, history);
  // A second mint beyond the registry quantity is refused on chain.
  reverts(await t.send(operator, 'mint', farm, id, 1n), 'ExceedsRegistryQuantity');
});

test('credit token mirror: a registry mismatch and evidence changed after issuance are found; the mirror holds the token', async () => {
  const w = await world();
  const {market, cid, id, t, mock, reconcile, staff, ex, record} = w;
  await w.mirror();
  // The registry changes on its side; the market disputes the record; the token still shows Verified.
  mock.alterEntry('MCR-REF-CRR-000001', {holder_tenant: 'T-TRADE'});
  reconcile();
  assert.equal(record().state, 'DISPUTED');
  let v = await w.verify();
  assert.equal(v.ok, false);
  assert.deepEqual(v.findings.map(f => [f.code, f.severity]), [['STATUS_DIFFERS_FROM_RECORD', 'HIGH']]);
  await w.mirror();
  assert.equal((await w.read()).status, 'Disputed');
  reverts(await t.send(farm, 'safeTransferFrom', farm, food, id, 1n, '0x'), 'CreditNotVerified');
  assert.equal((await w.verify()).ok, true);
  // Registry corrected, two people restore the record, and the mirror makes the token Verified again.
  mock.alterEntry('MCR-REF-CRR-000001', {holder_tenant: 'T-FARM'});
  reconcile();
  staff(cid, 'RESTORE');
  staff(cid, 'RESTORE', undefined, A.admin);
  assert.equal(record().state, 'ISSUED');
  await w.mirror();
  assert.equal((await w.verify()).ok, true);
  // Evidence amended after issuance: the token keeps the evidence root it was defined with, and the difference is found.
  const doc = w.docs.find(d => d.type === 'field_record');
  ex(A.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: cid, document: {...doc, content: {area_ha: '2.0'}}, reason: REASON});
  assert.equal(record().state, 'DISPUTED');
  v = await w.verify();
  assert.deepEqual(codes(v), ['STATUS_DIFFERS_FROM_RECORD', 'TERMS_DIFFER:evidenceRootHash']);
  assert.equal(v.findings.find(f => f.code === 'TERMS_DIFFER:evidenceRootHash').detail.token, creditTerms({...record(), evidence_root: market.s.credits.get(cid).history[0].evidence.evidence_root}).evidenceRootHash);
});

test('credit token mirror: retirement follows the registry; an early burn, an altered log and a reorg are found', async () => {
  const w = await world();
  const {cid, id, t, chain, party, relay, record} = w;
  await w.mirror();
  // The holder sets every unit aside on chain. A confirmation before the registry retirement is a finding.
  ok(await t.send(farm, 'requestRetirement', id, 60_000_000n, h(7)));
  ok(await t.send(farm, 'requestRetirement', id, 500_000n, h(7)));
  ok(await t.send(operator, 'confirmRetirement', 2n, h(9)));
  let v = await w.verify();
  assert.deepEqual(codes(v), ['TOKEN_RETIRED_WITHOUT_REGISTRY_RETIREMENT']);
  // The market records the registry retirement; the mirror confirms the remaining request with its history hash.
  party(cid, 'REQUEST_RETIREMENT', {beneficiary_label: 'Synthetic beneficiary'});
  relay.step();
  assert.equal(record().state, 'RETIRED');
  const actions = mirrorActions(record(), await w.read(), {addresses: ADDRESSES, pendingRequests: await pendingRetirements(t)});
  assert.deepEqual(actions.map(a => a.fn), ['confirmRetirement']);
  await w.mirror();
  v = await w.verify();
  assert.deepEqual(codes(v), ['RETIREMENT_REFERENCE_DIFFERS']);          // request 2 was confirmed with an unrelated hash
  assert.equal(v.findings[0].detail.request_no, '2');
  assert.equal((await w.read()).supply, 0n);
  // An altered or incomplete event log no longer matches the contract.
  const events = chain.events({address: t.address});
  const burnIndex = events.findIndex(e => e.event === 'RetirementConfirmed' && e.args.requestNo === 1n);
  const dropped = events.filter((e, i) => i !== burnIndex);
  assert.ok(codes(await w.verify(dropped)).includes('BURN_WITHOUT_RETIREMENT_CONFIRMATION'));
  const altered = events.map(e => e.event === 'TransferSingle' && e.args.from === '0x' + '0'.repeat(40) ? {...e, args: {...e.args, value: e.args.value + 1n}} : e);
  assert.ok(codes(await w.verify(altered)).includes('EVENT_MINT_EXCEEDS_QUANTITY'));
  assert.notEqual(eventLogHash(altered), eventLogHash(events));
  // A reorganisation drops the confirmation: the record is RETIRED and units are outstanding again, unlocked.
  await chain.reorg(1);
  v = await w.verify();
  assert.ok(codes(v).includes('TOKEN_UNITS_OUTSTANDING_AFTER_RETIREMENT'));
  await w.mirror();
  assert.deepEqual(codes(await w.verify()), ['RETIREMENT_REFERENCE_DIFFERS']);
});
