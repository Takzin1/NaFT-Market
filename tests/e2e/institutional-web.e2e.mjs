#!/usr/bin/env node
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, actorOf, seedInstitutionalSandbox, seedSandbox, loadNaftFixtures} from '../../apps/market-api/sandbox-config.mjs';

import {BASE_POLICY} from '../../packages/participant-trust-engine/policy.mjs';

// Same resolution as the other browser suites: a globally installed Playwright (NODE_PATH) is found by require, not by an ESM bare import.
const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('playwright')); } catch { console.log('E2E SKIPPED: playwright is not installed'); process.exit(2); }

const market = new MarketService({tenants: TENANTS, journal: new MemoryJournal(), config: {institutional: true}});
await seedInstitutionalSandbox(market, {approvalCounts: {'T-FOOD': 1}});
const fixtures = loadNaftFixtures();
seedSandbox(market, {fixtures});
const app = createMarketApp({market, bundle: fixtures.bundle, internalSecret: randomBytes(32).toString('hex')});
await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + app.server.address().port + '/';
let browser, passed = 0;
const step = text => console.log('  ok', ++passed, text);
try {
  browser = await chromium.launch();
  const page = await browser.newPage({viewport: {width: 1280, height: 900}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const toast = async (pattern) => {
    await page.waitForFunction(source => new RegExp(source).test(document.querySelector('#toast.show')?.textContent || ''), pattern.source);
  };
  const as = async user => {
    await page.selectOption('#persona', user);
    await toast(/サンドボックスに入りました/);
    await page.locator('#persona:enabled').waitFor();
  };
  const go = async (route, heading) => {
    await page.evaluate(hash => { location.hash = hash; }, '#/' + route);
    await page.getByRole('heading', {name: heading, exact: true}).first().waitFor();
  };
  const submit = async (loc, name, message) => {
    await loc.getByRole('button', {name, exact: true}).click();
    await toast(message);
  };
  async function approveAndRun() {
    const makerRow = page.locator('[data-approval]').first();
    await makerRow.waitFor();
    const id = await makerRow.getAttribute('data-approval');
    const row = page.locator('[data-approval="' + id + '"]');
    assert.equal(await row.getByRole('button', {name: '承認する', exact: true}).count(), 0);
    await as('u-buyer-food-checker');
    await submit(row, '承認する', /承認しました/);
    await as('u-buyer-food');
    await submit(row, '承認済みの取引を実行', /承認した内容を実行しました/);
    await row.getByText('実行済み', {exact: true}).waitFor();
    return row;
  }

  await page.goto(base + '#/exchange');
  await page.getByRole('heading', {name: '固定価格', exact: true}).waitFor();
  await as('u-buyer-food');
  const listing = page.locator('[data-listing]').first();
  await listing.locator('[name=quantity]').fill('3');
  await submit(listing, '固定価格で購入', /法人の承認を依頼しました/);
  const reviewed = await approveAndRun();
  assert.match(await reviewed.textContent(), /数量3/);
  assert.equal(market.s.trades.size, 1);
  step('fixed-price order is reviewed by a second user and executes once');

  await go('rfq', '見積依頼');
  const request = page.getByRole('heading', {name: '新しい見積依頼'}).locator('..');
  await request.locator('[name=invited-tenant]').selectOption('T-FARM');
  await request.locator('[name=quantity]').fill('2');
  await submit(request, '見積もりを依頼', /法人の承認を依頼しました/);
  await approveAndRun();
  await as('u-buyer-trade');
  await go('rfq', '見積依頼');
  await page.getByText('表示できる見積依頼はありません').waitFor();
  await as('u-seller-farm');
  const rfq = page.locator('[data-rfq]').first();
  await rfq.getByText('相対取引', {exact: true}).waitFor();
  await rfq.locator('[name=price]').fill('14.20');
  await submit(rfq, '見積もりを提出', /見積もりを提出しました/);
  await as('u-buyer-food');
  await submit(rfq, '見積もりを受諾', /法人の承認を依頼しました/);
  await approveAndRun();
  await go('rfq', '見積依頼');
  await rfq.getByText('約定済み', {exact: true}).waitFor();
  assert.equal(market.s.trades.size, 2);
  step('bilateral RFQ stays private, reserves the seller’s units and settles after approval');

  await go('retirement', '模擬償却');
  await submit(page, '償却を申請', /法人の承認を依頼しました/);
  await approveAndRun();
  await go('retirement', '模擬償却');
  const retirement = page.locator('[data-retirement]').first();
  await retirement.getByText('模擬登録簿の確認待ち', {exact: true}).waitFor();
  await as('u-admin');
  await submit(retirement, '模擬登録簿で確認', /模擬登録簿で確認しました/);
  await retirement.getByText('模擬登録簿で確認済み', {exact: true}).waitFor();
  step('retirement stays pending until the mock registry confirms it');

  await go('institutional', '参加資格と審査');
  await page.getByText('ポリシーを作成', {exact: true}).click();
  await page.locator('[name=policy-version]').fill('SYN-POLICY-E2E-SCHEDULE');
  await submit(page, '新しいポリシーを予約', /新しいポリシーの適用を予約しました/);
  await page.locator('li').filter({hasText: 'SYN-POLICY-E2E-SCHEDULE'}).waitFor();
  await page.locator('[name=rollback-version]').selectOption('SYN-POLICY-V1');
  await submit(page, '以前の版を再適用', /以前のポリシーの再適用を予約しました/);
  assert.equal(market.s.institutionalPolicyLog.size, 3);
  assert.equal(market.activeInstitutionalPolicy(Date.now()).version, 'SYN-POLICY-V1');
  step('an operator schedules a policy and rollback without rewriting the active version');

  await as('u-risk');
  await go('institutional', '参加資格と審査');
  const p = page.locator('[data-participant="SYN-P-U-BUYER-TRADE"]');
  await p.locator('summary').click();
  await submit(p, '確認を開始', /確認を開始しました/);
  await p.locator('summary').click();
  await p.locator('[name=check-scenario]').selectOption('FLAG');
  await submit(p, '合成の確認を実行', /合成の確認結果を記録しました/);
  const c = page.locator('[data-case]').first();
  await c.locator('[name=case-action]').selectOption('ASSIGN');
  await c.locator('[name=evidence-reference]').fill('a'.repeat(64));
  await submit(c, '審査記録を更新', /審査記録を更新しました/);
  await c.getByText('担当者を割当済み', {exact: true}).waitFor();
  await c.locator('[name=case-action]').selectOption('RESTRICT');
  await c.locator('[name=evidence-reference]').fill('a'.repeat(64));
  const before = await page.getAttribute('#toast', 'data-seq');
  await c.getByRole('button', {name: '審査記録を更新', exact: true}).click();
  await page.waitForFunction(previous => document.querySelector('#toast').dataset.seq !== previous, before);
  await c.getByText('取引制限中', {exact: true}).waitFor();
  await c.locator('[name=case-action]').selectOption('UPHOLD');
  await c.locator('[name=evidence-reference]').fill('a'.repeat(64));
  await c.getByRole('button', {name: '審査記録を更新', exact: true}).click();
  await c.getByText('判断済み', {exact: true}).waitFor();
  await as('u-buyer-trade');
  await page.getByText('再審査が必要', {exact: true}).waitFor();
  assert.equal(await p.count(), 0);
  assert.equal(await c.count(), 1);
  await c.locator('[name=case-action]').selectOption('APPEAL');
  await c.locator('[name=evidence-reference]').fill('b'.repeat(64));
  await c.getByRole('button', {name: '審査記録を更新', exact: true}).click();
  await c.getByText('異議審査中', {exact: true}).waitFor();
  await as('u-risk');
  assert.equal(await c.locator('[name=case-action] option[value=ASSIGN]').count(), 0);
  await as('u-risk-appeal');
  await c.locator('[name=case-action]').selectOption('ASSIGN');
  await c.locator('[name=evidence-reference]').fill('c'.repeat(64));
  await c.getByRole('button', {name: '審査記録を更新', exact: true}).click();
  await c.getByText('担当者を割当済み', {exact: true}).waitFor();
  step('a verification flag triggers a case, restriction and appeal with a different reviewer');

  const now = Date.now();
  market.execute(actorOf('u-admin'), {type: 'PUBLISH_INSTITUTIONAL_POLICY', idempotency_key: 'e2e-policy-risk-clearance',
    payload: {rules: {...BASE_POLICY, version: 'SYN-POLICY-E2E-REVIEW', review_quantity_atoms: '2', review_score: 25}, effective_at_ms: now}}, {at: now});
  await as('u-seller-farm');
  await go('trade/AST-000001', '取引');
  await page.locator('#order-price').fill('1');
  await page.locator('#order-qty').fill('2');
  await page.locator('#btn-order').click();
  await toast(/TRANSACTION_RISK_HUMAN_REVIEW/);
  await as('u-risk');
  await go('institutional', '参加資格と審査');
  const tradeCase = page.locator('[data-case]').filter({hasText: 'SYN-P-U-SELLER-FARM'});
  await tradeCase.locator('[name=case-action]').selectOption('ASSIGN');
  await tradeCase.locator('[name=evidence-reference]').fill('d'.repeat(64));
  await tradeCase.getByRole('button', {name: '審査記録を更新', exact: true}).click();
  await tradeCase.getByText('担当者を割当済み', {exact: true}).waitFor();
  await tradeCase.locator('[name=case-action]').selectOption('CLEAR');
  await tradeCase.locator('[name=evidence-reference]').fill('d'.repeat(64));
  await tradeCase.getByRole('button', {name: '審査記録を更新', exact: true}).click();
  await tradeCase.getByText('判断済み', {exact: true}).waitFor();
  await as('u-seller-farm');
  await go('trade/AST-000001', '取引');
  await page.locator('#order-price').fill('1');
  await page.locator('#order-qty').fill('2');
  await page.locator('#btn-order').click();
  await toast(/注文を受け付けました/);
  assert.equal([...market.s.orders.values()].filter(order => order.status === 'OPEN' && order.side === 'BUY').length, 1);
  step('the maker can retry the identical order after manual risk clearance');
  await go('institutional', '参加資格と審査');

  await page.setViewportSize({width: 375, height: 812});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  assert.equal(market.invariants().ok, true);
  step('mobile layout and ledger invariants hold');
  console.log('E2E RESULT:', passed, 'passed, 0 failed');
} finally {
  await browser?.close();
  await new Promise(resolve => app.server.close(resolve));
}
