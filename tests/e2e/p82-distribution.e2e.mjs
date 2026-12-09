#!/usr/bin/env node
/**
 * Browser E2E of the P82 JUMP demo: cooperative listing, synthetic producers, a policy approved by a
 * different person, a yen-denominated simulated purchase, the distribution and its basis, the
 * producer's own statement, a NaFT revocation that freezes only the unpaid allocations of the
 * affected asset, an unrelated asset that keeps paying out, and the human resume with the successor.
 *   node tests/e2e/p82-distribution.e2e.mjs [--screenshots docs/screenshots] [--frames dir]
 * Exits 0 on success, 1 on failure, 2 when Playwright/Chromium is unavailable (reported as SKIPPED).
 * The market runs on a virtual clock that starts on a synthetic business day at 10:00 JST, before the
 * assumed 15:00 cutoff, so T+0 simulated bank transfers are due the same day.
 */
import {createRequire} from 'node:module';
import {mkdirSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures} from '../../apps/market-api/sandbox-config.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('playwright')); } catch { console.log('E2E SKIPPED: playwright is not installed'); process.exit(2); }
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const shotsDir = arg('--screenshots'), framesDir = arg('--frames');
for (const d of [shotsDir, framesDir]) if (d) mkdirSync(d, {recursive: true});

