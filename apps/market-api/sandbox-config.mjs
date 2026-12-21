/**
 * Sandbox personas, tenants and seed data. Every seed step goes through the normal
 * command path, so it is authorised, validated, audited and journaled like user actions.
 */
import {readFileSync, existsSync} from 'node:fs';
import {readBundle, readPinsFile} from '../../adapters/naft-core/evidence-bundle.mjs';
import {readNodeDeltaBundle} from '../../adapters/naft-core/node-delta.mjs';
import {hashObject} from '../../packages/shared/canonical.mjs';
import {CHECKS} from '../../packages/participant-trust-engine/trust.mjs';
import {BASE_POLICY} from '../../packages/participant-trust-engine/policy.mjs';
import {createMockProviders} from '../../adapters/verification/mock-providers.mjs';
import {DEFAULT_SANDBOX_FEEDS} from '../../adapters/fx/assumption-fx.mjs';

const root = new URL('../../', import.meta.url);
export const TENANTS = Object.freeze([
  {tenant_id: 'T-FARM', display_name: '合成 みどり生産者組合', kind: 'COOP'},
  {tenant_id: 'T-FOOD', display_name: '合成 あおば食品', kind: 'BUYER'},
  {tenant_id: 'T-TRADE', display_name: '合成 しおかぜ商事', kind: 'BUYER'},
  {tenant_id: 'T-OPS', display_name: 'NaFT Market 運営（サンドボックス）', kind: 'OPERATOR'},
  // P82: one login tenant per synthetic producer, so a producer never shares a tenant (or a wallet view) with the cooperative.
  {tenant_id: 'T-PRD-A', display_name: '合成 生産者 A', kind: 'PRODUCER'},
  {tenant_id: 'T-PRD-B', display_name: '合成 生産者 B', kind: 'PRODUCER'},
  {tenant_id: 'T-PRD-C', display_name: '合成 生産者 C', kind: 'PRODUCER'}
]);
export const USERS = Object.freeze([
  {user_id: 'u-seller-farm', display_name: '出品者：みどり生産者組合', tenant_id: 'T-FARM', roles: ['TRADER', 'SELLER']},
  {user_id: 'u-buyer-food', display_name: '購入者：あおば食品', tenant_id: 'T-FOOD', roles: ['TRADER']},
  {user_id: 'u-buyer-food-checker', display_name: 'あおば食品の承認担当（合成）', tenant_id: 'T-FOOD', roles: ['TRADER']},
  {user_id: 'u-risk-appeal', display_name: '再審査担当（合成）', tenant_id: 'T-OPS', roles: ['RISK_OFFICER']},
  {user_id: 'u-buyer-trade', display_name: '購入者：しおかぜ商事', tenant_id: 'T-TRADE', roles: ['TRADER']},
  {user_id: 'u-risk', display_name: 'リスク管理者', tenant_id: 'T-OPS', roles: ['RISK_OFFICER']},
  {user_id: 'u-admin', display_name: '市場管理者', tenant_id: 'T-OPS', roles: ['MARKET_ADMIN']},
  // Phase IV: read-only auditor (settlements, reconciliation, evidence bundles, audit chain); cannot run any command.
  {user_id: 'u-auditor', display_name: '監査担当（合成・閲覧のみ）', tenant_id: 'T-OPS', roles: ['AUDITOR']},
  // P82: the cooperative's distribution staff (the creator and the approver of a policy must be different people).
  {user_id: 'u-coop-admin', display_name: '組合の分配担当：みどり生産者組合', tenant_id: 'T-FARM', roles: ['COOP_ADMIN']},
  {user_id: 'u-coop-approver', display_name: '組合の承認者：みどり生産者組合', tenant_id: 'T-FARM', roles: ['COOP_ADMIN']},
  {user_id: 'u-producer-a', display_name: '生産者 A（合成）', tenant_id: 'T-PRD-A', roles: ['PRODUCER']},
  {user_id: 'u-producer-b', display_name: '生産者 B（合成）', tenant_id: 'T-PRD-B', roles: ['PRODUCER']},
  {user_id: 'u-producer-c', display_name: '生産者 C（合成）', tenant_id: 'T-PRD-C', roles: ['PRODUCER']}
]);
export const RELAY_ACTOR = Object.freeze({user_id: 'internal:naft-relay', tenant_id: 'INTERNAL', roles: ['INTERNAL_EVENT_SOURCE']});
export const actorOf = id => { const u = USERS.find(x => x.user_id === id); if (!u) throw new Error('UNKNOWN_SANDBOX_USER'); return {user_id: u.user_id, tenant_id: u.tenant_id, roles: u.roles.slice()}; };

