// The eight buyer decision scenarios (PROJECT VERITAS, Gate F). Each one builds its own synthetic market through
// MarketService.execute, has the buyer verify the signed package with Buyer Verification v3 against material gathered
// outside the market API, and turns the report into decision support. The scenarios are made up: no real credit,
// registry, verifier, buyer or seller is involved, and no result here is an observation of a real market.
import {verifyCreditPackageV3} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';
import {scenarioWorld, scenarioKey, ACTORS, DOCS} from './scenario-world.mjs';
import {decisionSupport, scenarioSet} from './decision-support.mjs';

const FOREST = 'ACT-FOREST-F1', FOREST_ASSET = 'AST-000004';

/** Runs one step and records what the market answered. A refused step is part of the scenario, not an error. */
function stepper() {
  const timeline = [];
  const step = (name, fn) => {
    try { const r = fn(); timeline.push({step: name, outcome: 'APPLIED', ...(r && typeof r === 'object' && r.status ? {status: r.status} : {})}); return r; }
    catch (e) { if (!e.code) throw e; timeline.push({step: name, outcome: 'REFUSED', code: e.code}); return null; }
  };
  return {timeline, step};
}
const marketView = (w, cid) => {
  const r = w.market.s.credits.get(cid), asset = r.asset_link ? w.market.s.assets.get(r.asset_link.asset_id) : null;
  return {state: r.state, revision: r.revision, holder_tenant: r.holder_tenant, dispute_code: r.dispute ? r.dispute.code : null,
    registry_issued_quantity: r.registry ? r.registry.issued_quantity : null, asset_id: asset ? asset.asset_id : null, asset_market_status: asset ? asset.market_status : null,
    open_findings: w.market.openFindings(cid).map(f => f.code)};
};
// Set while buildScenarios runs with a capture callback: tests reach the signed packages and contexts through it.
let capture = null;
const item = (w, cid, label, {pkg = w.pkg(cid), ctx = w.context(cid)} = {}) => {
  const report = verifyCreditPackageV3(pkg, ctx);
  if (capture) capture({label, pkg, ctx, report});
  return decisionSupport(report, {label, assurance: w.market.creditAssurance(cid, ACTORS.risk), market: marketView(w, cid)});
};
/** A forest credit: verified, issued at 60, reconciled, listed on AST-000004, 5 units bought by a buyer. */
const tradedForest = w => {
  const cid = w.submit(FOREST);
  w.toVerified(cid);
  w.issue(cid, '60');
  w.list(cid, FOREST_ASSET);
  w.ex(ACTORS.buyer, 'PLACE_ORDER', {asset_id: FOREST_ASSET, side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '5'});
  return cid;
};
const corrected = (doc, note) => ({...doc, content: {...doc.content, correction_note: note}});

