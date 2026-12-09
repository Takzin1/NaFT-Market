#!/usr/bin/env node
// Phase IV settlement center in a real browser: a trader proposes and accepts, the operator executes and plays the mock provider,
// two different approvers resolve a timeout, and the auditor reads everything without any control that changes state.
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, seedInstitutionalSandbox, seedSandbox, loadNaftFixtures} from '../../apps/market-api/sandbox-config.mjs';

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
  const go = async route => {
    await page.evaluate(hash => { location.hash = hash; }, '#/' + route);
    await page.getByRole('heading', {name: '決済センター', exact: true}).first().waitFor();
    await page.locator('[data-testid="settlement-role"]').waitFor();
  };
  const row = id => page.locator('tr[data-dvp="' + id + '"]');
  const statusText = async id => (await row(id).locator('.badge').first().textContent()).trim();
  const propose = async () => {
    await go('settlement/pending');
    const form = page.locator('[data-testid="dvp-propose"]');
    await form.locator('select[name="asset_id"]').selectOption('AST-000001');
    await form.locator('input[name="quantity"]').fill('1');
    await form.locator('select[name="buyer_tenant"]').selectOption('T-FOOD');
    await form.locator('select[name="currency"]').selectOption('SIM-USDC');
    await form.locator('input[name="price"]').fill('14.2');
    await form.locator('select[name="method"]').selectOption('ESCROW');
    await form.getByRole('button', {name: '決済を提案する'}).click();
    const text = await toast(/決済を提案しました/);
    return text.match(/DVP-[0-9]+/)[0];
  };

  await page.goto(base + '#/settlement');
  await page.getByRole('heading', {name: '決済センター', exact: true}).waitFor();
  assert.match(await page.locator('[data-testid="settlement-demo-label"]').textContent(), /デモ用の表示です/);
  const views = await page.locator('[data-testid="settlement-views"] a').allTextContents();
  assert.deepEqual(views, ['決済の概要', '板情報', '見積依頼', 'ポートフォリオ', 'ウォレット', '処理中', '履歴', '参加資格の審査', '照合センター', '証跡エクスプローラー']);
  step('the settlement center lists the ten views and carries the demo label before login');

  // 1. Trader proposes, buyer accepts, operator executes and the mock provider finalises.
  await as('u-seller-farm');
  const first = await propose();
  assert.equal(await statusText(first), '買い手の承諾待ち');
  assert.equal(await row(first).locator('[data-action="accept"]').count(), 0);
  step('the seller proposes a settlement; only the buyer can accept it');
  await as('u-buyer-food');
  await go('settlement/pending');
  await row(first).locator('[data-action="accept"]').click();
  await toast(/承諾しました/);
  assert.equal(await statusText(first), '条件を確認済み（実行待ち）');
  assert.equal(await row(first).locator('[data-action="execute"]').count(), 0);
  step('the buyer accepts; the conditions are verified; a trader has no execute control');
  await as('u-admin');
  await go('settlement/pending');
  await row(first).locator('[data-action="execute"]').click();
  await toast(/実行しました/);
  assert.equal(await statusText(first), '実行中');
  await row(first).locator('select[name="scenario"]').selectOption('FINALIZE');
  await row(first).locator('[data-action="provider-step"]').click();
  await toast(/模擬の応答を処理しました/);
  assert.equal(await row(first).count(), 0);
  await go('settlement/history');
  assert.equal(await statusText(first), '決済済み（模擬）');
  assert.match(await row(first).textContent(), /mock-escrow-agent/);
  step('the operator executes once and the mock escrow finalises: the settlement moves to the history as settled');

  // 2. A timeout goes to review, never to failure; two different approvers decide it.
  await as('u-seller-farm');
  const second = await propose();
  await as('u-buyer-food');
  await go('settlement/pending');
  await row(second).locator('[data-action="accept"]').click();
  await toast(/承諾しました/);
  await as('u-admin');
  await go('settlement/pending');
  await row(second).locator('[data-action="execute"]').click();
  await toast(/実行しました/);
  await row(second).locator('select[name="scenario"]').selectOption('TIMEOUT');
  await row(second).locator('[data-action="provider-step"]').click();
  await toast(/模擬の応答を処理しました/);
  assert.equal(await statusText(second), '照合が必要（人の判断待ち）');
  step('a provider timeout moves the settlement to review (not to failure)');
  await as('u-risk');
  await go('settlement/reconciliation');
  const exception = page.locator('tr[data-exception]').filter({has: page.locator('a', {hasText: second})}).first();
  const exceptionId = await exception.getAttribute('data-exception');
  const form = page.locator('form[data-propose="' + exceptionId + '"]');
  await form.locator('select[name="outcome"]').selectOption('CONFIRM_FAILED');
  await form.locator('select[name="reason"]').selectOption('EXTERNAL_NON_EXECUTION_CONFIRMED');
  await form.locator('input[name="evidence_reference"]').fill('b'.repeat(64));
  await form.getByRole('button', {name: '解決を提案する'}).click();
  await toast(/解決を提案しました/);
  const proposed = page.locator('tr[data-exception="' + exceptionId + '"]');
  assert.equal(await proposed.locator('[data-action="approve"]').count(), 0);
  assert.match(await proposed.textContent(), /別の承認者の承認を待っています/);
  step('the first approver proposes a confirmed failure and cannot approve it');
  await as('u-risk-appeal');
  await go('settlement/reconciliation');
  await page.locator('tr[data-exception="' + exceptionId + '"] [data-action="approve"]').click();
  await toast(/承認しました/);
  assert.match(await page.locator('tr[data-exception="' + exceptionId + '"]').textContent(), /解決済み/);
  await go('settlement/history');
  assert.equal(await statusText(second), '不成立');
  step('a second approver approves; the settlement is recorded as failed');

  // 3. Reconciliation against the mock statements.
  await go('settlement/reconciliation');
  await page.locator('[data-testid="reconcile-mock"] button[data-method="ESCROW"]').click();
  await toast(/照合しました/);
  assert.ok(await page.locator('[data-testid="reconciliation-runs"] tr[data-run]').count() >= 1);
  step('a reconciliation run against the mock escrow statement is recorded');

  // 4. Wallet layers of the buyer.
  await as('u-buyer-food');
  await go('settlement/wallet');
  const settledFirst = market.dvpView(market.s.dvpSettlements.get(first));
  const usdc = page.locator('[data-testid="wallet-T-FOOD"] tr[data-instrument="SIM-USDC"]');
  assert.equal((await usdc.locator('[data-layer="settled_delivered"]').textContent()).replace(/,/g, ''), settledFirst.buyer_pays);
  assert.equal((await usdc.locator('[data-layer="dvp_in_flight"]').textContent()).trim(), '0');
  assert.equal(await page.locator('[data-testid^="wallet-"]').count(), 1);
  step('the buyer sees only its own wallet layers: the settled payment equals the posted amount and nothing is left in flight');

  // 5. The auditor reads everything and has no control that changes state.
  await as('u-auditor');
  await go('settlement');
  assert.equal(await page.locator('[data-stat="total"]').textContent(), '2');
  assert.match(await page.locator('[data-testid="settlement-role"]').textContent(), /監査担当/);
  await go('settlement/pending');
  assert.equal(await page.locator('[data-testid="dvp-propose"]').count(), 0);
  await go('settlement/reconciliation');
  assert.equal(await page.locator('form[data-propose], [data-action="approve"], [data-testid="reconcile-mock"]').count(), 0);
  await go('settlement/wallet');
  assert.equal(await page.locator('[data-testid^="wallet-"]').count(), 2);
  const refused = await page.evaluate(async () => {
    const res = await fetch('/api/v1/reconciliation/runs', {method: 'POST', headers: {'content-type': 'application/json', authorization: 'Bearer ' + sessionStorage.getItem('nftm-token'), 'idempotency-key': 'e2e-auditor-0001'},
      body: JSON.stringify({payment_statement: {provider_id: 'mock-escrow-agent', as_of_ms: 0, items: []}, registry_statement: {provider_id: 'mock-registry-transfer', as_of_ms: 0, items: []}})});
    return {status: res.status, code: (await res.json()).error?.code};
  });
  assert.deepEqual(refused, {status: 403, code: 'ROLE_BLOCKED'});
  step('the auditor sees both parties and all records; no control is shown and the API refuses a change');
  await go('settlement/evidence');
  await page.locator('tr[data-dvp="' + first + '"] a.btn-link').click();
  await page.locator('[data-testid="dvp-bundle"]').waitFor();
  const bodyHash = await page.locator('[data-body-hash]').getAttribute('data-body-hash');
  assert.match(bodyHash, /^[0-9a-f]{64}$/);
  assert.match(await page.locator('[data-testid="dvp-reverification"]').textContent(), /実行前に確認した時点の条件で有効/);
  assert.ok(await page.locator('[data-testid="dvp-history"] tbody tr').count() >= 4);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-action="download-bundle"]').click()]);
  const saved = JSON.parse(await (await download.createReadStream()).toArray().then(chunks => Buffer.concat(chunks).toString('utf8')));
  assert.equal(saved.body_hash, bodyHash);
  assert.equal(saved.body.dvp_id ?? saved.body.settlement?.dvp_id, first);
  step('the evidence explorer shows the history, the re-verification and the signed bundle, and downloads it');

  // 6. A trader who is not a party sees nothing; a narrow screen has no horizontal scroll.
  await as('u-buyer-trade');
  await go('settlement');
  assert.equal(await page.locator('[data-stat="total"]').textContent(), '0');
  await page.setViewportSize({width: 390, height: 844});
  await go('settlement/history');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, 'horizontal overflow ' + overflow + 'px');
  step('a non-party trader sees no settlement; the page fits a 390 px screen');

  assert.deepEqual(errors, []);
  step('no page errors');
  console.log('settlement-web e2e: ' + passed + ' passed');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => app.server.close(resolve));
}