export function loadNaftFixtures() {
  const bundle = readBundle(JSON.parse(readFileSync(new URL('fixtures/naft/evidence-bundle.synthetic.json', root), 'utf8')));
  const pins = readPinsFile(JSON.parse(readFileSync(new URL('fixtures/naft/trusted-pins.synthetic.json', root), 'utf8')));
  const receipt = JSON.parse(readFileSync(new URL('examples/naft-bridge-receipt.synthetic.json', root), 'utf8'));
  // BlueCarbon receipt pin: the same independently pinned value used by `npm run demo:connected`.
  pins.push({kind: 'NAFT_BLUECARBON_RECEIPT', package_hash: '98bfce55a7f6cb52540816e63d86135f911e1d1e793ec6a6ca4bc1803a0e36eb', source_repository: 'Takzin1/NaFT_BlueCarbon_MRV_Edition'});
  // P83: node-level change scenarios from the same pinned NaFT commit; their successor pins are added once each.
  const nodeDelta = readNodeDeltaBundle(JSON.parse(readFileSync(new URL('fixtures/naft/node-delta-bundle.synthetic.json', root), 'utf8')));
  const seen = new Set(pins.map(p => p.package_hash));
  for (const p of readPinsFile(JSON.parse(readFileSync(new URL('fixtures/naft/node-delta-pins.synthetic.json', root), 'utf8')))) if (!seen.has(p.package_hash)) { seen.add(p.package_hash); pins.push(p); }
  return {bundle, pins, receipt, nodeDelta};
}

/**
 * P84: measured A–D comparison summary (reports/continuum/summary.json, written by
 * scripts/research/summarize-continuum.mjs). Read-only research data for the Research Console;
 * null when the file is absent. The market never acts on it.
 */
/** Synthetic carbon activities and their synthetic documents (fixtures/carbon), offered to the sandbox seller to submit. */
export function loadCarbonActivities() {
  const activities = JSON.parse(readFileSync(new URL('fixtures/carbon/activities.synthetic.json', root), 'utf8')).activities;
  const evidence = JSON.parse(readFileSync(new URL('fixtures/carbon/evidence.synthetic.json', root), 'utf8')).evidence;
  return activities.map(a => ({activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring},
    documents: evidence.filter(d => d.activity_id === a.activity_id)}));
}

export function loadResearchSummary() {
  const url = new URL('reports/continuum/summary.json', root);
  return existsSync(url) ? JSON.parse(readFileSync(url, 'utf8')) : null;
}

let counter = 0;
const key = prefix => prefix + '-' + String(++counter).padStart(8, '0') + '-' + Date.now().toString(36);

