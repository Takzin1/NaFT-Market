#!/usr/bin/env node
/**
 * Browser E2E of the P83/P84 reviewer demo, in five scenarios on synthetic data:
 *   1. a yen-denominated (SIM-JPYC) purchase with a JPY display;
 *   2. a NaFT Core node-level change relayed to the market: one asset stops, with its dependency
 *      path drawn, and a provenance-only change is followed up without stopping trading;
 *   3. the Market Research Console: methods A–D on the same scenario, every number read back from
 *      the committed measurement file (measured values only);
 *   4. a settlement race: a quote and a pending settlement taken before a stop; after the human resume
 *      the old quote is refused (epoch fence) and the held settlement is released only by a recorded
 *      decision under the current epoch;
 *   5. recovery: the server is stopped and started again from its file journal; the stopped asset is
 *      still stopped, every decision record and epoch is unchanged, and trading of other assets resumes.
 *   node tests/e2e/reviewer-demo.e2e.mjs [--screenshots docs/screenshots] [--frames dir]
 * Exits 0 on success, 1 on failure, 2 when Playwright/Chromium is unavailable (reported as SKIPPED).
 */
import {createRequire} from 'node:module';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes, createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal} from '../../packages/market-core/journal.mjs';
import {createMarketApp} from '../../apps/market-api/server.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, loadResearchSummary, actorOf} from '../../apps/market-api/sandbox-config.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('playwright')); } catch { console.log('E2E SKIPPED: playwright is not installed'); process.exit(2); }
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const shotsDir = arg('--screenshots'), framesDir = arg('--frames');
for (const d of [shotsDir, framesDir]) if (d) mkdirSync(d, {recursive: true});

const START = Date.parse('2026-12-01T01:00:00Z'), realStart = Date.now();
const clock = () => START + (Date.now() - realStart);
const fixtures = loadNaftFixtures(), research = loadResearchSummary();
assert.ok(research, 'reports/continuum/summary.json is required for the Research Console scenario');
const dataDir = mkdtempSync(join(tmpdir(), 'nftm-reviewer-demo-')), secret = randomBytes(32).toString('hex');
let journal = new FileJournal(dataDir);
let market = new MarketService({tenants: TENANTS, journal, clock});
seedSandbox(market, {level: 'demo', fixtures});
const appFor = m => createMarketApp({market: m, bundle: fixtures.bundle, nodeDelta: fixtures.nodeDelta, research, internalSecret: secret, clock, rateLimit: {capacity: 1000, refill_per_sec: 1000}});
let app = appFor(market);
await new Promise(r => app.server.listen(0, '127.0.0.1', r));
const port = app.server.address().port, base = 'http://127.0.0.1:' + port + '/';
const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: 'demo-' + type + '-' + randomBytes(6).toString('hex')});
/** Everything a restart must keep: assets, epochs, settlements, decisions, re-verifications, ledger balances, journal head. */
const durableDigest = m => createHash('sha256').update(JSON.stringify({
  assets: [...m.s.assets.values()].map(a => [a.asset_id, a.market_status, a.evidence.package_hash]),
  epochs: [...m.s.epochs.entries()].map(([k, v]) => [k, v.epoch, v.provenance_epoch]),
  settlements: [...m.s.settlements.values()].map(s => [s.settlement_id, s.status, s.asset_epoch]),
  decisions: m.controlDecisions().map(d => [d.decision_id, d.record_hash]),
  reverifications: [...m.s.reverifications.values()].map(r => [r.request_id, r.kind, r.status])
}, (k, v) => typeof v === 'bigint' ? v.toString() : v)).digest('hex');

