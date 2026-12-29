#!/usr/bin/env node
// Buyer decision support in a real browser (PROJECT VERITAS, Gate F). Without logging in, the reader opens the eight
// synthetic scenarios, and the page shows for each package what the API returned: the seven dimensions, eligibility,
// what the market answered, missing material, questions and the actions open to a person. The decision box always says
// undecided, and the page has no control that buys, approves or changes anything.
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
const journalBefore = market.journal.count;
let browser, passed = 0;
const step = text => console.log('  ok', ++passed, text);
try {
  const set = await fetch(base + 'api/v1/research/buyer-decision-scenarios').then(r => r.json());
  assert.equal(set.scenario_count, 8);
  assert.equal(set.data_origin, 'synthetic');
  step('the API returns eight synthetic scenarios without logging in');

  browser = await chromium.launch();
  const context = await browser.newContext({viewport: {width: 1280, height: 900}, acceptDownloads: true});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const open = async id => {
    await page.evaluate(hash => { location.hash = hash; }, '#/carbon/decision/' + id);
    await page.locator('[data-testid="decision-scenario"][data-scenario="' + id + '"]').waitFor();
  };
  await page.goto(base + '#/carbon/decision');
  await page.locator('[data-testid="decision-scenario"]').waitFor();
  assert.match(await page.locator('[data-testid="decision-boundary"]').textContent(), /購入できるかどうかは決まりません/);
  assert.equal(await page.locator('[data-testid="decision-scenarios"] a').count(), 8);
  assert.equal(await page.locator('[data-testid="carbon-views"] a[data-tab="decision"]').getAttribute('aria-current'), 'page');
  step('the tab opens before login with the boundary and eight scenario links');

  for (const s of set.scenarios) {
    await open(s.scenario_id);
    const items = page.locator('[data-testid="decision-item"]');
    assert.equal(await items.count(), s.items.length, s.scenario_id);
    for (const [k, i] of s.items.entries()) {
      const el = items.nth(k);
      assert.equal(await el.getAttribute('data-label'), i.label);
      assert.equal(await el.getAttribute('data-eligibility'), i.market_eligibility.status);
      for (const [d, x] of Object.entries(i.dimensions)) assert.equal(await el.locator('tr[data-dimension="' + d + '"]').getAttribute('data-status'), x.status, s.scenario_id + ' ' + d);
      assert.deepEqual(await el.locator('[data-testid="decision-actions"] li').evaluateAll(list => list.map(li => li.dataset.action)), i.actions_open_to_a_person);
      assert.equal(await el.locator('[data-testid="decision-questions"] li').count(), i.questions_for_a_person.length);
      assert.equal(await el.locator('[data-testid="decision-box"]').getAttribute('data-decision'), 'UNDECIDED');
      assert.match(await el.locator('[data-testid="decision-box"]').textContent(), /未決定です/);
    }
    assert.deepEqual(await page.locator('[data-testid="decision-timeline"] li').evaluateAll(list => list.map(li => [li.dataset.step, li.dataset.outcome])), s.timeline.map(t => [t.step, t.outcome]));
    // The only control on the page body of this tab is the JSON download: nothing buys, approves or changes state.
    assert.deepEqual(await page.locator('#view button, #view form, #view input, #view select').evaluateAll(list => list.map(x => x.dataset.testid || x.tagName)), ['decision-download'], s.scenario_id);
  }
  step('every scenario shows what the API returned, item by item, and every decision box is undecided');

  await open('S7_STALE_APPROVAL_RESUME');
  assert.match(await page.locator('[data-testid="decision-timeline"] li[data-outcome="REFUSED"]').textContent(), /CREDIT_APPROVAL_STALE/);
  await open('S8_RETIRED_RELISTING');
  assert.match(await page.locator('[data-testid="decision-eligibility"]').textContent(), /購入できない記録/);
  await open('S1_NORMAL');
  assert.equal(await page.locator('[data-testid="decision-item"][data-label="SAME_PACKAGE_BEFORE_THE_BUYER_GATHERED_MATERIAL"] [data-testid="decision-missing"] li').count(), 3);
  step('the stale approval is shown as refused, the retired record as never purchasable, missing material as a list');

  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-testid="decision-download"]').click()]);
  const saved = JSON.parse(await (await download.createReadStream()).toArray().then(parts => Buffer.concat(parts).toString('utf8')));
  assert.deepEqual(saved, set);
  step('the saved JSON equals the API response');

  await page.setViewportSize({width: 390, height: 844});
  await open('S2_PARTIAL_HOLD_AFTER_EVIDENCE_CORRECTION');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, 'horizontal overflow ' + overflow + 'px');
  if (process.env.NFTM_E2E_SCREENSHOT) await page.screenshot({path: process.env.NFTM_E2E_SCREENSHOT, fullPage: true});
  step('the scenario page fits a 390 px screen');

  assert.equal(market.journal.count, journalBefore, 'the market of this server was not changed');
  assert.deepEqual(errors, []);
  step('the server market is unchanged and there are no page errors');
  console.log('buyer-decision-web e2e: ' + passed + ' passed');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => app.server.close(resolve));
}
