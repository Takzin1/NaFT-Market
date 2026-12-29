#!/usr/bin/env node
// Environmental value screens in a real browser: the seller registers a synthetic activity and moves it to the registry,
// the risk officer verifies it in the page (the statement hash is computed in the browser), the operator has the mock registry
// answer and reconciles, the seller links a market asset, and the detail page traces evidence → methodology → calculation →
// verification → registry → market. The eleven tabs, the methodology registry, the simulator, the rights model, the laboratory
// and the auditor's read-only audit trail are checked against the API.
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, seedInstitutionalSandbox, seedSandbox, loadNaftFixtures} from '../../apps/market-api/sandbox-config.mjs';
import {verifyCreditPackage} from '../../tools/credit-verifier/verify-credit-package.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('playwright')); } catch { console.log('E2E SKIPPED: playwright is not installed'); process.exit(2); }

const market = new MarketService({tenants: TENANTS, journal: new MemoryJournal(), config: {institutional: true}});
await seedInstitutionalSandbox(market);
const fixtures = loadNaftFixtures();
seedSandbox(market, {fixtures});
const app = createMarketApp({market, bundle: fixtures.bundle, internalSecret: randomBytes(32).toString('hex')});
await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + app.server.address().port + '/';
const apiGet = path => fetch(base + 'api/v1' + path).then(r => r.json());
const TABS = ['概要', 'クレジット', '証憑', '方法論', '検証', '板の模擬', '保有', '権利の状態', '監査の記録', '研究室', '買い手の判断材料'];
const REASON = '合成のサンドボックスでの判断として記録します。';
let browser, passed = 0;
const step = text => console.log('  ok', ++passed, text);
try {
  browser = await chromium.launch();
  const context = await browser.newContext({viewport: {width: 1280, height: 900}, acceptDownloads: true});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const toast = async pattern => {
    await page.waitForFunction(source => new RegExp(source).test(document.querySelector('#toast.show')?.textContent || ''), pattern.source);
    return page.locator('#toast').textContent();
  };
  const as = async user => {
    await page.selectOption('#persona', user);
    await toast(/サンドボックスに入りました/);
    await page.locator('#persona:enabled').waitFor();
  };
  const go = async (route, ready) => {
    await page.evaluate(hash => { location.hash = hash; }, '#/' + route);
    await page.getByRole('heading', {name: '環境価値', exact: true}).first().waitFor();
    if (ready) await page.locator(ready).first().waitFor();
  };
  const badgeOf = async selector => (await page.locator(selector + ' .badge').first().textContent()).trim();

  // 0. Before login: the tabs, the demo label, the public overview, the methodology registry, the rights model and the simulator.
  await page.goto(base + '#/carbon');
  await page.locator('[data-testid="carbon-overview"]').waitFor();
  assert.match(await page.locator('[data-testid="carbon-demo-label"]').textContent(), /J-クレジットとして発行したものでもありません/);
  assert.deepEqual(await page.locator('[data-testid="carbon-views"] a').allTextContents(), TABS);
  assert.equal(await page.locator('nav.nav a[data-nav="carbon"]').getAttribute('aria-current'), 'page');
  const {methodologies} = await apiGet('/methodologies');
  assert.equal(await page.locator('[data-stat="methodologies"]').textContent(), String(methodologies.length));
  await go('carbon/methodologies/NFTM-RES-RICE-WM', '[data-testid="methodology-version"]');
  assert.equal(await page.locator('[data-testid="methodology-list"] tbody tr').count(), methodologies.length);
  assert.equal(await page.locator('[data-testid="methodology-version"]').count(), 2);
  assert.ok(await page.locator('[data-testid="methodology-version"][data-version="1"] tr[data-parameter="ef_baseline"]').count() === 1);
  assert.match(await page.locator('[data-testid="methodology-change"]').first().textContent(), /min_drainage_days/);
  await go('carbon/rights', '[data-testid="rights-transitions"]');
  assert.equal(await page.locator('[data-testid="rights-states"] tr[data-state]').count(), 12);
  assert.match(await page.locator('[data-testid="rights-transitions"] tr[data-transition="RESTORE"]').textContent(), /2/);
  await go('carbon/simulator?seed=7&ticks=200&quality=80&compare=1', '[data-testid="simulation-compare"]');
  const sim = await apiGet('/research/market-simulation?seed=7&ticks=200&quality=80&compare=1');
  assert.equal(await page.locator('[data-testid="simulation-result"]').getAttribute('data-run'), sim.simulation.run_id);
  assert.equal(await page.locator('[data-testid="simulation-result"] [data-trades]').getAttribute('data-trades'), String(sim.simulation.lots[0].trades));
  assert.match(await page.locator('[data-testid="simulation-label"]').textContent(), /模擬の価格/);
  assert.equal(await page.locator('[data-testid="simulation-compare"] tr[data-quality]').count(), 3);
  await go('carbon/credits');
  assert.match(await page.locator('#view').textContent(), /クレジットの表示には上部の「利用者」から/);
  step('before login: eleven tabs, the demo label, the methodology registry, the 12-state model and the simulator; private tabs ask for a login');

  // 1. The seller registers a synthetic activity, quantifies it and asks for verification.
  await as('u-seller-farm');
  await go('carbon/credits', '[data-testid="submit-activity"]');
  await page.locator('[data-testid="activity-select"]').selectOption('ACT-RICE-A1');
  await page.locator('[data-testid="submit-activity"] button').click();
  const id = (await toast(/活動を登録しました/)).match(/CRL-[0-9]{6}/)[0];
  await go('carbon/credits/' + id, '[data-testid="credit-detail"]');
  assert.equal(await badgeOf('[data-testid="credit-detail"] h2'), '証憑を登録済み');
  await page.locator('[data-action="quantify"]').click();
  await toast(/算定しました/);
  await page.locator('[data-action="request-verification"]').click();
  await toast(/検証を依頼しました/);
  await page.locator('[data-testid="credit-detail"]').waitFor();
  assert.equal(await badgeOf('[data-testid="credit-detail"] h2'), '検証待ち');
  step('the seller registers ' + id + ', quantifies it and requests verification from the detail page');

  // 2. The risk officer verifies it; the browser computes the statement hash and attests the current result.
  await as('u-risk');
  await go('carbon/credits/' + id, '[data-testid="verify-credit"]');
  const current = await page.locator('[data-current-result]').getAttribute('data-current-result');
  await page.locator('[data-testid="verify-statement"]').fill('合成の検証の記述：証憑の SHA-256 と入力の対応、方法論の版を確認した。');
  await page.locator('[data-testid="verify-reason"]').fill(REASON);
  await page.locator('[data-testid="verify-credit"] button[type="submit"]').click();
  await toast(/検証を記録しました/);
  await page.locator('[data-testid="credit-detail"]').waitFor();
  assert.equal(await badgeOf('[data-testid="credit-detail"] h2'), '検証済み');
  const recorded = (await (await fetch(base + 'api/v1/market/credits')).json()).credits.find(c => c.credit_id === id);
  assert.equal(recorded.verification.attested_result_hash, current);
  assert.match(recorded.verification.statement_sha256, /^[0-9a-f]{64}$/);
  step('the risk officer verifies it in the page; the attested hash equals the current result');

  // 3. The seller declares a quantity and requests issuance; the operator has the mock registry answer and reconciles.
  await as('u-seller-farm');
  await go('carbon/credits/' + id, '[data-testid="request-issuance"]');
  await page.locator('[data-testid="requested-quantity"]').fill('60');
  await page.locator('[data-testid="request-issuance"] button').click();
  await toast(/発行を依頼しました/);
  await as('u-admin');
  await go('carbon/audit', '[data-action="mock-step"]');
  await page.locator('[data-action="mock-step"]').click();
  await toast(/模擬の登録簿が応答しました/);
  await page.locator('[data-action="reconcile"]').click();
  await toast(/照合しました/);
  await page.locator('[data-testid="registry-reconciliations"]').waitFor();
  assert.equal(await page.locator('[data-testid="registry-reconciliations"] tbody tr').count(), 1);
  step('the operator has the mock registry confirm the issuance and reconciles from the audit trail');

  // 4. The seller links a market asset; the trace chain shows every step in order with the recorded values.
  await as('u-seller-farm');
  await go('carbon/credits/' + id, '[data-testid="list-credit"]');
  const options = await page.locator('[data-testid="asset-select"] option').evaluateAll(list => list.map(o => o.value));
  assert.ok(options.includes('AST-000004'), options.join(','));
  await page.locator('[data-testid="asset-select"]').selectOption('AST-000004');
  await page.locator('[data-testid="list-credit"] button').click();
  await toast(/紐付けました/);
  await page.locator('[data-testid="trace-chain"]').waitFor();
  assert.equal(await badgeOf('[data-testid="credit-detail"] h2'), '出品に紐付け済み');
  const steps = await page.locator('[data-testid="trace-chain"] > li').evaluateAll(list => list.map(li => li.dataset.step));
  assert.deepEqual(steps, ['evidence', 'activity', 'methodology', 'calculation', 'result', 'verification', 'registry', 'market']);
  const token = await page.evaluate(() => sessionStorage.getItem('nftm-token'));
  const detail = (await (await fetch(base + 'api/v1/credits/' + id, {headers: {authorization: 'Bearer ' + token}})).json()).credit;
  assert.equal(await page.locator('[data-evidence-root]').getAttribute('data-evidence-root'), detail.evidence_root);
  assert.equal(await page.locator('[data-step="evidence"] tr[data-evidence]').count(), detail.evidence.length);
  assert.match(await page.locator('[data-step="activity"] tr[data-input="area_ha"]').textContent(), /EVD-RICE-A1-F/);
  assert.equal(await page.locator('[data-step="methodology"] tr[data-parameter]').count(), detail.lineage.result.dependencies.parameters.length);
  assert.equal(await page.locator('[data-step="calculation"] tr[data-formula]').count(), detail.lineage.result.trace.length);
  assert.match(await page.locator('[data-step="calculation"] tr[data-formula="baseline_ch4_t"]').textContent(), /area_ha × monitoring_days × ef_baseline/);
  assert.equal(await page.locator('[data-step="result"] [data-quantity]').getAttribute('data-quantity'), detail.quantification.quantity);
  assert.equal(await page.locator('[data-step="result"] [data-result-hash]').getAttribute('data-result-hash'), detail.quantification.result_hash);
  assert.match(await page.locator('[data-step="verification"]').textContent(), /現在の結果と一致/);
  assert.match(await page.locator('[data-step="registry"]').textContent(), /MCR-REF-/);
  assert.match(await page.locator('[data-step="market"]').textContent(), /AST-000004/);
  assert.match(await page.locator('[data-testid="rights-note"]').textContent(), /権利は移りません/);
  assert.equal(await page.locator('[data-testid="credit-history"] tbody tr').count(), detail.history.length);
  step('the detail traces evidence → activity → methodology → calculation → result → verification → registry → market with the recorded values');

  // 5. The verification package downloads from the page and passes the offline verifier with the served key.
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-action="download-package"]').click()]);
  const pkg = JSON.parse(await (await download.createReadStream()).toArray().then(chunks => Buffer.concat(chunks).toString('utf8')));
  const {keys} = await apiGet('/credit-package-keys');
  assert.equal(await page.locator('[data-testid="credit-package"] [data-key-id]').first().getAttribute('data-key-id'), Object.keys(keys)[0]);
  const verdict = verifyCreditPackage(pkg, {trustedKeys: keys});
  assert.deepEqual(verdict.checks.filter(c => c.status === 'FAIL'), []);
  assert.equal(pkg.sections.credit.credit_id, id);
  // Two expected warnings: a newer methodology version exists, and the declared 60 is above the research estimate.
  assert.equal(verdict.verdict, 'PASS_WITH_WARNINGS');
  assert.deepEqual(verdict.checks.filter(c => c.status === 'WARN').map(c => c.check + ':' + c.detail.code), ['METHODOLOGY_VERSION:NEWER_METHODOLOGY_VERSION_KNOWN', 'REGISTRY:DECLARED_ABOVE_RESEARCH_ESTIMATE']);
  step('the downloaded verification package passes the offline verifier with the two expected warnings (newer methodology version, declared above the estimate)');

  // 6. Evidence inspector, verification dashboard, portfolio and laboratory for the seller.
  await go('carbon/evidence/' + id, '[data-testid="evidence-inspector"]');
  assert.equal(await page.locator('[data-testid="evidence-documents"] tbody tr').count(), detail.evidence.length);
  assert.match(await page.locator('[data-testid="evidence-inspector"]').textContent(), /異常なし/);
  await go('carbon/verification', '[data-testid="verification-table"]');
  assert.match(await page.locator('[data-testid="verification-table"] tr[data-credit="' + id + '"]').textContent(), /現在の結果と一致/);
  await go('carbon/portfolio', '[data-testid="held-credits"]');
  assert.equal(await page.locator('[data-testid="held-credits"] tr[data-credit="' + id + '"]').count(), 1);
  assert.match(await page.locator('[data-testid="market-units"] tr[data-asset="AST-000004"]').textContent(), new RegExp(id));
  await go('carbon/lab/' + id, '[data-testid="methodology-impact"]');
  assert.equal(await page.locator('[data-testid="methodology-impact"] tr[data-used="yes"]').count(), 1);
  assert.equal(await page.locator('[data-testid="valuation"] [data-market-price]').getAttribute('data-market-price'), 'MISSING');
  assert.ok(await page.locator('[data-testid="dag-summary"] tbody tr').count() >= 10);
  await go('carbon/rights/' + id, '[data-testid="rights-timeline"]');
  assert.equal(await page.locator('[data-testid="rights-history"] tbody tr').count(), detail.history.length);
  step('evidence inspector, verification dashboard, portfolio, laboratory and the rights timeline agree with the API');

  // 7. The auditor reads the audit trail and the detail without any control that changes state; another tenant sees nothing.
  await as('u-auditor');
  await go('carbon/audit', '[data-testid="audit-history"]');
  assert.equal(await page.locator('[data-action="mock-step"], [data-action="reconcile"]').count(), 0);
  assert.ok(await page.locator('[data-testid="audit-history"] tbody tr').count() >= detail.history.length);
  await go('carbon/credits/' + id, '[data-testid="trace-chain"]');
  assert.equal(await page.locator('[data-testid="credit-staff-actions"], [data-action="quantify"], [data-testid="list-credit"]').count(), 0);
  await as('u-buyer-trade');
  await go('carbon/credits', '[data-testid="carbon-credits"], .empty');
  assert.equal(await page.locator('tr[data-credit="' + id + '"]').count(), 0);
  await go('carbon/audit');
  assert.match(await page.locator('#view').textContent(), /監査担当が使う画面です/);
  step('the auditor reads the audit trail and the trace with no state-changing control; another tenant sees no record');

  // 8. A narrow screen has no horizontal scroll on the detail page.
  await as('u-seller-farm');
  await page.setViewportSize({width: 390, height: 844});
  await go('carbon/credits/' + id, '[data-testid="trace-chain"]');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, 'horizontal overflow ' + overflow + 'px');
  step('the detail page fits a 390 px screen');

  assert.deepEqual(errors, []);
  step('no page errors');
  console.log('carbon-web e2e: ' + passed + ' passed');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => app.server.close(resolve));
}