const START = Date.parse('2026-12-01T01:00:00Z'), realStart = Date.now();
const clock = () => START + (Date.now() - realStart);
const fixtures = loadNaftFixtures();
const market = new MarketService({tenants: TENANTS, journal: new MemoryJournal(), clock});
seedSandbox(market, {level: 'demo', fixtures});
const app = createMarketApp({market, bundle: fixtures.bundle, internalSecret: randomBytes(32).toString('hex'), clock, rateLimit: {capacity: 1000, refill_per_sec: 1000}});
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
  const hideToast = () => page.evaluate(() => { const t = document.getElementById('toast'); t.className = 'toast'; });
  const shot = async (name, selector) => { if (!shotsDir) return; await hideToast(); if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded(); await page.screenshot({path: shotsDir + '/' + name + '.png', fullPage: false}); };
  const frame = async (name, selector) => { if (!framesDir) return; await hideToast(); if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded(); else await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({path: framesDir + '/' + name + '.png', fullPage: false}); };
  let lastSeq = 0;
  const toast = async re => {
    try {
      const seq = await page.waitForFunction(([r, last]) => { const t = document.getElementById('toast'), n = Number(t.dataset.seq || 0); return n > last && new RegExp(r).test(t.textContent) ? n : false; }, [re.source, lastSeq], {timeout: 15000, polling: 50});
      lastSeq = await seq.jsonValue();
    } catch (error) { throw new Error('expected toast ' + re + ' but saw: ' + (await page.textContent('#toast'))); }
    const message = await page.textContent('#toast');
    // The app shows the toast and then re-renders the page; wait for that render before reading the page.
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(150);
    return message;
  };
  const contrastFailures = () => page.evaluate(() => {
    const rgba = c => { const m = c.match(/[\d.]+/g) || [0, 0, 0, 0]; return [+m[0], +m[1], +m[2], m[3] === undefined ? 1 : +m[3]]; };
    const over = (top, under) => { const a = top[3]; return [0, 1, 2].map(i => top[i] * a + under[i] * (1 - a)).concat([1]); };
    const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const background = el => { const layers = []; for (let e = el; e; e = e.parentElement) { const b = rgba(getComputedStyle(e).backgroundColor); if (b[3] > 0) layers.push(b); if (b[3] >= 1) break; } return layers.reverse().reduce((acc, l) => over(l, acc), [255, 255, 255, 1]); };
    const out = [], walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement, text = n.textContent.trim();
      if (!text || !el || el.closest('button:disabled, [hidden], .toast, svg, option, details:not([open]) > :not(summary)')) continue;
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      if (!r.width || !r.height || cs.visibility === 'hidden' || r.bottom < 0 || r.top > innerHeight * 3) continue;
      let opacity = 1; for (let e = el; e; e = e.parentElement) opacity *= +getComputedStyle(e).opacity;
      const bg = background(el), fg = over([...rgba(cs.color).slice(0, 3), rgba(cs.color)[3] * opacity], bg);
      const L1 = lum(fg), L2 = lum(bg), ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const size = parseFloat(cs.fontSize), large = size >= 24 || (size >= 18.66 && +cs.fontWeight >= 700);
      if (ratio < (large ? 3 : 4.5)) out.push(text.slice(0, 40) + ' ' + ratio.toFixed(2) + ':1');
    }
    return out;
  });
  const as = async userId => { await page.selectOption('#persona', userId); await toast(/サンドボックスに入りました/); };
  const go = async hash => { await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(250); await page.waitForLoadState('networkidle'); };
  const text = sel => page.textContent(sel);

  await page.goto(base + '#/market');
  await page.waitForSelector('[data-testid=asset-table] tbody tr');

  // 1. The cooperative lists a synthetic asset in the yen-denominated simulated unit.
  await as('u-seller-farm');
  await go('#/trade/AST-000001');
  await page.selectOption('#trade-currency', 'SIM-JPYC'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(200);
  await page.click('text=売り（出品）');
  await page.fill('#order-price', '2100'); await page.fill('#order-qty', '20');
  await page.click('#btn-order');
  assert.match(await toast(/注文を受け付けました/), /未約定/);
  step('1. the cooperative lists synthetic lot AST-000001 at 2,100 SIM-JPYC');

  // 2. The cooperative's distribution staff registers 3 synthetic producers and drafts a policy.
  await as('u-coop-admin');
  await go('#/coop');
  for (const x of ['A', 'B', 'C']) {
    assert.equal(await page.inputValue('#prd-name'), '合成 生産者 ' + x);
    await page.click('#btn-register-producer');
    assert.match(await toast(/を登録しました/), new RegExp('合成 生産者 ' + x));
  }
  assert.equal(await page.locator('[data-testid=producers] tbody tr').count(), 3);
  assert.match(await text('#share-sum'), /合計 10,000 bps（100%）/);
  await page.click('#btn-create-policy');
  assert.match(await toast(/下書きとして作成しました/), /DPL-000001（バージョン1）/);
  const own = page.locator('[data-approve="DPL-000001"]');
  assert.equal(await own.isDisabled(), true, 'the creator cannot approve');
  await shot('p82-01-coop-policy', '[data-testid=policies]');
  await frame('p82-f01-policy', '[data-testid=policies]');
  step('2. three synthetic producers registered; policy DPL-000001 drafted (50/30/20; MRV 3%, coop 2%, holdback 5%)');

  // 3. A different person approves.
  await as('u-coop-approver');
  await go('#/coop');
  await page.fill('[data-approve-reason="DPL-000001"]', '組合の総会で決めた割合と一致することを確認した');
  await page.click('[data-approve="DPL-000001"]');
  assert.match(await toast(/を承認しました/), /DPL-000001/);
  assert.match(await page.locator('[data-policy="DPL-000001"]').textContent(), /有効.*承認 u-coop-approver/s);
  step('3. a different approver approves the policy (creator ≠ approver enforced in the service)');

  // 4-5. A buyer purchases and pays in the yen-denominated simulated unit.
  await as('u-buyer-food');
  await go('#/trade/AST-000001');
  await page.selectOption('#trade-currency', 'SIM-JPYC'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(200);
  await page.fill('#order-price', '2100'); await page.fill('#order-qty', '10');
  await page.click('#btn-order');
  assert.match(await toast(/件約定しました/), /決済済み（模擬）/);
  await page.selectOption('#trade-currency', 'SIM-JPYC');
  step('4-5. buyer purchases 10 tCO2e and pays 21,063 SIM-JPYC (simulated, yen-denominated)');

  // 6-7. Fees, costs and the three allocations, computed in the settlement transaction.
  await as('u-coop-admin');
  await go('#/coop');
  const run = page.locator('[data-run="DRN-000001"]');
  const runText = await run.textContent();
  for (const re of [/20,937/, /MRV 628/, /組合 418/, /保留 1,046/, /合成 生産者 A：9,423 円/, /合成 生産者 B：5,653 円/, /合成 生産者 C：3,769 円/]) assert.match(runText, re);
  await shot('p82-02-coop-run', '[data-testid=runs]');
  await frame('p82-f02-run', '[data-testid=runs]');
  step('6-7. receipt 20,937; MRV 628, coop 418, holdback 1,046; producers 9,423 / 5,653 / 3,769 yen (exact, largest remainder)');
  await page.click('#btn-prepare-payouts');
  assert.match(await toast(/振込の指図を 3件作りました/), /3件/);
  assert.match(await page.locator('[data-testid=payouts]').textContent(), /振込予定.*2026-12-01/s);
  await shot('p82-03-coop-payouts', '[data-testid=payouts]');

  // 8. A producer sees only their own statement.
  await as('u-producer-a');
  await go('#/producer');
  const stmt = await text('[data-statement]');
  assert.match(stmt, /合成 生産者 A/); assert.match(stmt, /9,423 円/);
  assert.doesNotMatch(stmt, /合成 生産者 B|合成 生産者 C|5,653|3,769/, 'no other producer in the statement');
  assert.match(await text('[data-testid=kpi-scheduled]'), /9,423 円/);
  await page.locator('[data-statement] details summary').first().click();
  assert.match(await text('[data-statement] details'), /50%（5000 bps）/);
  assert.deepEqual(await contrastFailures(), [], 'contrast on the producer statement');
  await shot('p82-04-producer-statement');
  await frame('p82-f03-statement');
  step('8. producer A sees only their own statement with the calculation basis');

  // 9. NaFT revocation is relayed. 10. Unpaid allocations of that asset freeze.
  await as('u-admin');
  await go('#/risk');
  await page.click('[data-relay="naft-export-0002"]');
  assert.match(await toast(/影響を受けた資産 1件を停止/), /AST-000001/);
  step('9. NaFT EVIDENCE_REVOKED relayed through the signed internal path');
  await as('u-risk');
  await go('#/risk');
  const frozenRow = page.locator('[data-frozen-asset="AST-000001"]');
  assert.match(await frozenRow.textContent(), /18,845 円/);
  assert.match(await frozenRow.textContent(), /PRD-000001, PRD-000002, PRD-000003/);
  assert.match(await frozenRow.textContent(), /証憑の失効/);
  await shot('p82-05-risk-frozen', '[data-testid=frozen-allocations]');
  await frame('p82-f04-frozen', '[data-testid=frozen-allocations]');
  await as('u-producer-a');
  await go('#/producer');
  assert.match(await text('[data-testid=producer-hold]'), /保留中の分配があります.*証憑の失効/s);
  assert.match(await text('[data-testid=kpi-frozen]'), /9,423 円/);
  await shot('p82-06-producer-hold');
  step('10. unpaid allocations of AST-000001 frozen; the producer sees the reason and the re-verification progress');

  // 11. An unrelated asset keeps trading and paying out.
  await as('u-buyer-food');
  await go('#/trade/AST-000003');
  await page.selectOption('#trade-currency', 'SIM-JPYC'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(200);
  await page.fill('#order-price', '2800'); await page.fill('#order-qty', '2');
  await page.click('#btn-order');
  assert.match(await toast(/件約定しました/), /決済済み（模擬）/);
  await as('u-coop-admin');
  await go('#/coop');
  await page.click('#btn-prepare-payouts'); await toast(/振込の指図を 3件作りました/);
  await page.click('#btn-execute-payouts'); assert.match(await toast(/件を処理しました/), /3件/);
  const payouts = page.locator('[data-testid=payouts]');
  assert.equal(await payouts.locator('tr:has-text("AST-000003"):has-text("送金済み・着金待ち")').count(), 3);
  assert.equal(await payouts.locator('tr:has-text("AST-000001"):has-text("保留中")').count(), 3);
  for (const id of await page.$$eval('[data-confirm]', els => els.map(e => e.dataset.confirm))) { await page.click(`[data-confirm="${id}"]`); await toast(/着金を記録しました/); }
  assert.equal(await payouts.locator('tr:has-text("AST-000003"):has-text("支払済み（模擬）")').count(), 3);
  await shot('p82-07-unrelated-continues', '[data-testid=payouts]');
  await frame('p82-f05-unrelated', '[data-testid=payouts]');
  step('11. unrelated asset AST-000003 trades, distributes and pays out while AST-000001 stays held');

  // 12. Human resume after successor evidence.
  await as('u-seller-farm');
  await go('#/seller');
  const successor = fixtures.bundle.successors.find(s => s.supersedes === fixtures.bundle.packages[0].envelope.package_hash && s.methodology_key === 'NAFT-SYNTHETIC@1');
  await page.click(`[data-import="${successor.envelope.package_hash}"]`);
  await toast(/検証して取り込みました/);
  await as('u-risk');
  await go('#/risk');
  const rv = page.locator('[data-rv]').filter({hasText: 'AST-000001'}).filter({hasText: '再確認待ち'}).first();
  await rv.locator('input[data-reason]').fill('NaFT の後継パッケージを独立ピンで検証済み。合成サンドボックスでの再開判断。');
  await rv.locator('button[data-resume]').click();
  assert.match(await toast(/再開/), /RVR-/);
  assert.equal(await page.locator('[data-testid=frozen-allocations] tbody tr').count(), 0, 'no frozen allocation left');
  await as('u-coop-admin');
  await go('#/coop');
  assert.equal(await payouts.locator('tr:has-text("AST-000001"):has-text("振込予定")').count(), 3, 'held payouts scheduled again');
  await page.click('#btn-execute-payouts'); await toast(/件を処理しました/);
  for (const id of await page.$$eval('[data-confirm]', els => els.map(e => e.dataset.confirm))) { await page.click(`[data-confirm="${id}"]`); await toast(/着金を記録しました/); }
  await as('u-producer-a');
  await go('#/producer');
  // 9,423 (AST-000001) + 2,513 (AST-000003: receipt 5,583.2 -> 5,583 whole yen, pool 5,026, 50%)
  assert.match(await text('[data-testid=kpi-paid]'), /11,936 円/);
  assert.equal(await page.locator('[data-testid=producer-hold]').count(), 0);
  await shot('p82-08-producer-paid');
  await frame('p82-f06-paid');
  step('12. successor imported, human resume, held payouts released and paid (simulated)');

  // Keyboard: an action button works from the keyboard and shows a visible focus ring.
  await as('u-coop-admin');
  await go('#/coop');
  await page.focus('#btn-prepare-payouts'); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');   // keyboard focus, so :focus-visible applies
  const ring = await page.evaluate(() => { const cs = getComputedStyle(document.activeElement); return {id: document.activeElement.id, outline: cs.outlineStyle, width: parseFloat(cs.outlineWidth)}; });
  assert.ok(ring.id === 'btn-prepare-payouts' && ring.outline !== 'none' && ring.width >= 2, JSON.stringify(ring));
  await page.keyboard.press('Enter');
  assert.match(await toast(/振込の指図を/), /件作りました/);
  step('keyboard: focus ring visible and Enter activates the payout action');

  // 375px: no horizontal scroll, touch-sized targets and contrast on the producer and cooperative pages.
  await page.setViewportSize({width: 375, height: 812});
  for (const [who, hash, name] of [['u-producer-a', '#/producer', 'p82-09-mobile-producer'], ['u-coop-admin', '#/coop', 'p82-10-mobile-coop']]) {
    await as(who); await go(hash);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, hash + ' horizontal overflow ' + overflow + 'px');
    const small = await page.evaluate(() => [...document.querySelectorAll('main button, main select, main input, main summary, .nav a')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.height && (r.height < 40 || r.width < 40) && e.type !== 'checkbox'; })
      .map(e => (e.id || e.textContent.trim().slice(0, 12)) + ' ' + Math.round(e.getBoundingClientRect().width) + 'x' + Math.round(e.getBoundingClientRect().height)));
    assert.deepEqual(small, [], hash + ' touch targets under 40px');
    assert.deepEqual(await contrastFailures(), [], hash + ' contrast on mobile');
    await shot(name);
  }
  step('375px: producer and cooperative pages fit, targets >= 40px, contrast >= 4.5:1');

  assert.deepEqual(errors, [], 'browser console/page errors');
  const inv = market.invariants();
  assert.deepEqual(inv.problems, []); assert.equal(inv.ok, true);
  step('no browser errors; ledger, distribution and audit invariants intact');
  console.log('E2E RESULT: ' + passed + ' passed, 0 failed');
} catch (error) {
  console.error('E2E FAILED after ' + passed + ' steps:', error && error.message);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  app.server.close();
}