/** `level`: 'base' = pins, feeds, funds; 'demo' = base + imported evidence, registered assets and listings. */
export function seedSandbox(service, {level = 'demo', fixtures = loadNaftFixtures(), keyPrefix = 'seed'} = {}) {
  const admin = actorOf('u-admin'), seller = actorOf('u-seller-farm');
  const ex = (actor, type, payload) => service.execute(actor, {type, payload, idempotency_key: key(keyPrefix)});
  ex(admin, 'PIN_EVIDENCE', {pins: fixtures.pins});
  ex(admin, 'SET_FX', DEFAULT_SANDBOX_FEEDS.fx);
  for (const peg of DEFAULT_SANDBOX_FEEDS.pegs) ex(admin, 'SET_PEG', peg);
  for (const tenant of ['T-FOOD', 'T-TRADE', 'T-FARM']) {
    ex(admin, 'MINT_SIM_FUNDS', {tenant_id: tenant, currency: 'SIM-USDC', amount: '20000'});
    ex(admin, 'MINT_SIM_FUNDS', {tenant_id: tenant, currency: 'SIM-JPYC', amount: '3000000'});
  }
  if (level === 'base') return {assets: []};
  const {bundle, receipt} = fixtures, assets = [];
  for (const p of bundle.packages.slice(0, 4)) ex(seller, 'IMPORT_EVIDENCE', {kind: 'NAFT_COMPILER_PACKAGE', envelope: p.envelope, source_repository: bundle.source_repository, source_commit: bundle.source_commit});
  ex(seller, 'IMPORT_EVIDENCE', {kind: 'NAFT_BLUECARBON_RECEIPT', receipt});
  const lots = [
    {category: 'RICE_METHANE', title: '合成 水田メタン削減ロット A（中干し延長・合成）', quantity: '120', divisible: true, region: '合成 北部平野', serial: 'SYN-RM-2026-0001', price: '14.20', ref: '2100'},
    {category: 'RICE_METHANE', title: '合成 水田メタン削減ロット B（シリアル単位・分割不可）', quantity: '40', divisible: false, region: '合成 東部盆地', serial: 'SYN-RM-2026-0002', price: '56.00', ref: '8400'},
    {category: 'SOIL_CARBON', title: '合成 土壌炭素ロット C', quantity: '75.5', divisible: true, region: '合成 南部台地', serial: 'SYN-SC-2026-0003', price: '18.75', quantity_decimals: 1, ref: '2800'},
    {category: 'AGRI_CARBON', title: '合成 農業由来カーボンロット D', quantity: '60', divisible: true, region: '合成 西部丘陵', serial: 'SYN-AC-2026-0004', price: '11.40', ref: '1700'}
  ];
  lots.forEach((lot, i) => {
    const p = bundle.packages[i];
    assets.push(ex(seller, 'REGISTER_ASSET', {category: lot.category, title: lot.title, quantity: lot.quantity, quantity_decimals: lot.quantity_decimals || 0, unit: 'tCO2e', country: 'JP', region: lot.region,
      vintage: 2026, project_id: 'PRJ-SYN-2026-01', registry_serial: lot.serial, divisible: lot.divisible, reference_price_jpy: lot.ref,
      evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: p.envelope.package_hash, research_claim_id: p.claim_id}}).asset);
  });
  assets.push(ex(seller, 'REGISTER_ASSET', {category: 'BLUE_CARBON', title: '合成 ブルーカーボンロット E（藻場・合成）', quantity: '25', quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: '合成 内湾',
    vintage: 2025, project_id: 'PRJ-SYN-2025-BC', registry_serial: 'SYN-BC-2025-0005', divisible: true, reference_price_jpy: '3000',
    evidence: {kind: 'NAFT_BLUECARBON_RECEIPT', package_hash: receipt.receipt_hash, research_claim_id: receipt.claims[0].claim_id}}).asset);
  // Listings: sell orders in both settlement currencies.
  ex(seller, 'PLACE_ORDER', {asset_id: assets[0].asset_id, side: 'SELL', currency: 'SIM-USDC', price: lots[0].price, quantity: '60'});
  ex(seller, 'PLACE_ORDER', {asset_id: assets[1].asset_id, side: 'SELL', currency: 'SIM-USDC', price: lots[1].price, quantity: '40'});
  ex(seller, 'PLACE_ORDER', {asset_id: assets[2].asset_id, side: 'SELL', currency: 'SIM-JPYC', price: '2800', quantity: '30.5'});
  ex(seller, 'PLACE_ORDER', {asset_id: assets[3].asset_id, side: 'SELL', currency: 'SIM-USDC', price: lots[3].price, quantity: '60'});
  ex(seller, 'PLACE_ORDER', {asset_id: assets[4].asset_id, side: 'SELL', currency: 'SIM-JPYC', price: '3100', quantity: '25'});
  return {assets};
}

/** Seed synthetic personas through the same review and authority commands used by the API. */
export async function seedInstitutionalSandbox(market, {approvalCounts = {}} = {}) {
  const admin = actorOf('u-admin'), reviewer = actorOf('u-risk'), providers = createMockProviders();
  const source = {...RELAY_ACTOR, user_id: 'internal:verification-mock'};
  const at = market.clock();
  let serial = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'institutional-seed-' + ++serial}, {at});
  ex(admin, 'PUBLISH_INSTITUTIONAL_POLICY', {rules: BASE_POLICY, effective_at_ms: at});
  for (const tenant of ['T-FARM', 'T-FOOD', 'T-TRADE']) {
    const organization_id = 'SYN-ORG-' + tenant;
    ex(admin, 'REGISTER_ORGANIZATION', {organization_id, tenant_id: tenant, approval_count: approvalCounts[tenant] ?? 0, quantity_limit_atoms: '100000'});
    for (const user of USERS.filter(u => u.tenant_id === tenant)) {
      const participant_id = 'SYN-P-' + user.user_id.toUpperCase();
      ex(admin, 'REGISTER_PARTICIPANT', {participant_id, organization_id, user_id: user.user_id});
      ex(admin, 'SET_PARTICIPANT_AUTHORITY', {participant_id, role: 'BOTH', permissions: ['TRADE', 'ISSUE', 'RETIRE', 'PAYOUT'],
        expires_at_ms: at + 7 * 86400000, reason: 'SYNTHETIC_SCENARIO'});
      const {generation} = ex(reviewer, 'START_PARTICIPANT_REVIEW', {participant_id, reason: 'SYNTHETIC_SCENARIO'});
      for (const check of CHECKS) {
        const body = await providers[check].verify({participant_id, generation, sequence: 1, scenario: 'CLEAR'}, {signal: new AbortController().signal, now: at});
        ex(source, 'INGEST_VERIFICATION_EVENT', {body});
      }
      ex(reviewer, 'DECIDE_PARTICIPANT', {participant_id, action: 'VERIFY', reason: 'SYNTHETIC_SCENARIO',
        risk_classification: 'LOW', evidence_reference: hashObject(['synthetic-seed', participant_id])});
    }
  }
}
