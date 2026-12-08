#!/usr/bin/env node
/**
 * Browser E2E of the Definition-of-Done flow through the real web UI and HTTP API.
 * Requires a Playwright installation with Chromium (not a repository dependency):
 *   node tests/e2e/market-web.e2e.mjs [--screenshots docs/screenshots]
 * Exits 0 on success, 1 on failure, 2 when Playwright/Chromium is unavailable (reported as SKIPPED).
 */
import {createRequire} from 'node:module';
import {mkdirSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, actorOf, RELAY_ACTOR} from '../../apps/market-api/sandbox-config.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('playwright')); } catch { console.log('E2E SKIPPED: playwright is not installed'); process.exit(2); }
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const shotsDir = arg('--screenshots'), framesDir = arg('--frames');   // --frames: one image per step of the flow, for the README animation
for (const d of [shotsDir, framesDir]) if (d) mkdirSync(d, {recursive: true});

const fixtures = loadNaftFixtures();
const market = new MarketService({tenants: TENANTS, journal: new MemoryJournal()});
seedSandbox(market, {level: 'demo', fixtures});
const app = createMarketApp({market, bundle: fixtures.bundle, internalSecret: randomBytes(32).toString('hex'), rateLimit: {capacity: 1000, refill_per_sec: 1000}});
await new Promise(r => app.server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + app.server.address().port + '/';
let browser, passed = 0;
const step = label => { passed++; console.log('  ok', passed, label); };
try {
  try { browser = await chromium.launch(); }
  catch (error) { console.log('E2E SKIPPED: Chromium could not start (' + String(error.message).split('\n')[0] + ')'); process.exit(2); }
  const page = await browser.newPage({viewport: {width: 1366, height: 900}, deviceScaleFactor: shotsDir ? 2 : 1});
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const shot = async name => { if (shotsDir) await page.screenshot({path: shotsDir + '/' + name + '.png', fullPage: false}); };
  const frame = async name => { if (!framesDir) return; await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({path: framesDir + '/' + name + '.png', fullPage: false}); };
  // Each toast increments data-seq. Waiting for a newer sequence number with a matching text does
  // not depend on animation frames or on the toast still being visible (CI machines are slower).
  let lastSeq = 0;
  const toast = async re => {
    try {
      const seq = await page.waitForFunction(([r, last]) => { const t = document.getElementById('toast'), n = Number(t.dataset.seq || 0); return n > last && new RegExp(r).test(t.textContent) ? n : false; },
        [re.source, lastSeq], {timeout: 15000, polling: 50});
      lastSeq = await seq.jsonValue();
    } catch (error) { throw new Error('expected toast ' + re + ' but saw: ' + (await page.textContent('#toast')) + ' (seq ' + (await page.getAttribute('#toast', 'data-seq')) + ', last ' + lastSeq + ')'); }
    return page.textContent('#toast');
  };
  /** WCAG 2.x contrast of every visible text run (alpha and opacity composited over its backgrounds). */
  const contrastFailures = () => page.evaluate(() => {
    const rgba = c => { const m = c.match(/[\d.]+/g) || [0, 0, 0, 0]; return [+m[0], +m[1], +m[2], m[3] === undefined ? 1 : +m[3]]; };
    const over = (top, under) => { const a = top[3]; return [0, 1, 2].map(i => top[i] * a + under[i] * (1 - a)).concat([1]); };
    const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const background = el => { const layers = []; for (let e = el; e; e = e.parentElement) { const b = rgba(getComputedStyle(e).backgroundColor); if (b[3] > 0) layers.push(b); if (b[3] >= 1) break; }
      return layers.reverse().reduce((acc, l) => over(l, acc), [255, 255, 255, 1]); };
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement, text = n.textContent.trim();
      if (!text || !el || el.closest('button:disabled, [hidden], .toast, svg, option')) continue;
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      if (!r.width || !r.height || cs.visibility === 'hidden' || r.bottom < 0 || r.top > innerHeight * 3) continue;
      let opacity = 1; for (let e = el; e; e = e.parentElement) opacity *= +getComputedStyle(e).opacity;
      const bg = background(el), fg = over([...rgba(cs.color).slice(0, 3), rgba(cs.color)[3] * opacity], bg);
      const L1 = lum(fg), L2 = lum(bg), ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const size = parseFloat(cs.fontSize), large = size >= 24 || (size >= 18.66 && +cs.fontWeight >= 700);
      if (ratio < (large ? 3 : 4.5)) out.push(text.slice(0, 40) + ' ' + ratio.toFixed(2) + ':1 ' + cs.color + ' on rgb(' + bg.slice(0, 3).map(Math.round) + ') ' + size + 'px');
    }
    return out;
  });
  const as = async userId => { await page.selectOption('#persona', userId); await toast(/サンドボックスに入りました/); };
  const go = async hash => { await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(250); await page.waitForLoadState('networkidle'); };

  await page.goto(base + '#/market');
  await page.waitForSelector('[data-testid=asset-table] tbody tr');
  assert.match(await page.textContent('.sandbox-banner'), /研究用サンドボックス/);
  assert.equal(await page.locator('[data-testid=asset-table] tbody tr').count(), 5);
  assert.equal(await page.textContent('[data-testid=kpi-suspended]'), '0');
  await shot('01-market-overview');
  await frame('f01-market');
  assert.deepEqual(await contrastFailures(), [], 'text contrast on the market overview');
  assert.ok(!/function|=>|undefined|\[object/.test(await page.textContent('main')), 'no code or placeholder text rendered');
  step('market overview lists 5 synthetic assets with the sandbox notice');

  // Seller: import (verify) evidence, register an independent synthetic asset, list it.
  await as('u-seller-farm');
  await go('#/seller');
  const claim5 = fixtures.bundle.packages[4].envelope.package_hash;
  await page.click(`[data-import="${claim5}"]`);
  assert.match(await toast(/検証して取り込みました/), /項目合格/);
  step('1-2. NaFT package imported through the gateway (integrity, pins, lineage checked)');
  await page.selectOption('#reg-package', claim5);
  await page.fill('#reg-title', '合成 バイオ炭ロット F（E2E）');
  await page.selectOption('#reg-category', 'BIOCHAR');
  await page.fill('#reg-quantity', '30');
  await page.fill('#reg-serial', 'SYN-BIO-E2E-0006');
  await page.click('#btn-register');
  assert.match(await toast(/を登録しました/), /AST-000006/);
  await shot('02-seller-dashboard');
  await frame('f02-register');
  step('3. independent synthetic asset registered (quantity declared, not derived from research estimates)');
  await go('#/trade/AST-000006');
  await page.click('text=売り（出品）');
  await page.fill('#order-price', '19.50');
  await page.fill('#order-qty', '30');
  await page.click('#btn-order');
  assert.match(await toast(/注文を受け付けました/), /未約定/);
  step('4. asset listed with a SIM-USDC sell order');

  // Buyer: quote, buy, match, simulated settlement.
  await as('u-buyer-food');
  await go('#/trade/AST-000001');
  await page.fill('#order-price', '14.20');
  await page.fill('#order-qty', '5');
  await page.click('#btn-quote');
  await page.waitForSelector('[data-testid=quote-total]');
  assert.match(await page.textContent('[data-testid=quote-total]'), /71\.213 SIM-USDC/);
  await shot('03-trading-quote');
  await frame('f03-quote');
  assert.deepEqual(await contrastFailures(), [], 'text contrast on the trade page with a quote');
  step('5. SIM-USDC settlement quote with fee, final estimate, expiry and confidence');
  await page.click('#btn-order');
  assert.match(await toast(/件約定しました/), /決済済み（模擬）/);
  step('6-7. buy order matched at price-time priority');
  await go('#/portfolio');
  await page.waitForSelector('[data-testid=holdings] tbody tr');
  assert.match(await page.textContent('[data-testid=holdings]'), /AST-000001/);
  assert.match(await page.textContent('[data-testid=settlements]'), /決済済み（模擬）/);
  assert.match(await page.textContent('[data-testid=wallet-SIM-USDC]'), /19,928\.787/);
  await shot('04-portfolio');
  await frame('f04-settled');
  step('8. simulated settlement and internal ledger reflected in wallet and holdings');

  // Admin relays NaFT's evidence revocation; only the dependent asset stops.
  await as('u-admin');
  await go('#/risk');
  await frame('f05-relay');
  await page.click('[data-relay="naft-export-0002"]');
  assert.match(await toast(/影響を受けた資産 1件を停止/), /AST-000001/);
  step('9. NaFT EVIDENCE_REVOKED event relayed through the signed internal path');
  await go('#/market');
  assert.equal(await page.textContent('[data-testid=kpi-suspended]'), '1');
  const suspendedRows = await page.locator('[data-testid=asset-table] tbody tr', {hasText: '取引停止中'}).count();
  assert.equal(suspendedRows, 1);
  assert.match(await page.textContent('[data-asset=AST-000001]'), /EVIDENCE_REVOKED/);
  await shot('05-market-after-revocation');
  await frame('f06-suspended');
  step('10. only the affected asset is suspended, with the re-verification reason');
  await go('#/trade/AST-000001');
  await page.waitForSelector('[data-testid=trade-suspended]');
  assert.match(await page.textContent('[data-testid=trade-suspended]'), /根拠の証憑が失効したため、新しい注文を受け付けていません/);
  assert.match(await page.textContent('[data-testid=trade-suspended]'), /EVIDENCE_REVOKED/, 'the internal code stays visible for support');
  await frame('f07-trade-stopped');
  assert.match(await page.textContent('[data-testid=trade-history]'), /決済済み（模擬）/);
  step('11. settled trade history retained after suspension');

  // Re-verification: seller imports NaFT's replacement successor; risk officer resumes.
  await as('u-seller-farm');
  await go('#/seller');
  const successor = fixtures.bundle.successors.find(s => s.supersedes === fixtures.bundle.packages[0].envelope.package_hash && s.methodology_key === 'NAFT-SYNTHETIC@1');
  await page.click(`[data-import="${successor.envelope.package_hash}"]`);
  await toast(/検証して取り込みました/);
  await as('u-risk');
  await go('#/risk');
  const rv = page.locator('[data-testid=reverifications] tr', {hasText: 'AST-000001'}).first();
  assert.match(await rv.textContent(), /再開の条件をすべて満たしています/);
  await shot('06-risk-console');
  await frame('f08-reverify');
  assert.deepEqual(await contrastFailures(), [], 'text contrast on the risk console');
  await rv.locator('input[data-reason]').fill('NaFT の後継パッケージを独立ピンで検証済み。合成サンドボックスでの再開判断。');
  await rv.locator('button[data-resume]').click();
  assert.match(await toast(/再開/), /RVR-/);
  await go('#/market');
  assert.equal(await page.textContent('[data-testid=kpi-suspended]'), '0');
  await go('#/asset/AST-000001');
  assert.match(await page.textContent('main'), /HUMAN_DECISION:RVR-/);
  await shot('07-asset-detail-resumed');
  await frame('f09-resumed');
  step('12. re-verified with the successor package and returned to the market');

  await go('#/evidence/' + successor.envelope.package_hash);
  await page.waitForSelector('[data-testid=evidence-detail]');
  const detail = await page.textContent('[data-testid=evidence-detail]');
  assert.ok(!/FARMER-DEMO|FIELD-NFTM/.test(detail), 'no farmer or raw field identifiers in the explorer');
  step('evidence explorer shows lineage without farmer or raw field identifiers');

  // Held settlement: a retry-pending settlement whose asset loses its rights confirmation is held;
  // the risk officer unwinds it from the console (both legs returned, trade record kept).
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'e2e-held-' + type + '-' + Date.now()});
  ex(actorOf('u-admin'), 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const heldTrade = ex(actorOf('u-buyer-trade'), 'PLACE_ORDER', {asset_id: 'AST-000004', side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '3'}).trades[0];
  ex(RELAY_ACTOR, 'INGEST_IMPACT_EVENT', {body: {event_id: 'e2e-rights-expired-1', source: 'naft-core:e2e-registry', sequence: 1, type: 'OWNERSHIP_VERIFICATION_EXPIRED', reason: 'E2E: mock rights confirmation expired', subject: {asset_ids: ['AST-000004']}}});
  await go('#/market'); await go('#/risk');
  const heldRow = page.locator('[data-held="' + heldTrade.settlement_id + '"]');
  assert.match(await heldRow.textContent(), /AST-000004/);
  assert.equal(await heldRow.locator('button[data-release]').isDisabled(), true, 'release is disabled while the asset is suspended');
  await heldRow.locator('input[data-held-reason]').fill('取引の前提（模擬権利確認）が失われたため、双方へ返却して取引を成立させない。');
  await heldRow.scrollIntoViewIfNeeded();
  await shot('09-risk-held-settlement');
  await heldRow.locator('button[data-unwind]').click();
  assert.match(await toast(/双方へ返却済み/), new RegExp(heldTrade.settlement_id));
  assert.equal(market.s.settlements.get(heldTrade.settlement_id).status, 'UNWOUND');
  step('held settlement shown in the risk console; release blocked while suspended; unwound by the risk officer');

  // Keyboard: the skip button and the tabs show a visible focus indicator (fresh load: Tab starts at the top).
  await page.reload(); await page.waitForSelector('[data-testid=reverifications], [data-testid=held-settlements]');
  await page.keyboard.press('Tab');
  const skipFocus = await page.evaluate(() => { const e = document.activeElement, cs = getComputedStyle(e); return {id: e.id, outline: cs.outlineStyle, width: parseFloat(cs.outlineWidth), top: e.getBoundingClientRect().top}; });
  assert.equal(skipFocus.id, 'skip'); assert.ok(skipFocus.outline !== 'none' && skipFocus.width >= 2 && skipFocus.top >= 0, JSON.stringify(skipFocus));
  await page.focus('.nav a[data-nav=trade]'); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
  const tabFocus = await page.evaluate(() => { const cs = getComputedStyle(document.activeElement); return {nav: document.activeElement.dataset.nav, outline: cs.outlineStyle, width: parseFloat(cs.outlineWidth)}; });
  assert.ok(tabFocus.nav === 'trade' && tabFocus.outline !== 'none' && tabFocus.width >= 2, JSON.stringify(tabFocus));
  step('keyboard focus is visible on the skip button and the navigation tabs');

  // Mobile layout: no horizontal page scroll, compact header, readable cards, touch-sized targets, contrast.
  await page.setViewportSize({width: 375, height: 812});
  await go('#/market');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'horizontal overflow ' + overflow + 'px');
  const layout = await page.evaluate(() => ({mainTop: Math.round(document.querySelector('main h1').getBoundingClientRect().top),
    stacked: getComputedStyle(document.querySelector('[data-testid=asset-table] thead')).display === 'none',
    small: [...document.querySelectorAll('button, select, input, .nav a, .btn-link')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.height && (r.height < 40 || r.width < 40); })
      .map(e => (e.id || e.textContent.trim().slice(0, 12)) + ' ' + Math.round(e.getBoundingClientRect().width) + 'x' + Math.round(e.getBoundingClientRect().height))}));
  assert.ok(layout.mainTop <= 380, 'page heading starts ' + layout.mainTop + 'px down (header too tall on mobile)');
  assert.ok(layout.stacked, 'asset table switches to one card per row');
  assert.deepEqual(layout.small, [], 'touch targets under 40px on mobile');
  assert.deepEqual(await contrastFailures(), [], 'text contrast on mobile');
  await shot('08-mobile-market');
  await go('#/risk');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, true, 'risk console fits 375px');
  await shot('10-mobile-risk');
  step('375px: no horizontal overflow, heading within ' + layout.mainTop + 'px, stacked cards, targets >= 40px, contrast >= 4.5:1');

  assert.deepEqual(errors, [], 'browser console/page errors');
  const inv = market.invariants();
  assert.equal(inv.ok, true);
  step('no browser errors; ledger conservation and audit chain intact');
  console.log('E2E RESULT: ' + passed + ' passed, 0 failed');
} catch (error) {
  console.error('E2E FAILED after ' + passed + ' steps:', error && error.message);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  app.server.close();
}