let browser, passed = 0;
const step = label => { passed++; console.log('  ok', passed, label); };
const errors = [];
/** Helpers bound to one page (the reviewer's page, and a second operator page for the race). */
function ui(page) {
  page.on('pageerror', e => errors.push(String(e)));
  // 401: the session token saved before the restart is no longer valid (sessions are not persisted).
  page.on('console', m => { if (m.type() === 'error' && !/status of 401/.test(m.text())) errors.push(m.text()); });
  let lastSeq = 0;
  const hideToast = () => page.evaluate(() => { const t = document.getElementById('toast'); t.className = 'toast'; });
  const toast = async re => {
    try {
      const seq = await page.waitForFunction(([r, last]) => { const t = document.getElementById('toast'), n = Number(t.dataset.seq || 0); return n > last && new RegExp(r).test(t.textContent) ? n : false; }, [re.source, lastSeq], {timeout: 15000, polling: 50});
      lastSeq = await seq.jsonValue();
    } catch (error) { throw new Error('expected toast ' + re + ' but saw: ' + (await page.textContent('#toast'))); }
    const message = await page.textContent('#toast');
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(150);
    return message;
  };
  return {
    page, toast,
    resetToasts: () => { lastSeq = 0; },
    as: async userId => { await page.selectOption('#persona', userId); await toast(/サンドボックスに入りました/); },
    go: async hash => { await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(250); await page.waitForLoadState('networkidle'); },
    shot: async (name, selector, {keepToast = false} = {}) => { if (!shotsDir) return; if (!keepToast) await hideToast(); if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded(); await page.screenshot({path: shotsDir + '/' + name + '.png', fullPage: false}); },
    frame: async (name, selector, {keepToast = false} = {}) => { if (!framesDir) return; if (!keepToast) await hideToast(); if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded(); else await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({path: framesDir + '/' + name + '.png', fullPage: false}); }
  };
}
try {
  try { browser = await chromium.launch(); }
  catch (error) { console.log('E2E SKIPPED: Chromium could not start (' + String(error.message).split('\n')[0] + ')'); process.exit(2); }
  const view = {viewport: {width: 1366, height: 900}, deviceScaleFactor: shotsDir ? 2 : 1};
  const R = ui(await browser.newPage(view));                       // the reviewer's page
  const {page} = R;

  // ---------------------------------------------------------------- 1. yen trade
  await page.goto(base + '#/market');
  await page.waitForSelector('[data-testid=asset-table] tbody tr');
  assert.equal(await page.inputValue('#display-currency'), 'JPY', 'yen display by default');
  await R.frame('r01-market');
  await R.as('u-buyer-food');
  await R.go('#/trade/AST-000003');
  await page.selectOption('#trade-currency', 'SIM-JPYC'); await page.waitForTimeout(250); await page.waitForLoadState('networkidle');
  await page.fill('#order-price', '2800');
  await page.fill('#order-qty', '2');
  await page.click('#btn-quote');
  await page.waitForSelector('[data-testid=quote-total]');
  const quoteText = await page.textContent('[data-testid=quote-total]');
  assert.match(quoteText, /5,616\.8 SIM-JPYC/, 'notional 5,600 + fee 30 bps rounded up');
  assert.match(quoteText, /JPY/);
  await R.shot('p83-01-yen-quote', '[data-testid=quote-total]');
  await R.frame('r02-yen-quote', '[data-testid=quote-total]');
  await page.click('#btn-order');
  assert.match(await R.toast(/件約定しました/), /決済済み（模擬）/);
  step('1. yen trade: SIM-JPYC quote with a JPY display, matched and settled in the simulated ledger');

  // ---------------------------------------------------------------- 2. node-level change: stop with a path, follow-up without a stop
  await R.as('u-admin');
  await R.go('#/impact');
  await page.waitForSelector('[data-testid=node-delta-scenarios]');
  const s02 = page.locator('tr[data-scenario="S02-metadata"]');
  assert.equal(await s02.locator('[data-level=node] .label-diff').count(), 0, 'node-level label equals the ground truth');
  assert.equal(await s02.locator('[data-level=claim] .label-diff').count(), 1, 'claim-level stops a provenance-only change (marked against the ground truth)');
  await R.frame('r03-impact-scenarios', '[data-testid=node-delta-scenarios]');
  await page.click('[data-relay-node="S01-withdraw"]');
  assert.match(await R.toast(/S01-withdraw：停止 1件/), /追跡 0件・継続 3件/);
  const stop = page.locator('[data-asset-decision="AST-000001:STOP"]');
  await stop.waitFor();
  const chain = await stop.locator('.path-chain').innerText();
  for (const kind of ['NaFT のノード', 'クレーム', '証憑パッケージ', '環境資産']) assert.ok(chain.includes(kind), 'path shows ' + kind + ': ' + chain);
  assert.match(await stop.innerText(), /注文の取消 1件/);
  await R.shot('p83-02-impact-stop-path', '[data-asset-decision="AST-000001:STOP"]');
  await R.frame('r04-stop-path', '[data-asset-decision="AST-000001:STOP"]');
  await page.click('[data-relay-node="S02-metadata"]');
  assert.match(await R.toast(/S02-metadata：停止 0件・追跡 1件/), /継続 3件/);
  await page.locator('[data-asset-decision="AST-000002:FOLLOW_UP"]').waitFor();
  assert.match(await page.locator('[data-asset-decision="AST-000002:FOLLOW_UP"]').innerText(), /取引は止めません/);
  await R.frame('r05-follow-up', '[data-asset-decision="AST-000002:FOLLOW_UP"]');
  await R.go('#/market');
  assert.equal(await page.textContent('[data-testid=kpi-suspended]'), '1', 'only the semantically changed asset stops');
  assert.doesNotMatch(await page.textContent('[data-asset=AST-000002]'), /取引停止中/);
  await R.go('#/asset/AST-000001');
  assert.match(await page.textContent('[data-testid=evidence-epoch]'), /^1/);
  step('2. S01 stops AST-000001 with its dependency path; S02 (provenance only) is followed up and AST-000002 keeps trading');

  // ---------------------------------------------------------------- 3. Research Console: A–D on the same scenario, measured only
  await R.go('#/research');
  await page.waitForSelector('[data-testid=method-panel]');
  const core = research.core.find(c => c.n === 1000), sc = core.scenarios.find(x => x.id === 'R-0.05-s1');
  assert.equal(await page.inputValue('#rc-set'), 'core-1000');
  assert.equal(await page.inputValue('#rc-scenario'), 'R-0.05-s1', 'the default is a mixed batch, not the family most favourable to D');
  const shown = {};
  for (const m of ['A', 'B', 'C', 'D']) {
    await page.click('[data-method=' + m + ']');
    await page.waitForSelector('[data-testid=method-panel][data-method=' + m + ']');
    shown[m] = {stops: await page.textContent('[data-testid=rc-stops]'), fp: await page.textContent('[data-testid=rc-fp]'), fn: await page.textContent('[data-testid=rc-fn]')};
    const want = sc.methods[m].market, fmt = v => v.toLocaleString('en-US');
    assert.deepEqual(shown[m], {stops: fmt(want.stops), fp: fmt(want.fp), fn: fmt(want.fn)}, 'method ' + m + ' shows the measured values');
    assert.equal(await page.getAttribute('[data-method=' + m + ']', 'aria-selected'), 'true');
  }
  assert.equal(await page.locator('[data-testid=method-compare] tbody tr').count(), 4);
  assert.ok(await page.locator('[data-testid=d-worse] li').count() >= 2, 'measurements where D did worse are listed');
  const ctime = await page.locator('[data-compare=C]').innerText();
  if (sc.timing_ms.C_full.estimated !== undefined) assert.match(ctime, /推定/, 'an extrapolated C timing is labelled as an estimate');
  await R.shot('p83-03-research-console', '[data-testid=method-panel]');
  await R.frame('r06-research', '[data-testid=method-panel]');
  await page.selectOption('#rc-set', 'scale-deep-10000');
  await page.waitForSelector('[data-testid=fault-table]');
  await R.frame('r07-research-scale', '[data-testid=method-compare]');
  step('3. Research Console: A–D switch on one scenario; every count equals the committed measurement; D\'s unfavourable results listed');

  // ---------------------------------------------------------------- 4. settlement race on AST-000002 (S06: field area corrected)
  const O = ui(await browser.newPage(view));                       // a second operator, acting while the buyer's page stays open
  await O.page.goto(base + '#/market'); await O.page.waitForSelector('[data-testid=asset-table]');
  await R.as('u-buyer-food');
  await R.go('#/trade/AST-000002');
  await page.selectOption('#trade-currency', 'SIM-USDC'); await page.waitForTimeout(250); await page.waitForLoadState('networkidle');
  await page.fill('#order-price', '56.00');
  await page.fill('#order-qty', '40');
  await page.click('#btn-quote');
  await page.waitForSelector('[data-testid=quote-total]');
  const quoteEpoch = market.epochOf('AST-000002');
  // Another buyer matches the lot first; its settlement fails once and is waiting for a retry.
  ex(actorOf('u-admin'), 'SET_SETTLEMENT_FAILURE', {currency: 'SIM-USDC', count: 1});
  const raced = ex(actorOf('u-buyer-trade'), 'PLACE_ORDER', {asset_id: 'AST-000002', side: 'BUY', currency: 'SIM-USDC', price: '56.00', quantity: '40'}).trades[0];
  assert.equal(market.s.settlements.get(raced.settlement_id).status, 'FAILED_RETRYABLE');
  assert.equal(market.s.settlements.get(raced.settlement_id).asset_epoch, quoteEpoch);
  await O.as('u-admin');
  await O.go('#/impact');
  await O.page.click('[data-relay-node="S06-field-area"]');
  assert.match(await O.toast(/S06-field-area：停止 1件/), /継続/);
  const held = O.page.locator('[data-asset-decision="AST-000002:STOP"]');
  await held.waitFor();
  assert.match(await held.innerText(), /決済の保留 1件/);
  assert.equal(market.s.settlements.get(raced.settlement_id).status, 'ON_HOLD');
  await O.shot('p83-04-race-held', '[data-asset-decision="AST-000002:STOP"]');
  await O.frame('r08-race-held', '[data-asset-decision="AST-000002:STOP"]');
  // Human re-verification with NaFT's successor package.
  const successor = fixtures.nodeDelta.scenarios.find(s => s.scenario_id === 'S06-field-area').successors.find(s => s.claim_id === 'NFTM-CLM-0002');
  await O.as('u-seller-farm');
  await O.go('#/seller');
  await O.page.click(`[data-import="${successor.envelope.package_hash}"]`);
  await O.toast(/検証して取り込みました/);
  await O.as('u-risk');
  await O.go('#/risk');
  const rv = O.page.locator('[data-testid=reverifications] tr', {hasText: 'AST-000002'}).filter({has: O.page.locator('button[data-resume]')}).first();
  await rv.locator('input[data-reason]').fill('NaFT の後継パッケージ（圃場面積の訂正）を独立ピンで検証しました。合成サンドボックスでの再開の判断です。');
  await rv.locator('button[data-resume]').click();
  assert.match(await O.toast(/再開/), /RVR-/);
  assert.equal(market.s.assets.get('AST-000002').market_status, 'LISTABLE');
  assert.ok(market.epochOf('AST-000002') > quoteEpoch, 'the stop and the resume moved the epoch');
  // The buyer's page still holds the quote from before the stop: the order with it is refused.
  const ordersBefore = market.s.orders.size;
  await page.click('#btn-order');
  assert.match(await R.toast(/古い見積では注文できません/), /QUOTE_STALE_EPOCH|見積を取り直して/);
  await R.shot('p83-05-race-stale-quote', '#btn-order', {keepToast: true});      // the refusal stays on screen
  await R.frame('r09-stale-quote', '#btn-order', {keepToast: true});
  assert.equal(market.s.orders.size, ordersBefore, 'the refused order left no record');
  // The held settlement is released by a recorded decision under the current epoch.
  await O.as('u-risk');
  await O.go('#/risk');
  const heldRow = O.page.locator('[data-held="' + raced.settlement_id + '"]');
  assert.equal(await heldRow.locator('button[data-release]').isDisabled(), false, 'the asset is listable again, so release is allowed');
  await heldRow.locator('input[data-held-reason]').fill('再確認で再開した後のエポックで、約定時の前提を確認しました。保留を解除して決済します。');
  await heldRow.locator('button[data-release]').click();
  assert.match(await O.toast(new RegExp(raced.settlement_id)), /決済済み（模擬）/);
  assert.equal(market.s.settlements.get(raced.settlement_id).asset_epoch, market.epochOf('AST-000002'), 're-stamped with the current epoch by the decision');
  await O.page.close();
  step('4. settlement race: the pending settlement was held by the stop; the pre-stop quote was refused after the resume; the hold was released under the current epoch');

  // ---------------------------------------------------------------- 5. recovery from the journal, then trading resumes
  const before = {digest: durableDigest(market), head: journal.head, records: journal.count, invariants: market.invariants().ok};
  assert.equal(before.invariants, true);
  await new Promise(r => { app.server.close(r); app.server.closeAllConnections(); });
  journal.close();
  journal = new FileJournal(dataDir);
  market = new MarketService({tenants: TENANTS, journal, clock});      // replays and verifies the hash chain
  app = appFor(market);
  await new Promise(r => app.server.listen(port, '127.0.0.1', r));
  assert.deepEqual({digest: durableDigest(market), head: journal.head, records: journal.count, invariants: market.invariants().ok}, before, 'state after replay equals the state before the stop');
  assert.equal(market.s.assets.get('AST-000001').market_status, 'SUSPENDED', 'a stopped asset is still stopped after the restart');
  await page.goto(base + '#/market'); await page.reload();
  await page.waitForSelector('[data-testid=asset-table] tbody tr');
  R.resetToasts();
  assert.equal(await page.textContent('[data-testid=kpi-suspended]'), '1');
  assert.match(await page.textContent('[data-asset=AST-000001]'), /取引停止中/);
  await R.frame('r10-after-restart');
  await R.as('u-risk');
  await R.go('#/impact');
  await page.waitForSelector('[data-testid=control-decisions] tbody tr');
  assert.equal(await page.locator('[data-testid=control-decisions] tbody tr').count(), 3, 'every decision record survives the restart');
  await R.shot('p83-06-after-restart', '[data-testid=control-decisions]');
  await R.as('u-buyer-food');
  await R.go('#/trade/AST-000001');
  await page.waitForSelector('[data-testid=trade-suspended]');
  await R.go('#/trade/AST-000003');
  await page.selectOption('#trade-currency', 'SIM-JPYC'); await page.waitForTimeout(250); await page.waitForLoadState('networkidle');
  await page.fill('#order-price', '2800');
  await page.fill('#order-qty', '1');
  await page.click('#btn-order');
  assert.match(await R.toast(/件約定しました/), /決済済み（模擬）/);
  await R.frame('r11-trading-resumed');
  step('5. recovery: journal replay reproduces the same state; AST-000001 stays stopped; trading of unaffected assets resumes');

  // Mobile: the two new pages fit 375px.
  await page.setViewportSize({width: 375, height: 812});
  for (const hash of ['#/research', '#/impact']) {
    await R.go(hash);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, hash + ' horizontal overflow ' + overflow + 'px');
  }
  await R.as('u-risk'); await R.go('#/impact');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, 'impact page fits 375px for staff');
  step('375px: the Research Console and the Impact Explorer have no horizontal overflow');

  // The browser logs every refused request. Exactly one is expected: the order with the stale quote (409).
  assert.equal(errors.filter(e => /status of 409/.test(e)).length, 1, 'one intentional refusal');
  assert.deepEqual(errors.filter(e => !/status of 409/.test(e)), [], 'browser console/page errors');
  assert.equal(market.invariants().ok, true);
  const summaryOnDisk = JSON.parse(readFileSync(new URL('../../reports/continuum/summary.json', import.meta.url), 'utf8'));
  assert.equal(summaryOnDisk.schema, research.schema);
  step('no browser errors; ledger conservation and audit chain intact');
  console.log('E2E RESULT: ' + passed + ' passed, 0 failed');
} catch (error) {
  console.error('E2E FAILED after ' + passed + ' steps:', error && error.stack || error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  app.server.close(); app.server.closeAllConnections();
  journal.close();
  rmSync(dataDir, {recursive: true, force: true});
}