export const SCENARIOS = Object.freeze([
  {scenario_id: 'S1_NORMAL', description: 'A listed forest credit with every piece of material gathered outside the market API.',
    async build() {
      const w = await scenarioWorld('s1'), {timeline, step} = stepper();
      const cid = step('LIST_AND_TRADE', () => tradedForest(w));
      // The same package before the buyer gathered anything outside the market API: unknown, not failed.
      const bare = w.context(cid, {registryStatement: null, originals: null, originalsChannel: null, verificationStatement: null, statementChannel: null});
      return {timeline, items: [item(w, cid, 'LISTED_FOREST_CREDIT'), item(w, cid, 'SAME_PACKAGE_BEFORE_THE_BUYER_GATHERED_MATERIAL', {ctx: bare})]};
    }},
  {scenario_id: 'S2_PARTIAL_HOLD_AFTER_EVIDENCE_CORRECTION', description: 'Two listed credits. A document of one is corrected after verification; only that credit and its asset are held.',
    async build() {
      const w = await scenarioWorld('s2'), {timeline, step} = stepper();
      const forest = tradedForest(w);
      w.clock.now += 60e3;
      const renew = w.submit('ACT-RENEW-R1');
      w.toVerified(renew);
      w.issue(renew, '120');
      w.list(renew, 'AST-000001');
      const doc = DOCS.filter(d => d.activity_id === 'ACT-RENEW-R1')[0];
      w.clock.now += 60e3;
      step('CORRECT_EVIDENCE_AFTER_VERIFICATION', () => w.correct(renew, corrected(doc, 'synthetic correction after verification')));
      return {timeline, items: [item(w, forest, 'UNAFFECTED_FOREST_CREDIT'), item(w, renew, 'CORRECTED_RENEWABLE_CREDIT')]};
    }},
  {scenario_id: 'S3_METHODOLOGY_REVISION', description: 'An issued rice credit (not listed) whose methodology has a newer version: the package is stale, not failed.',
    async build() {
      const w = await scenarioWorld('s3'), {timeline, step} = stepper();
      const cid = w.submit('ACT-RICE-A1');
      w.toVerified(cid);
      // At or below the research estimate (2.565), so no review flag for a declared quantity above it.
      step('ISSUE', () => { w.issue(cid, '2.5'); return {status: w.market.s.credits.get(cid).state}; });
      return {timeline, items: [item(w, cid, 'RICE_CREDIT_ON_OLDER_METHODOLOGY_VERSION')]};
    }},
  {scenario_id: 'S4_REGISTRY_MISMATCH', description: 'The registry entry changes on the registry side (quantity 60 to 59); the market reconciles and holds the credit.',
    async build() {
      const w = await scenarioWorld('s4'), {timeline, step} = stepper();
      const cid = tradedForest(w), ref = w.market.s.credits.get(cid).registry.registry_reference;
      w.clock.now += 3600e3;
      w.mock.alterEntry(ref, {quantity: '59'});
      step('RECONCILE_CREDIT_REGISTRY', () => { w.state.reconciledAt = w.reconcile(); return {status: 'RECONCILED'}; });
      return {timeline, items: [item(w, cid, 'FOREST_CREDIT_WITH_REGISTRY_QUANTITY_DIFFERENCE')]};
    }},
  {scenario_id: 'S5_SUSPECTED_DOUBLE_TRANSFER', description: 'While units are sold on the market, the registry shows the whole entry held by another party. Staff record a suspected double transfer.',
    async build() {
      const w = await scenarioWorld('s5'), {timeline, step} = stepper();
      const cid = tradedForest(w), ref = w.market.s.credits.get(cid).registry.registry_reference;
      w.clock.now += 3600e3;
      w.mock.alterEntry(ref, {holder_tenant: ACTORS.buyer2.tenant_id});
      step('DISPUTE_DOUBLE_TRANSFER_SUSPECTED', () => w.staff(cid, 'DISPUTE', {dispute_code: 'DOUBLE_TRANSFER_SUSPECTED'}));
      step('RECONCILE_CREDIT_REGISTRY', () => { w.state.reconciledAt = w.reconcile(); return {status: 'RECONCILED'}; });
      return {timeline, items: [item(w, cid, 'FOREST_CREDIT_HELD_BY_ANOTHER_PARTY_AT_THE_REGISTRY')]};
    }},
  {scenario_id: 'S6_KEY_REVOCATION', description: 'The package-signing key is revoked after a suspected exposure. A package signed before fails; one signed with a new certified key passes.',
    async build() {
      const w = await scenarioWorld('s6'), {timeline, step} = stepper();
      const cid = tradedForest(w), before = w.pkg(cid);
      w.clock.now += 600e3;
      step('REVOKE_SIGNING_KEY', () => w.ex(ACTORS.risk, 'REVOKE_SIGNING_KEY', {key_id: w.packageKeyId, reason: 'suspected key exposure in the research sandbox'}));
      const next = scenarioKey('s6|package-2');
      step('REGISTER_CERTIFIED_SIGNING_KEY', () => w.register(next));
      w.clock.now += 1000;
      return {timeline, items: [item(w, cid, 'PACKAGE_SIGNED_BEFORE_REVOCATION', {pkg: before}), item(w, cid, 'PACKAGE_SIGNED_WITH_NEW_KEY', {pkg: w.pkg(cid, {key: next})})]};
    }},
  {scenario_id: 'S7_STALE_APPROVAL_RESUME', description: 'A held credit is proposed for restoration; the record changes before the second approval, so the market refuses the stale approval.',
    async build() {
      const w = await scenarioWorld('s7'), {timeline, step} = stepper();
      const cid = tradedForest(w), doc = DOCS.filter(d => d.activity_id === FOREST)[0];
      step('CORRECT_EVIDENCE_AFTER_VERIFICATION', () => w.correct(cid, corrected(doc, 'first synthetic correction')));
      step('REFRESH_VERIFICATION', () => w.staff(cid, 'REFRESH_VERIFICATION', {statement_sha256: w.statementSha, attested_result_hash: w.resultHash(cid)}));
      step('PROPOSE_RESTORE', () => w.staff(cid, 'RESTORE', undefined, ACTORS.risk));
      step('CORRECT_EVIDENCE_AGAIN', () => w.correct(cid, corrected(doc, 'second synthetic correction')));
      step('APPROVE_RESTORE', () => w.staff(cid, 'RESTORE', undefined, ACTORS.admin));
      return {timeline, items: [item(w, cid, 'HELD_FOREST_CREDIT_AFTER_STALE_APPROVAL')]};
    }},
  {scenario_id: 'S8_RETIRED_RELISTING', description: 'A credit retired at the registry is offered for listing again; the market refuses and the record is never purchasable.',
    async build() {
      const w = await scenarioWorld('s8'), {timeline, step} = stepper();
      const cid = w.submit(FOREST);
      w.toVerified(cid);
      w.issue(cid, '60');
      step('REQUEST_RETIREMENT', () => w.party(cid, 'REQUEST_RETIREMENT', {beneficiary_label: 'Synthetic beneficiary for the research sandbox'}));
      w.relay.step();
      w.state.reconciledAt = w.reconcile();
      step('LIST_AFTER_RETIREMENT', () => w.list(cid, FOREST_ASSET));
      return {timeline, items: [item(w, cid, 'RETIRED_FOREST_CREDIT')]};
    }},
]);

/** Builds every scenario. Deterministic: a fixed simulated clock and keys derived from public labels. */
export async function buildScenarios({onItem = null} = {}) {
  const out = [];
  capture = onItem;
  try {
    for (const s of SCENARIOS) { const r = await s.build(); out.push({scenario_id: s.scenario_id, description: s.description, data_origin: 'synthetic', timeline: r.timeline, items: r.items}); }
  } finally { capture = null; }
  return scenarioSet(out);
}
