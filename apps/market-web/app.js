// NaFT Market web client. Vanilla ES module; all data comes from the market API.
// Rendering uses DOM nodes and textContent only (no HTML string interpolation).

import {CODE_JA, REASON_JA, STOP_GUIDE_JA, EVENT_JA, ALERT_JA, LEVEL_JA, LIQUIDITY_JA, STATUS_JA, CAT_JA, PAGE_JA,
  DIST_STATUS_JA, ALLOCATION_KIND_JA, ADJUSTMENT_KIND_JA, VALUE_RULE_JA, RAIL_ERROR_JA, HOLDBACK_STATE_JA,
  DECISION_JA, CONTROL_REASON_JA, RESUME_JA, NODE_TYPE_JA, TOUCH_JA, METHOD_JA, TRUTH_JA, FAMILY_JA} from './messages-ja.js';

import {exchangeViews} from './exchange-ui.js';
import {institutionalView} from './institutional-ui.js';
import {settlementViews} from './settlement-ui.js';
import {carbonViews} from './carbon-ui.js';
import {phase3Forms} from './phase3-forms.js';
import {INSTITUTIONAL_JA as INSTITUTIONAL} from './messages-ja.js';

const state = {sessionVersion: 0, token: null, user: null, display: 'JPY', personas: [], status: null, timer: null};
const reasonJa = code => { const base = String(code).split(':')[0]; return (REASON_JA[code] || REASON_JA[base] || code) + (REASON_JA[code] || REASON_JA[base] ? '（' + code + '）' : ''); };
const reasonsJa = list => list.map(reasonJa).join('、');
/** The first stop reason with a user guide sentence, else a general one. */
const stopGuide = reasons => { for (const r of reasons.slice().sort((a, b) => (a === 'MARKET_SUSPENDED') - (b === 'MARKET_SUSPENDED'))) { const g = STOP_GUIDE_JA[r] || STOP_GUIDE_JA[String(r).split(':')[0]]; if (g) return g; } return '取引の条件を満たしていないため、新しい注文を受け付けていません。'; };
/** Thousands separators for decimal strings (no float conversion). */
const num = v => typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v) ? v.replace(/^(-?[0-9]+)/, i => i.replace(/\B(?=([0-9]{3})+(?![0-9]))/g, ',')) : v;
const ja = v => STATUS_JA[v] || v;

// ------------------------------------------------------------------ DOM helpers
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) { if (c === null || c === undefined || c === false) continue; el.append(c instanceof Node ? c : document.createTextNode(String(c))); }
  return el;
}
const svg = (tag, attrs) => { const el = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); return el; };
/** Element.append renders null as text; drop empty children instead. */
const put = (parent, ...nodes) => parent.append(...nodes.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false));
const badge = (text, kind = 'info') => h('span', {class: 'badge ' + kind}, text);
const statusBadge = s => badge(ja(s), ['LISTABLE', 'CURRENT', 'SETTLED', 'FILLED', 'AUTO_REEVALUATED', 'RESOLVED_RESUME', 'AUTO_ELIGIBILITY_RECONFIRMED'].includes(s) ? 'ok' : ['SUSPENDED', 'REVOKED', 'DELISTED', 'FAILED_RETRYABLE', 'ON_HOLD', 'EVIDENCE_REQUIRED'].includes(s) ? 'danger' : ['STALE', 'PARTIALLY_FILLED', 'OPEN', 'PENDING', 'HUMAN_REVIEW_REQUIRED'].includes(s) ? 'warn' : 'info');
const term = (label, explain) => h('span', null, label, h('span', {class: 'explain'}, explain));
const short = hash => hash ? hash.slice(0, 10) + '…' + hash.slice(-6) : '—';
const fmtTime = iso => iso ? new Date(iso).toLocaleString('ja-JP') : '—';
/**
 * headers: 'label' | {label, sub, num}. With opts.stack the table becomes one card per row on
 * narrow screens; each cell carries its column name in data-label for that layout.
 */
function table(headers, rows, opts = {}) {
  if (!rows.length) return h('div', {class: 'empty'}, opts.empty || 'データがありません');
  const text = x => typeof x === 'string' ? x : (x.label || '') + (x.sub ? ' ' + x.sub : '');
  for (const tr of rows) [...tr.children].forEach((td, i) => {
    if (headers[i] !== undefined) td.setAttribute('data-label', text(headers[i]));
    if (opts.stack) { const cell = h('div', {class: 'cell'}); cell.append(...td.childNodes); td.append(cell); }
  });
  return h('div', {class: 'table-wrap' + (opts.stack ? ' stack' : '')}, h('table', {class: opts.class || null, 'data-testid': opts.testid || null},
    h('thead', null, h('tr', null, headers.map(x => typeof x === 'string' ? h('th', {scope: 'col'}, x)            // note: 'str'.sub is a String method, so test the type first
      : h('th', {class: x.num ? 'num' : null, scope: 'col'}, x.label, x.sub ? h('span', {class: 'explain nowrap'}, x.sub) : null)))),
    h('tbody', null, rows)));
}
function toast(message, error = false) {
  const t = document.getElementById('toast');
  t.textContent = message; t.className = 'toast show' + (error ? ' error' : '');
  t.dataset.seq = String(Number(t.dataset.seq || 0) + 1);            // lets tests and assistive tooling tell a new message from an old one
  clearTimeout(t._timer); t._timer = setTimeout(() => { t.className = 'toast'; }, error ? 10000 : 6000);
}
function errorText(e) {
  const base = CODE_JA[e.code] || CODE_JA[String(e.code || '').split(':')[0]] || e.code || '失敗しました';
  const detail = Array.isArray(e.detail) ? '（' + e.detail.join(', ') + '）' : '';
  return base + detail + '（コード：' + (e.code || 'ERROR') + '）';
}

// ------------------------------------------------------------------ API
function newKey() {
  if (crypto.randomUUID) return 'ui-' + crypto.randomUUID();
  const b = new Uint8Array(16); crypto.getRandomValues(b); return 'ui-' + Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}
async function api(method, path, body, {key} = {}) {
  const headers = {accept: 'application/json'};
  if (state.token) headers.authorization = 'Bearer ' + state.token;
  if (method === 'POST') { headers['content-type'] = 'application/json'; headers['idempotency-key'] = key ?? newKey(); }
  const res = await fetch(path, {method, headers, body: method === 'POST' ? JSON.stringify(body || {}) : undefined});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error((data.error && data.error.code) || 'HTTP_' + res.status); err.status = res.status; err.code = data.error && data.error.code; err.detail = data.error && data.error.detail; throw err; }
  return data;
}
/** Runs an action with the button disabled (prevents double submission) and reports the outcome. */
async function act(button, fn, okMessage) {
  const session = state.sessionVersion;
  if (button) button.disabled = true;
  let r;
  try { r = await fn(); }
  catch (e) {
    if (session === state.sessionVersion) toast(errorText(e), true);
    if (button) button.disabled = false;
    return null;
  }
  if (session !== state.sessionVersion) return null;
  let message = '完了しました';
  try { if (okMessage) message = typeof okMessage === 'function' ? okMessage(r) : okMessage; } catch { /* the action succeeded; only the summary text failed */ }
  toast(message);
  await render();
  return r;
}
const has = role => !!state.user && state.user.roles.includes(role);
const needLogin = what => h('div', {class: 'notice warn'}, what + 'には上部の「利用者」からサンドボックスの利用者を選んでください。');

const pendingTradeKeys = new Map();
async function submitTrade(type, path, payload) {
  const session = state.sessionVersion;
  const {organization} = await api('GET', '/api/v1/institutional/me');
  if (session !== state.sessionVersion) throw new Error('SESSION_CHANGED');
  if (!organization?.approval_count) {
    const basis = JSON.stringify([state.user.tenant_id, state.user.user_id, type, payload]);
    const key = pendingTradeKeys.get(basis) ?? newKey();
    pendingTradeKeys.set(basis, key);
    try {
      const response = await api('POST', path, payload, {key});
      pendingTradeKeys.delete(basis);
      return response;
    } catch (error) {
      if (error.status < 500 && error.code !== 'TRANSACTION_RISK_HUMAN_REVIEW') pendingTradeKeys.delete(basis);
      throw error;
    }
  }
  const approval_id = 'SYN-APP-' + newKey().slice(3).toUpperCase();
  await api('POST', '/api/v1/institutional/approvals', {approval_id, command_type: type,
    command_payload: payload, expires_at_ms: Date.now() + 60 * 60 * 1000});
  if (session === state.sessionVersion) location.hash = '#/institutional';
  return {proposal: approval_id};
}
const phase3Ui = {h, api, act, has, needLogin, state, fmtTime, badge, table, submitTrade, ...phase3Forms(h, act)};
const tradingViews = exchangeViews(phase3Ui);
const showInstitutional = institutionalView(phase3Ui);
const settlementPages = settlementViews(phase3Ui);
const carbonPages = carbonViews(phase3Ui);

// ------------------------------------------------------------------ status strip
async function renderStatus() {
  try { state.status = await api('GET', '/api/v1/market/status'); } catch { return; }
  const s = state.status, strip = document.getElementById('status-strip');
  strip.replaceChildren(
    s.halted ? badge('市場：緊急停止中（' + s.halt_reason + '）', 'danger') : badge('市場：稼働中（研究用サンドボックス）', 'ok'),
    badge('決済方式：' + (s.settlement_mode === 'SIMULATED' ? '模擬決済のみ' : s.settlement_mode), 'syn'),
    ...Object.values(s.pricing_health).map(p => badge(p.currency + ' の価格情報：' + (p.status === 'OK' ? '正常' : '停止中（' + p.reasons.join(', ') + '）'), p.status === 'OK' ? 'ok' : 'danger')),
    s.feeds.fx ? h('span', {class: 'muted fx-note', title: s.feeds.fx.source}, 'USD/JPY 仮定値 ' + s.feeds.fx.rate + '（市場データではありません・期限 ' + fmtTime(s.feeds.fx.expires_at) + '）') : badge('為替仮定値なし', 'danger'),
    ...s.sources.filter(x => x.gap_open).map(x => badge('変更イベントの欠落：' + x.source + ' #' + x.missing.join(','), 'danger')));
}

// ------------------------------------------------------------------ views
function priceCell(book, display) {
  if (!book.best_ask) return '—';
  const est = book.best_ask_display && book.best_ask_display[display];
  return h('span', null, h('span', {class: 'nowrap'}, num(book.best_ask)), est && display !== undefined ? h('span', {class: 'explain nowrap'}, '≈ ' + num(est) + ' ' + state.display + '（推計）') : null);
}
async function renderMarket(view) {
  const filters = {category: sessionStorage.getItem('f-cat') || '', q: sessionStorage.getItem('f-q') || ''};
  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  const {assets} = await api('GET', '/api/v1/market/assets' + (qs ? '?' + qs : ''));
  const cat = h('select', {id: 'filter-category', onchange: e => { sessionStorage.setItem('f-cat', e.target.value); render(); }}, h('option', {value: ''}, 'すべてのカテゴリ'),
    Object.entries(CAT_JA).map(([k, v]) => h('option', {value: k, selected: filters.category === k}, v)));
  const search = h('input', {id: 'filter-q', type: 'search', placeholder: '名称・地域・方法論で検索', value: filters.q});
  const listed = assets.filter(a => a.tradability.tradable).length, suspended = assets.filter(a => a.market_status === 'SUSPENDED').length;
  put(view, 
    h('h1', null, 'マーケット概要'),
    h('p', {class: 'lead'}, '一次産業と自然資本の環境価値（すべて合成データ）を、根拠の証憑と再確認の状態とあわせて一覧します。価格は模擬の決済単位で、表示通貨での金額は仮定の為替による推計です。'),
    h('div', {class: 'grid three'},
      h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '登録資産（合成）'), h('b', {'data-testid': 'kpi-assets'}, String(assets.length))),
      h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '取引可能'), h('b', null, String(listed))),
      h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '取引停止中（再確認待ち）'), h('b', {'data-testid': 'kpi-suspended'}, String(suspended)))),
    h('div', {class: 'card', style: null},
      h('div', {class: 'toolbar'}, h('label', {class: 'field'}, 'カテゴリ', cat), h('label', {class: 'field'}, '検索', search),
        h('button', {class: 'secondary', onclick: () => { sessionStorage.setItem('f-q', search.value.slice(0, 80)); render(); }}, '検索')),
      table(['資産', 'カテゴリ', '方法論・ビンテージ', '地域', {label: '最良売気配', sub: 'SIM-USDC', num: true}, {label: '最良売気配', sub: 'SIM-JPYC', num: true}, {label: '最良売気配', sub: 'SIM-JPY（円）', num: true}, '直近約定', '状態', ''],
        assets.map(a => h('tr', {'data-asset': a.asset_id},
          h('td', null, h('a', {href: '#/asset/' + a.asset_id}, a.title), h('span', {class: 'explain'}, a.asset_id + ' · ', badge('合成資産', 'syn'))),
          h('td', null, CAT_JA[a.category]), h('td', null, a.methodology_key, h('span', {class: 'explain'}, String(a.vintage) + '年')), h('td', null, a.country + ' ' + a.region),
          h('td', {class: 'num'}, priceCell(a.books['SIM-USDC'], state.display)), h('td', {class: 'num'}, priceCell(a.books['SIM-JPYC'], state.display)), h('td', {class: 'num'}, priceCell(a.books['SIM-JPY'], state.display)),
          h('td', {class: 'nowrap'}, a.last_trade ? num(a.last_trade.price) + ' ' + a.last_trade.currency : '約定なし'),
          h('td', null, statusBadge(a.market_status), a.tradability.tradable ? null : h('span', {class: 'explain', 'data-testid': 'suspension-reason'}, reasonsJa(a.tradability.reasons))),
          h('td', null, h('a', {class: 'btn-link', href: '#/trade/' + a.asset_id, 'aria-label': a.title + ' を取引'}, '取引'))
        )), {testid: 'asset-table', empty: '資産がありません', stack: true})));
}

function chart(trades) {
  const points = trades.slice().reverse();
  if (points.length < 2) return h('div', {class: 'empty'}, points.length ? '約定が1件のみのため推移図は表示しません（約定価格：' + points[0].price + '）' : 'この通貨での約定履歴はまだありません');
  const prices = points.map(t => Number(t.price)), min = Math.min(...prices), max = Math.max(...prices), span = max - min || 1, W = 600, H = 160;
  const el = svg('svg', {class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '約定価格の推移（サンドボックスの実約定のみ）'});
  const coords = prices.map((p, i) => [20 + i * (W - 40) / (prices.length - 1), H - 20 - (p - min) / span * (H - 40)]);
  el.append(svg('polyline', {points: coords.map(c => c.join(',')).join(' '), fill: 'none', stroke: '#1f8a5b', 'stroke-width': 2.5}));
  for (const [x, y] of coords) el.append(svg('circle', {cx: x, cy: y, r: 3, fill: '#0f3d2e'}));
  const label = (text, y) => { const t = svg('text', {x: 4, y, 'font-size': 11, fill: '#44536a'}); t.textContent = text; return t; };
  el.append(label('高 ' + max, 14), label('安 ' + min, H - 4));
  return h('div', null, el, h('p', {class: 'explain'}, '描画のみ浮動小数点を使用しています。記録された約定価格は正確な10進数です。'));
}
async function renderTrade(view, assetId) {
  const {assets} = await api('GET', '/api/v1/market/assets');
  if (!assetId) assetId = (assets.find(a => a.tradability.tradable) || assets[0] || {}).asset_id;
  if (!assetId) { put(view, h('h1', null, '取引'), h('div', {class: 'empty'}, '資産がありません')); return; }
  const currency = sessionStorage.getItem('trade-cur') || 'SIM-USDC';
  const [{asset}, book, {trades}] = await Promise.all([api('GET', '/api/v1/market/assets/' + assetId), api('GET', '/api/v1/market/orderbook/' + assetId + '?currency=' + currency), api('GET', '/api/v1/market/trades?asset_id=' + assetId)]);
  const picker = h('select', {id: 'trade-asset', onchange: e => { location.hash = '#/trade/' + e.target.value; }}, assets.map(a => h('option', {value: a.asset_id, selected: a.asset_id === assetId}, a.asset_id + ' ' + a.title)));
  const curSel = h('select', {id: 'trade-currency', onchange: e => { sessionStorage.setItem('trade-cur', e.target.value); render(); }}, ['SIM-USDC', 'SIM-JPYC', 'SIM-JPY'].map(c => h('option', {value: c, selected: c === currency}, c === 'SIM-JPY' ? 'SIM-JPY（模擬の円）' : c)));
  let side = 'BUY';
  const price = h('input', {id: 'order-price', inputmode: 'decimal', placeholder: '例 14.20', value: book.asks[0] && side === 'BUY' ? book.asks[0].price : ''});
  const qty = h('input', {id: 'order-qty', inputmode: 'decimal', placeholder: asset.divisible ? '例 10' : '全数量 ' + asset.quantity_total, value: asset.divisible ? '' : asset.quantity_total});
  const quoteBox = h('div', {'data-testid': 'quote-box'});
  let quote = null;
  const buyBtn = h('button', {class: 'active buy-side', type: 'button'}, '買い'), sellBtn = h('button', {class: 'sell-side', type: 'button'}, '売り（出品）');
  const setSide = s => { side = s; buyBtn.className = s === 'BUY' ? 'active buy-side' : 'buy-side'; sellBtn.className = s === 'SELL' ? 'active sell-side' : 'sell-side'; quote = null; quoteBox.replaceChildren(); };
  buyBtn.addEventListener('click', () => setSide('BUY')); sellBtn.addEventListener('click', () => setSide('SELL'));
  const quoteBtn = h('button', {class: 'secondary', id: 'btn-quote', type: 'button', onclick: async () => {
    try {
      const r = await api('POST', '/api/v1/quotes', {asset_id: assetId, side, currency, quantity: qty.value.trim(), ...(price.value.trim() ? {limit_price: price.value.trim()} : {})});
      quote = r.result;
      quoteBox.replaceChildren(h('div', {class: 'quote'},
        h('b', null, '決済見積（参考・申込ではありません）'),
        h('dl', {class: 'kv'},
          h('dt', null, '約定可能数量（見積時点）'), h('dd', null, quote.executable_quantity_estimate + ' / ' + quote.quantity + '（' + (LIQUIDITY_JA[quote.liquidity] || quote.liquidity) + '）'),
          h('dt', null, '想定約定代金'), h('dd', null, num(quote.estimated_notional) + ' ' + currency),
          h('dt', null, '手数料'), h('dd', null, num(quote.fee) + ' ' + currency + '（' + quote.fee_bps + ' bps、切り上げ）'),
          h('dt', null, '最終支払見積額'), h('dd', {'data-testid': 'quote-total'}, h('b', null, num(quote.estimated_total) + ' ' + currency), h('span', {class: 'explain'}, '≈ ' + (num(quote.display_values[state.display]) || '—') + ' ' + state.display + '（仮定為替による推計）')),
          h('dt', null, 'ペッグ乖離'), h('dd', null, quote.peg_deviation_bps === null ? '—' : quote.peg_deviation_bps + ' bps'),
          h('dt', null, '価格の出所'), h('dd', {class: 'small'}, quote.price_source),
          h('dt', null, '有効期限・信頼度'), h('dd', null, fmtTime(quote.quote_expires_at) + ' ・ 信頼度 ' + (LEVEL_JA[quote.quote_confidence] || quote.quote_confidence)),
          h('dt', null, '現在決済可能か'), h('dd', null, quote.settlement_allowed_now ? badge('可能', 'ok') : badge('不可（' + (quote.pricing_health.reasons.join(', ') || '資産または市場の状態') + '）', 'danger')))));
    } catch (e) { toast(errorText(e), true); }
  }}, '見積を取得');
  const orderBtn = h('button', {class: 'buy', id: 'btn-order', type: 'button', onclick: e => act(e.target, async () => {
    const body = {asset_id: assetId, side, currency, price: price.value.trim(), quantity: qty.value.trim()};
    if (quote && quote.side === side && quote.quantity === body.quantity && quote.currency === currency) body.quote_id = quote.quote_id;
    return submitTrade('PLACE_ORDER', '/api/v1/orders', body);
  }, r => r.proposal ? INSTITUTIONAL.proposalSent : r.result.trades.length ? r.result.trades.length + '件約定しました（' + r.result.trades.map(t => t.price + '×' + t.quantity + ' ' + ja(t.settlement_status)).join('、') + '）' : '注文を受け付けました（' + ja(r.result.order.status) + '）')}, 'この内容で注文する');
  const bookTable = (rows, cls) => table([{label: '価格', num: true}, {label: '数量', num: true}, ''], rows.map(r => h('tr', null, h('td', {class: 'num price'}, num(r.price)), h('td', {class: 'num'}, r.remaining), h('td', null, r.own ? badge('自社', 'info') : ''))), {class: cls, empty: '注文なし'});
  put(view, 
    h('h1', null, '取引'),
    h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '資産', picker), h('label', {class: 'field'}, '決済通貨', curSel), h('a', {href: '#/asset/' + assetId}, '資産の詳細と証憑を見る')),
    asset.tradability.tradable ? null : h('div', {class: 'notice danger', 'data-testid': 'trade-suspended'}, h('b', null, 'この資産は現在取引停止中です。'), ' ' + stopGuide(asset.tradability.reasons),
      h('span', {class: 'explain'}, '理由：' + reasonsJa(asset.tradability.reasons) + (asset.suspension ? ' ／ 変更イベント：' + asset.suspension.reasons.map(r => (EVENT_JA[r.event_type] || r.event_type) + '（' + ja(r.classification) + '）').join('、') : ''))),
    h('div', {class: 'grid two'},
      h('div', {class: 'card'}, h('h2', null, asset.title), h('p', {class: 'small muted'}, asset.methodology_key + ' ・ ' + asset.vintage + '年 ・ ' + asset.region + ' ・ ' + (asset.divisible ? '分割可能ロット（部分約定可）' : '分割不可ロット（全数量のみ）')),
        h('h3', null, '約定価格の推移（' + currency + '）'), chart(trades.filter(t => t.currency === currency)),
        h('h3', null, '注文板（' + currency + '）'),
        h('div', {class: 'split'}, h('div', {class: 'bids'}, h('b', {class: 'small'}, '買い気配'), bookTable(book.bids, 'bids')), h('div', {class: 'asks'}, h('b', {class: 'small'}, '売り気配'), bookTable(book.asks, 'asks')))),
      h('div', {class: 'card'}, h('h2', null, '注文'),
        !state.user ? needLogin('注文') : h('div', null,
          h('div', {class: 'segmented'}, buyBtn, sellBtn),
          h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '指値（1 ' + asset.unit + 'あたり ' + currency + '）', price), h('label', {class: 'field'}, '数量（' + asset.unit + '）', qty)),
          h('div', {class: 'row-actions'}, quoteBtn, orderBtn), quoteBox,
          h('p', {class: 'explain'}, '約定は価格優先・時間優先で、待機中の注文の価格で成立します。同じ組織どうしの注文は約定しません（自己取引防止）。決済は内部台帳上の模擬単位で行われ、実際の送金はありません。')))),
    h('div', {class: 'card'}, h('h2', null, '約定履歴（この資産）'),
      table(['約定ID', '通貨', {label: '価格', num: true}, {label: '数量', num: true}, '決済', '日時'], trades.map(t => h('tr', null, h('td', {class: 'mono id'}, t.trade_id), h('td', null, t.currency), h('td', {class: 'num'}, num(t.price)), h('td', {class: 'num'}, t.quantity), h('td', null, statusBadge(t.settlement_status)), h('td', null, fmtTime(t.executed_at)))),
        {testid: 'trade-history', empty: 'まだ約定はありません', stack: true})));
}

async function renderAsset(view, assetId) {
  const path = '/api/v1/market/assets/' + encodeURIComponent(assetId);
  const [{asset: a}, {profile}] = await Promise.all([api('GET', path), api('GET', path + '/profile')]);
  const row = (label, explain, value) => [h('dt', null, term(label, explain)), h('dd', null, value)];
  put(view, h('h1', null, a.title), h('p', {class: 'lead'}, a.asset_id + ' ・ ', badge('合成資産（研究用サンドボックス）', 'syn'), ' ', statusBadge(a.market_status)),
    h('div', {class: 'notice'}, h('b', null, '研究用推計値と取引可能な合成資産は別物です。'), ' この資産の数量は登録者が宣言した合成の数量で、NaFT の研究推計値から作られていません（research_estimate：' + a.research_estimate.status + '）。正式な認証・登録簿上の発行・法的権利を示すものではありません。'),
    a.suspension ? h('div', {class: 'notice danger', 'data-testid': 'asset-suspension'}, h('b', null, '取引停止中：'), stopGuide(a.tradability.reasons), h('br'), a.suspension.reasons.map(r => (EVENT_JA[r.event_type] || r.event_type) + ' ' + r.event_type + '（' + ja(r.classification) + (r.safe_mode ? '・安全側停止 ' + r.safe_mode : '') + '）').join('、'), h('br'), '再確認の依頼：' + (a.open_reverifications.join(', ') || 'なし')) : null,
    h('div', {class: 'grid two'},
      h('div', {class: 'card'}, h('h2', null, '状態（それぞれ独立に管理）'), h('dl', {class: 'kv'},
        row('取引可能性', 'すべての状態から導出', a.tradability.tradable ? badge('取引可能', 'ok') : h('span', null, badge('取引不可', 'danger'), ' ' + reasonsJa(a.tradability.reasons))),
        row('認証状態', '正式な認証制度による認証', statusBadge(a.certification_status)),
        row('登録簿上の発行', '合成レジストリの模擬状態', statusBadge(a.registry_issuance_status)),
        row('権利確認', '模擬確認。法的な権原確認ではありません', h('span', null, statusBadge(a.legal_rights_status), ' 期限 ' + fmtTime(a.rights_expires_at))),
        row('償却', 'サンドボックス内の模擬償却', h('span', null, statusBadge(a.retirement_status), ' ' + a.retired_quantity + ' / ' + a.quantity_total + ' ' + a.unit)),
        row('二重計上リスク', '同じ研究Claimを複数資産に使わない', statusBadge(a.double_counting_risk)),
        row('最後の再確認', '証憑を再確認して取引を再開した日時', fmtTime(a.last_reverified_at)),
        row('リスクフラグ', '', a.risk_flags.length ? a.risk_flags.join(', ') : 'なし'))),
      h('div', {class: 'card'}, h('h2', null, '属性'), h('dl', {class: 'kv'},
        row('カテゴリ', 'カテゴリ登録は方法論対応を意味しません', CAT_JA[a.category]),
        row('数量', a.divisible ? '分割可能（部分約定可）' : '分割不可（全数量のみ）', a.quantity_total + ' ' + a.unit),
        row('国・地域', '', a.country + ' ' + a.region), row('ビンテージ', '', String(a.vintage)),
        row('方法論・版', '完全一致の版で固定', h('span', {class: 'mono'}, a.methodology_key)),
        row('プロジェクトID', '', a.project_id), row('恒久圃場参照', '圃場IDの擬似化参照。座標は保持しません', h('span', {class: 'mono'}, a.permanent_field_ref || '—')),
        row('登録簿ID・シリアル', '合成レジストリ', h('span', {class: 'mono'}, a.registry.registry_id + ' / ' + a.registry.registry_serial)),
        row('参考価格', '利用者が入力した仮定値。市場価格ではありません', a.reference_price ? a.reference_price.value + ' JPY（' + a.reference_price.kind + '）' : '—'),
        row('出品者', '', a.seller_display_name)))),
    h('div', {class: 'card'}, h('h2', null, '証憑（NaFT dMRV Core）'), h('dl', {class: 'kv'},
      row('研究Claim ID', 'NaFT の研究上の評価単位', h('span', {class: 'mono'}, a.evidence.research_claim_id)),
      row('証憑パッケージ', 'SHA-256（正規化JSON）', h('a', {class: 'mono', href: '#/evidence/' + a.evidence.package_hash, 'data-testid': 'evidence-link'}, a.evidence.package_hash)),
      row('パッケージ状態', '', h('span', null, statusBadge(a.evidence.status), ' ', a.evidence.eligible ? badge('取引適格', 'ok') : badge('不適格', 'danger'), ' ', a.evidence.evaluation_status ? ja(a.evidence.evaluation_status) : '')),
      row('証憑の履歴', '再確認で後継のパッケージに付け替えた履歴', h('ol', null, a.evidence.history.map(x => h('li', {class: 'small'}, h('span', {class: 'mono'}, short(x.package_hash)), ' ' + fmtTime(x.linked_at) + ' ' + x.reason))))),
      row('証憑のエポック', '取引の可否に関わる変更のたびに1つ進みます。古いエポックで出した見積もりや注文は使えません', h('span', {class: 'mono', 'data-testid': 'evidence-epoch'}, String(a.evidence_epoch ?? 0) + '（来歴 ' + String(a.provenance_epoch ?? 0) + '）')),
      h('p', {class: 'explain'}, 'ハッシュの一致は、取り込んだバイト列が独立に固定した値と同じであることだけを示します。観測の真正性・科学的妥当性・権利保有の証明ではありません。')),
    h('p', null, h('a', {href: '#/trade/' + a.asset_id}, 'この資産を取引する →'), (has('RISK_OFFICER') || has('MARKET_ADMIN')) ? h('span', null, '　', h('a', {href: '#/impact/' + a.asset_id}, '証憑の変更がこの資産に届く経路を見る →')) : null));
  const labels = {credit_serial_number: '合成の登録番号', methodology_id: '方法論', methodology_version: '方法論の版',
    verification_status: '認証状態', registry_status: '模擬登録簿の状態', rights_status: '模擬の権利確認',
    ownership_status: '模擬台帳の保有状態', retirement_status: '模擬償却の状態', trading_eligibility: '取引の可否'};
  const source = {MARKET_INTERNAL: '市場の内部記録', SYNTHETIC_REGISTRY_MOCK: '模擬登録簿', NAFT_INTERNAL_RESEARCH: 'NaFTの研究評価'};
  put(view, h('section', {class: 'card'},
    h('h2', null, '制度・登録簿の参照'), h('p', {class: 'muted'}, '模擬台帳と登録簿の参照です。実際の認証や権利を証明する記録ではありません。'),
    table(['項目', '値', '出所'], profile.attributes.filter(attr => Object.hasOwn(labels, attr.key)).map(attr =>
      h('tr', null, h('td', null, labels[attr.key]), h('td', {class: 'mono'}, STATUS_JA[attr.value] ?? attr.value ?? '—'), h('td', null, source[attr.source]))),
    {stack: true}),
    h('div', {class: 'row-actions'}, h('a', {class: 'btn-link', href: '#/exchange/' + a.asset_id}, INSTITUTIONAL.fixed),
      h('a', {class: 'btn-link', href: '#/rfq/' + a.asset_id}, INSTITUTIONAL.rfq))));

}

async function renderSeller(view) {
  put(view, h('h1', null, '出品管理'), h('p', {class: 'lead'}, '証憑の取り込み（検証）、合成資産の登録、出品と販売状況を管理します。'));
  if (!has('SELLER')) { put(view, needLogin('出品管理（出品者の利用者）')); return; }
  const [catalog, {evidence}, portfolio, {assets}] = await Promise.all([api('GET', '/api/v1/evidence/catalog'), api('GET', '/api/v1/evidence'), api('GET', '/api/v1/portfolio'), api('GET', '/api/v1/market/assets')]);
  const mine = assets.filter(a => a.seller_display_name && evidence.some(e => e.package_hash === a.evidence.package_hash));
  const usable = evidence.filter(e => e.status === 'CURRENT' && e.kind === 'NAFT_COMPILER_PACKAGE' && !assets.some(a => a.evidence.research_claim_id === e.claim_ids[0] && a.market_status !== 'DELISTED'));
  const pkgSel = h('select', {id: 'reg-package'}, usable.map(e => h('option', {value: e.package_hash}, e.claim_ids[0] + ' ・ ' + e.methodology_key + ' ・ ' + short(e.package_hash))));
  const f = {title: h('input', {id: 'reg-title', value: '合成 環境価値ロット', maxlength: 120}), category: h('select', {id: 'reg-category'}, Object.entries(CAT_JA).map(([k, v]) => h('option', {value: k}, v))),
    quantity: h('input', {id: 'reg-quantity', value: '10', inputmode: 'decimal'}), serial: h('input', {id: 'reg-serial', value: 'SYN-UI-' + Date.now().toString(36).toUpperCase()}),
    region: h('input', {id: 'reg-region', value: '合成 地域'}), vintage: h('input', {id: 'reg-vintage', value: '2026', inputmode: 'numeric'}), divisible: h('input', {id: 'reg-divisible', type: 'checkbox', checked: true}),
    ref: h('input', {id: 'reg-ref', value: '2000', inputmode: 'numeric'})};
  put(view, 
    h('div', {class: 'card'}, h('h2', null, '1. NaFT 証憑パッケージの取り込み'),
      h('p', {class: 'small muted'}, 'ソース：' + catalog.source_repository + ' @ ' + (catalog.source_commit || '').slice(0, 12) + '。取り込み時に、スキーマ、SHA-256、独立経路で固定したハッシュとソースコミット、方法論の版、証憑マニフェスト、来歴グラフ、人の判断の結び付きを検査します。'),
      table(['研究Claim', '方法論', '評価', '前の版', '状態', ''], catalog.packages.map(p => h('tr', null,
        h('td', {class: 'mono'}, p.claim_id), h('td', null, p.methodology_key), h('td', null, statusBadge(p.evaluation_status)), h('td', {class: 'mono'}, p.supersedes ? short(p.supersedes) : '—'),
        h('td', null, p.imported ? badge('取り込み済み', 'ok') : badge('未取り込み', 'info')),
        h('td', null, p.imported ? '' : h('button', {class: 'small', 'data-import': p.package_hash, onclick: e => act(e.target, () => api('POST', '/api/v1/evidence/import', {bundle_package_hash: p.package_hash}),
          r => '検証して取り込みました（' + r.result.checks.filter(c => c.pass).length + '/' + r.result.checks.length + ' 項目合格）' + (r.result.progressed_reverifications.length ? '・自動再開 ' + r.result.progressed_reverifications.length + '件' : ''))}, '検証して取り込む')))), {testid: 'evidence-catalog'})),
    h('div', {class: 'card'}, h('h2', null, '2. 合成資産の登録'),
      h('div', {class: 'notice'}, '数量は研究推計値から自動計算されません。登録者が宣言する合成の数量です。1つの研究Claimに有効な資産は1つだけです（二重計上防止）。'),
      usable.length ? h('div', null, h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '証憑パッケージ', pkgSel), h('label', {class: 'field'}, 'カテゴリ', f.category), h('label', {class: 'field'}, '名称', f.title)),
        h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '数量（tCO2e・整数）', f.quantity), h('label', {class: 'field'}, '合成シリアル', f.serial), h('label', {class: 'field'}, '地域', f.region), h('label', {class: 'field'}, 'ビンテージ', f.vintage),
          h('label', {class: 'field'}, '参考価格 JPY（仮定値）', f.ref), h('label', {class: 'field'}, '分割可能', f.divisible)),
        h('button', {id: 'btn-register', onclick: e => act(e.target, () => {
          const e2 = evidence.find(x => x.package_hash === pkgSel.value);
          return api('POST', '/api/v1/assets', {category: f.category.value, title: f.title.value, quantity: f.quantity.value.trim(), quantity_decimals: 0, unit: 'tCO2e', country: 'JP', region: f.region.value, vintage: Number.parseInt(f.vintage.value, 10),
            project_id: 'PRJ-SYN-UI', registry_serial: f.serial.value.trim(), divisible: f.divisible.checked, reference_price_jpy: f.ref.value.trim() || undefined,
            evidence: {kind: 'NAFT_COMPILER_PACKAGE', package_hash: e2.package_hash, research_claim_id: e2.claim_ids[0]}});
        }, r => r.result.asset.asset_id + ' を登録しました')}, '合成資産を登録')) : h('div', {class: 'empty'}, '登録に使える取り込み済みパッケージがありません（取り込むか、既存資産を確認してください）')),
    h('div', {class: 'card'}, h('h2', null, '3. 出品・販売状況'),
      table(['注文', '資産', '売買', {label: '価格', num: true}, {label: '残数量', num: true}, '状態', ''], portfolio.orders.map(o => h('tr', null, h('td', {class: 'mono id'}, o.order_id + (o.listing_id ? ' / ' + o.listing_id : '')), h('td', {class: 'nowrap'}, o.asset_id),
        h('td', null, o.side === 'SELL' ? '売り（出品）' : '買い'), h('td', {class: 'num nowrap'}, num(o.price) + ' ' + o.currency), h('td', {class: 'num'}, o.remaining + ' / ' + o.quantity), h('td', null, statusBadge(o.status), o.cancel_reason ? h('span', {class: 'explain'}, reasonJa(o.cancel_reason)) : null),
        h('td', null, ['OPEN', 'PARTIALLY_FILLED'].includes(o.status) ? h('button', {class: 'small secondary', onclick: e => act(e.target, () => api('POST', '/api/v1/orders/' + o.order_id + '/cancel', {}), '取り消しました')}, '取消') : ''))), {stack: true}),
      h('h3', null, '決済履歴'), settlementTable(portfolio.settlements)),
    h('div', {class: 'card'}, h('h2', null, '自社が登録した資産'),
      table(['資産', '状態', '権利確認', ''], mine.map(a => h('tr', null, h('td', null, h('a', {href: '#/asset/' + a.asset_id}, a.asset_id + ' ' + a.title)), h('td', null, statusBadge(a.market_status)), h('td', null, statusBadge(a.legal_rights_status)),
        h('td', null, a.legal_rights_status !== 'MOCK_RIGHTS_CONFIRMED' ? h('button', {class: 'small', onclick: e => act(e.target, () => api('POST', '/api/v1/assets/' + a.asset_id + '/reconfirm-rights', {}), '模擬権利確認を更新しました')}, '模擬権利確認を更新') : ''))))));
}
function settlementTable(rows) {
  return table(['決済ID', '資産', '通貨', {label: '買い手支払', num: true}, {label: '売り手受取', num: true}, {label: '手数料', num: true}, '状態', ''], rows.map(s => h('tr', null,
    h('td', {class: 'mono id'}, s.settlement_id), h('td', {class: 'nowrap'}, s.asset_id), h('td', null, s.currency), h('td', {class: 'num'}, num(s.buyer_pays)), h('td', {class: 'num'}, num(s.seller_receives)), h('td', {class: 'num'}, num(s.fees)),
    h('td', null, statusBadge(s.status), s.status === 'ON_HOLD' && s.attempts.length ? h('span', {class: 'explain'}, reasonJa(s.attempts[s.attempts.length - 1].reason)) : null), h('td', null, s.status === 'FAILED_RETRYABLE' ? h('button', {class: 'small', onclick: e => act(e.target, () => api('POST', '/api/v1/settlements/simulate', {settlement_id: s.settlement_id}), r => '模擬決済：' + ja(r.result.settlement.status))}, '模擬決済を再試行') : ''))),
    {testid: 'settlements', empty: '決済はありません', stack: true});
}

async function renderPortfolio(view) {
  put(view, h('h1', null, PAGE_JA.portfolio));
  if (!state.user) { put(view, needLogin('保有と残高の確認')); return; }
  const p = await api('GET', '/api/v1/portfolio');
  const assetSel = h('select', {id: 'retire-asset'}, p.holdings.filter(x => x.available !== '0').map(x => h('option', {value: x.asset_id}, x.asset_id + ' ' + x.title + '（' + x.available + '）')));
  const retireQty = h('input', {id: 'retire-qty', value: '1', inputmode: 'decimal'}), note = h('input', {id: 'retire-note', value: '合成 サンドボックス償却', maxlength: 200});
  put(view, h('p', {class: 'lead'}, state.user.display_name + '（' + p.tenant_id + '）の保有・残高・取引履歴です。'),
    h('div', {class: 'grid three'}, Object.entries(p.wallet).map(([code, b]) => h('div', {class: 'card tight kpi', 'data-testid': 'wallet-' + code},
      h('span', {class: 'muted small'}, code + ' 利用可能'), h('b', null, num(b.available)), h('span', {class: 'explain'}, '拘束中 ' + num(b.reserved) + ' ・ ' + b.label)))),
    h('div', {class: 'card'}, h('h2', null, '保有資産'), table(['資産', {label: '利用可能', num: true}, {label: '拘束中（出品中）', num: true}, '状態'], p.holdings.map(x => h('tr', null, h('td', null, h('a', {href: '#/asset/' + x.asset_id}, x.asset_id + ' ' + x.title)),
      h('td', {class: 'num'}, x.available + ' ' + x.unit), h('td', {class: 'num'}, x.reserved), h('td', null, statusBadge(x.market_status)))), {testid: 'holdings', empty: '保有資産はありません', stack: true})),
    h('div', {class: 'card'}, h('h2', null, '模擬償却'), h('p', {class: 'small muted'}, 'サンドボックス内の償却記録です。登録簿上の償却ではありません。'),
      p.holdings.some(x => x.available !== '0') ? h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '資産', assetSel), h('label', {class: 'field'}, '数量', retireQty), h('label', {class: 'field'}, '受益者メモ', note),
        h('button', {onclick: e => act(e.target, () => submitTrade('RETIRE', '/api/v1/retirements/simulate', {asset_id: assetSel.value, quantity: retireQty.value.trim(), beneficiary_note: note.value}), r => r.proposal ? INSTITUTIONAL.proposalSent : r.result.retirement.retirement_id + '（模擬償却）を記録しました')}, '模擬償却する')) : h('div', {class: 'empty'}, '償却できる保有はありません'),
      table(['償却ID', '資産', {label: '数量', num: true}, 'メモ', '状態'], p.retirements.map(r => h('tr', null, h('td', {class: 'mono'}, r.retirement_id), h('td', null, r.asset_id), h('td', {class: 'num'}, r.quantity), h('td', null, r.beneficiary_note), h('td', {class: 'small'}, r.status))), {empty: '償却履歴はありません'})),
    h('div', {class: 'card'}, h('h2', null, '約定履歴'), table(['約定ID', '資産', '自社', {label: '価格', num: true}, {label: '数量', num: true}, '決済', '日時'], p.trades.map(t => h('tr', null, h('td', {class: 'mono id'}, t.trade_id), h('td', {class: 'nowrap'}, t.asset_id), h('td', null, t.my_side === 'BUY' ? '買い' : '売り'),
      h('td', {class: 'num nowrap'}, num(t.price) + ' ' + t.currency), h('td', {class: 'num'}, t.quantity), h('td', null, statusBadge(t.settlement_status)), h('td', null, fmtTime(t.executed_at)))), {testid: 'my-trades', empty: '約定はありません', stack: true})),
    h('div', {class: 'card'}, h('h2', null, '決済'), settlementTable(p.settlements)),
    h('div', {class: 'card'}, h('h2', null, '注文'), table(['注文', '資産', '売買', {label: '価格', num: true}, {label: '残/数量', num: true}, '状態', ''], p.orders.map(o => h('tr', null, h('td', {class: 'mono id'}, o.order_id), h('td', {class: 'nowrap'}, o.asset_id), h('td', null, o.side === 'BUY' ? '買い' : '売り'), h('td', {class: 'num nowrap'}, num(o.price) + ' ' + o.currency),
      h('td', {class: 'num'}, o.remaining + ' / ' + o.quantity), h('td', null, statusBadge(o.status), o.cancel_reason ? h('span', {class: 'explain'}, reasonJa(o.cancel_reason)) : null),
      h('td', null, ['OPEN', 'PARTIALLY_FILLED'].includes(o.status) ? h('button', {class: 'small secondary', onclick: e => act(e.target, () => api('POST', '/api/v1/orders/' + o.order_id + '/cancel', {}), '取り消しました')}, '取消') : ''))), {stack: true}))
  );
}

async function renderEvidence(view, hash) {
  put(view, h('h1', null, PAGE_JA.evidence), h('p', {class: 'lead'}, 'NaFT Core から取り込んだ証憑パッケージについて、来歴、方法論の版、ハッシュ、再確認の理由を表示します。生産者の情報と圃場の識別子は表示しません。'));
  if (!state.user) { put(view, needLogin('証憑の確認')); return; }
  const {evidence} = await api('GET', '/api/v1/evidence');
  put(view, h('div', {class: 'card'}, table(['パッケージ', '種類', '研究Claim', '方法論', '評価', '状態', '系譜'], evidence.map(e => h('tr', null,
    h('td', null, h('a', {class: 'mono', href: '#/evidence/' + e.package_hash}, short(e.package_hash))), h('td', {class: 'small'}, e.kind), h('td', {class: 'mono'}, e.claim_ids.join(', ')), h('td', null, e.methodology_key),
    h('td', null, statusBadge(e.evaluation_status)), h('td', null, statusBadge(e.status)), h('td', {class: 'small'}, (e.supersedes ? '← ' + short(e.supersedes) : '') + (e.superseded_by ? ' → ' + short(e.superseded_by) : '')))), {testid: 'evidence-list'})));
  if (!hash) return;
  const {evidence: d} = await api('GET', '/api/v1/evidence/' + hash);
  const types = {};
  if (d.graph) for (const n of d.graph.nodes) types[n.type] = (types[n.type] || 0) + 1;
  put(view, h('div', {class: 'card', 'data-testid': 'evidence-detail'}, h('h2', null, 'パッケージ詳細'), h('dl', {class: 'kv'},
    h('dt', null, 'SHA-256'), h('dd', {class: 'mono'}, d.package_hash), h('dt', null, 'ソース'), h('dd', {class: 'mono'}, d.source_repository + ' @ ' + (d.source_commit || '—')),
    h('dt', null, '状態'), h('dd', null, statusBadge(d.status), ' ', d.revocation ? '失効イベント ' + d.revocation.event_id : ''), h('dt', null, '評価（NaFT）'), h('dd', null, statusBadge(d.evaluation_status), ' 未解決：' + (d.outstanding.map(o => o.code).join(', ') || 'なし')),
    h('dt', null, '不足証憑'), h('dd', null, d.missing_evidence.join(', ') || 'なし'),
    h('dt', null, '人の判断'), h('dd', null, d.human_decisions.length ? d.human_decisions.map(x => x.exception_code + ' ' + x.decision + (x.binding_valid ? '（結び付き有効・人物は未検証）' : '（無効）')).join('、') : 'なし'),
    h('dt', null, '系譜'), h('dd', {class: 'small'}, '前：' + (d.supersedes || '—'), h('br'), '後継：' + (d.superseded_by || '—'), h('br'), '起点：' + d.lineage_root),
    h('dt', null, '証憑'), h('dd', {class: 'mono'}, d.evidence_ids.join(', ') || '—'), h('dt', null, '紐づく市場資産'), h('dd', null, d.linked_assets.join(', ') || 'なし'),
    h('dt', null, '来歴グラフ'), h('dd', null, d.graph ? Object.entries(types).map(([k, v]) => k + ' ' + v).join(' ・ ') + '（辺 ' + d.graph.edges.length + '）' : '公開グラフなし（BlueCarbonレシート）')),
    d.graph ? h('details', null, h('summary', null, '依存関係（辺の一覧）'), table(['依存元', '依存先', '種類'], d.graph.edges.map(e => h('tr', null, h('td', {class: 'mono'}, e.from), h('td', {class: 'mono'}, e.to), h('td', null, e.type))))) : null,
    h('p', {class: 'explain'}, d.boundary)));
}

async function renderRisk(view) {
  put(view, h('h1', null, PAGE_JA.risk), h('p', {class: 'lead'}, '取引を止めた資産、影響を受けた証憑、再確認の依頼、保留中の決済、監査の記録と管理者の判断を確認します。'));
  if (!(has('RISK_OFFICER') || has('MARKET_ADMIN'))) { put(view, needLogin('リスク管理と監査（リスク管理者か市場管理者）')); return; }
  const [{alerts}, {reverifications}, audit, inv, catalog, {assets}, {settlements: held}, {assets: frozenDist}] = await Promise.all([api('GET', '/api/v1/risk/alerts'), api('GET', '/api/v1/risk/reverifications'), api('GET', '/api/v1/audit/events?limit=40'), api('GET', '/api/v1/admin/invariants'),
    api('GET', '/api/v1/evidence/catalog'), api('GET', '/api/v1/market/assets'), api('GET', '/api/v1/risk/held-settlements'), api('GET', '/api/v1/risk/frozen-allocations')]);
  if (has('MARKET_ADMIN')) {
    const reason = h('input', {id: 'halt-reason', value: 'サンドボックスでの緊急停止訓練', maxlength: 200});
    put(view, h('div', {class: 'card'}, h('h2', null, 'NaFT Core の変更イベントを市場へ送る'),
      h('p', {class: 'small muted'}, '読み込み済みの NaFT バンドル（' + (catalog.source_commit || '').slice(0, 12) + '）に含まれる影響解析のイベントを、署名付きの内部経路で市場へ送ります。停止する資産は、NaFT の解析結果と各パッケージの来歴グラフから絞り込みます。'),
      table(['イベント', '種類', 'Claim数', ''], catalog.events.map(e => h('tr', null, h('td', {class: 'mono id'}, e.event_id), h('td', null, EVENT_JA[e.type] || e.type, h('span', {class: 'explain'}, e.type)), h('td', {class: 'num'}, String(e.claims)),
        h('td', null, e.relayed ? badge('送信済み', 'ok') : h('button', {class: 'small danger', 'data-relay': e.event_id, onclick: ev => act(ev.target, () => api('POST', '/api/v1/admin/naft/relay-event', {bundle_event_id: e.event_id}),
          r => '影響を受けた資産 ' + r.result.affected_assets.length + '件を停止（' + (r.result.affected_assets.join(', ') || 'なし') + '）' + (r.result.safe_mode ? '・安全側停止 ' + r.result.safe_mode : ''))}, '市場へ送る')))), {testid: 'relay-events'}),
      h('h3', null, '市場の緊急停止'), h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '理由', reason),
        state.status && state.status.halted ? h('button', {onclick: e => act(e.target, () => api('POST', '/api/v1/admin/market/resume', {reason: reason.value}), '市場を再開しました')}, '市場を再開') : h('button', {class: 'danger', onclick: e => act(e.target, () => api('POST', '/api/v1/admin/market/halt', {reason: reason.value}), '市場を緊急停止しました')}, '緊急停止'))));
  }
  const decisionRow = r => {
    const reason = h('input', {value: '', placeholder: '判断理由（20文字以上）', maxlength: 2000, 'data-reason': r.request_id, 'aria-label': r.request_id + ' の判断理由'});
    // The decision carries the evidence epoch the screen showed; a change in between is refused (STALE_EVIDENCE_EPOCH).
    const decide = d => e => act(e.target, () => api('POST', '/api/v1/risk/reverifications/' + r.request_id + '/decision', {decision: d, reason: reason.value, ...(Number.isInteger(r.current_epoch) ? {expected_epoch: r.current_epoch} : {})}), x => r.request_id + '：' + ja(x.result.status));
    return h('tr', {'data-rv': r.request_id}, h('td', {class: 'mono id'}, r.request_id), h('td', {class: 'nowrap'}, h('a', {href: '#/asset/' + r.asset_id}, r.asset_id)), h('td', null, EVENT_JA[r.event_type] || r.event_type, h('span', {class: 'explain'}, r.event_type + ' ・ ' + ja(r.classification) + (r.requires_human ? '・人の判断が必要' : '・自動再確認対象'))),
      h('td', null, r.status === 'OPEN' ? badge('再確認待ち', 'warn') : statusBadge(r.status), r.unmet_preconditions && r.unmet_preconditions.length ? h('span', {class: 'explain'}, '未充足の条件：' + r.unmet_preconditions.join(', ')) : r.status === 'OPEN' ? h('span', {class: 'explain'}, '再開の条件をすべて満たしています') : null),
      h('td', null, r.status === 'OPEN' && has('RISK_OFFICER') ? h('div', null, reason, h('div', {class: 'row-actions'}, h('button', {class: 'small', 'data-resume': r.request_id, onclick: decide('RESUME')}, '再開'), h('button', {class: 'small secondary', onclick: decide('REQUEST_MORE_EVIDENCE')}, '追加の証憑を求める'), h('button', {class: 'small danger', onclick: decide('DELIST')}, '上場廃止'))) : (r.decided_by ? '判断者 ' + r.decided_by : '')));
  };
  const heldRow = st => {
    const reason = h('input', {value: '', placeholder: '判断理由（20文字以上）', maxlength: 2000, 'data-held-reason': st.settlement_id, 'aria-label': st.settlement_id + ' の判断理由'});
    const resolve = action => e => act(e.target, () => api('POST', '/api/v1/settlements/' + st.settlement_id + '/resolve', {action, reason: reason.value, ...(Number.isInteger(st.current_epoch) ? {expected_epoch: st.current_epoch} : {})}), x => st.settlement_id + '：' + ja(x.result.settlement.status));
    return h('tr', {'data-held': st.settlement_id}, h('td', {class: 'mono id'}, st.settlement_id), h('td', {class: 'nowrap'}, h('a', {href: '#/asset/' + st.asset_id}, st.asset_id), h('span', {class: 'explain'}, ja(st.asset_market_status))),
      h('td', {class: 'num nowrap'}, num(st.buyer_pays) + ' ' + st.currency, h('span', {class: 'explain'}, '数量 ' + st.quantity)), h('td', null, st.hold_reason ? reasonJa(st.hold_reason) : '—'),
      h('td', null, has('RISK_OFFICER') ? h('div', null, reason, h('div', {class: 'row-actions'},
        h('button', {class: 'small', 'data-release': st.settlement_id, disabled: !st.release_allowed, title: st.release_allowed ? null : '資産が取引停止中のため、保留を解除できません', onclick: resolve('RELEASE')}, '保留を解除して決済'),
        h('button', {class: 'small danger', 'data-unwind': st.settlement_id, onclick: resolve('UNWIND')}, '取引を取り消して返却'))) : '—'));
  };
  const suspended = assets.filter(a => a.market_status === 'SUSPENDED');
  put(view, 
    h('div', {class: 'grid three'}, h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '取引停止中の資産'), h('b', {'data-testid': 'risk-suspended'}, String(suspended.length))),
      h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '再確認待ち'), h('b', null, String(reverifications.filter(r => r.status === 'OPEN').length))),
      h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '台帳と監査記録の整合'), h('b', {'data-testid': 'invariants'}, inv.ok ? '整合' : '不整合'))),
    h('div', {class: 'card'}, h('h2', null, '再確認の依頼'), table(['依頼', '資産', '変更イベント', '状態', '判断'], reverifications.map(decisionRow), {testid: 'reverifications', empty: '再確認の依頼はありません', stack: true})),
    h('div', {class: 'card'}, h('h2', null, '保留中の決済'), h('p', {class: 'small muted'}, '受け渡しを止めている模擬決済です。資産が再開されて条件が戻っていれば「保留を解除して決済」を、取引を成立させない場合は「取引を取り消して返却」（代金と資産を双方へ返す）を選びます。約定の記録は変更しません。'),
      table(['決済', '資産', {label: '買い手支払', num: true}, '保留理由', '判断'], held.map(heldRow), {testid: 'held-settlements', empty: '保留中の決済はありません', stack: true})),
    h('div', {class: 'card'}, h('h2', null, '凍結中の分配（生産者への模擬の分配）'),
      h('p', {class: 'small muted'}, '取引を止めた資産について、まだ支払っていない生産者への分配を止めています。資産が再開されると自動で元に戻ります。上場廃止の場合は、組合が調整を記録するまで凍結したままです。支払済みの記録は変更しません。'),
      table(['資産', '止めた理由', {label: '凍結中の金額', num: true}, '対象の生産者', '再開の条件', '次の手順'], frozenDist.map(f => h('tr', {'data-frozen-asset': f.asset_id},
        h('td', null, h('a', {href: '#/asset/' + f.asset_id}, f.asset_id), h('span', {class: 'explain'}, f.asset_title + ' ・ ' + ja(f.asset_market_status))),
        h('td', null, f.suspension ? f.suspension.reasons.map(r => EVENT_JA[r.event_type] || r.event_type).join('、') : '—', f.suspension ? h('span', {class: 'explain'}, f.suspension.reasons.map(r => r.event_id).join(', ')) : null),
        h('td', {class: 'num nowrap'}, Object.values(f.unpaid_frozen).map(moneyText).join(' ／ '), h('span', {class: 'explain'}, '配分 ' + f.frozen_allocations + '件 ・ 保留中の振込 ' + f.held_payouts.length + '件')),
        h('td', {class: 'mono small'}, f.affected_producers.map((r, i) => h('span', {class: 'nowrap'}, r + (i < f.affected_producers.length - 1 ? ', ' : '')))),
        h('td', {class: 'small'}, f.resume_conditions.length ? f.resume_conditions.map(c => c.request_id + '：' + (c.unmet.length ? '未充足 ' + c.unmet.join(', ') : '条件はすべて満たしています（判断待ち）')).join(' ／ ') : '再確認の依頼なし'),
        h('td', {class: 'small'}, f.next_step === 'COOP_ADJUSTMENT_REQUIRED' ? '組合が上場廃止の調整を記録' : '再確認で資産が再開されると自動で解除', f.adjustments.length ? h('span', {class: 'explain'}, '調整 ' + f.adjustments.join(', ')) : null))),
        {testid: 'frozen-allocations', empty: '凍結中の分配はありません', stack: true})),
    h('div', {class: 'card'}, h('h2', null, 'アラート・リスク通知'), table(['ID', '種類', '重要度', '内容', '日時'], alerts.slice(0, 50).map(a => { const [kindJa, msgJa] = ALERT_JA[a.kind] || [a.kind, null]; return h('tr', null, h('td', {class: 'mono id'}, a.alert_id), h('td', null, kindJa, h('span', {class: 'explain'}, a.kind)), h('td', null, badge(LEVEL_JA[a.severity] || a.severity, a.severity === 'HIGH' ? 'danger' : a.severity === 'MEDIUM' ? 'warn' : 'info')),
      h('td', {class: 'small'}, (msgJa || a.message || '') + (a.trade_id ? '（約定 ' + a.trade_id + ' は変更されません）' : '') + (a.affected_assets ? ' 対象：' + (a.affected_assets.join(', ') || 'なし') : ''), msgJa && a.message ? h('span', {class: 'explain'}, '原文：' + a.message) : null), h('td', null, fmtTime(a.created_at))); }), {testid: 'alerts', empty: 'アラートはありません', stack: true})),
    h('div', {class: 'card'}, h('h2', null, '監査の記録'), h('p', {class: 'small'}, 'ハッシュ連鎖の検証：', audit.verification.status === 'VALID' ? badge('VALID（' + audit.verification.entries + '件）', 'ok') : badge('BROKEN', 'danger')),
      table(['#', '日時', '実行者', '操作', '対象'], audit.events.map(e => h('tr', null, h('td', null, String(e.seq)), h('td', {class: 'nowrap'}, fmtTime(e.at)), h('td', {class: 'mono id'}, e.actor), h('td', null, e.action), h('td', {class: 'mono'}, e.subject || '—'))), {testid: 'audit', stack: true})));
}

// ------------------------------------------------------------------ P82: producer statements and cooperative distribution
const dj = v => DIST_STATUS_JA[v] || v;
const distBadge = st => badge(dj(st), ['RELEASED', 'PAID', 'ACTIVE', 'RELEASABLE'].includes(st) ? 'ok' : ['FROZEN', 'HELD', 'FAILED_RETRYABLE', 'ADJUSTED', 'ADJUSTED_DELISTED', 'RETURNED'].includes(st) ? 'danger' : ['ACCRUED', 'SCHEDULED', 'SENT_AWAITING_ARRIVAL', 'DRAFT'].includes(st) ? 'warn' : 'info');
/** Yen first: SIM-JPY is yen in the internal ledger; SIM-JPYC is shown at the 1:1 research assumption; SIM-USDC is an estimate. */
const moneyText = v => v.currency === 'SIM-USDC' ? (v.yen ? '約 ' + num(v.yen) + ' 円' : num(v.amount) + ' SIM-USDC') : num(v.yen) + ' 円';
const money = v => h('span', {class: 'nowrap'}, moneyText(v), v.currency === 'SIM-JPY' ? null : h('span', {class: 'explain nowrap'}, v.currency === 'SIM-JPYC' ? num(v.amount) + ' SIM-JPYC（1 SIM-JPYC = 1円と仮定）' : num(v.amount) + ' SIM-USDC（仮定の為替による推計）'));
const pct = bps => (bps / 100).toFixed(2).replace(/\.?0+$/, '') + '%';
const SIM_NOTICE = 'すべて研究用の模擬の記録です。実際のお金は動かず、銀行やブロックチェーンにはつながっていません。生産者と資産はすべて合成で、環境価値は未認証（NOT_CERTIFIED）です。';
const monthJst = iso => iso ? new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 7) : '';
/** Exact sum of decimal strings (BigInt; no floating point). */
const addDec = list => {
  const scale = Math.max(0, ...list.map(x => (String(x).split('.')[1] || '').length));
  let total = 0n;
  for (const x of list) { const [i, f = ''] = String(x).split('.'); total += BigInt(i + f.padEnd(scale, '0')); }
  const t = total.toString().padStart(scale + 1, '0');
  return scale ? (t.slice(0, -scale) + '.' + t.slice(-scale)).replace(/\.?0+$/, '') : t;
};
/** A line that already sits in a payout instruction shows the payout's state. */
const lineStatus = l => l.payout && l.status === 'RELEASABLE' ? l.payout.status : l.status;

async function renderProducer(view) {
  put(view, h('h1', null, PAGE_JA.producer), h('p', {class: 'lead'}, '組合を通じて売れた環境価値の代金のうち、あなたへの分配と振込の予定を確認できます。'),
    h('div', {class: 'notice'}, SIM_NOTICE + 'この明細は請求書や税務の書類ではありません。'));
  if (!has('PRODUCER')) { put(view, needLogin('収益明細（生産者の利用者）')); return; }
  const {statements} = await api('GET', '/api/v1/distribution/statements/me');
  if (!statements.length) { put(view, h('div', {class: 'empty'}, 'この利用者に紐付いた生産者の登録はまだありません。組合の分配担当に登録を依頼してください。')); return; }
  const thisMonth = monthJst(new Date().toISOString());
  for (const st of statements) {
    const lines = st.lines.slice().reverse(), frozen = lines.filter(l => l.status === 'FROZEN');
    const kpi = (label, key, testid) => h('div', {class: 'card tight kpi', 'data-testid': testid}, h('span', {class: 'muted small'}, label),
      h('b', null, Object.values(st.totals).map(t => moneyText(t[key])).join(' ／ ') || '0 円'));
    const monthLines = lines.filter(l => monthJst(l.created_at) === thisMonth && l.status !== 'ADJUSTED');
    const monthByCur = {};
    for (const l of monthLines) (monthByCur[l.currency] = monthByCur[l.currency] || []).push(l.yen);
    const monthText = Object.entries(monthByCur).map(([c, ys]) => (c === 'SIM-USDC' ? '約 ' : '') + num(addDec(ys)) + ' 円').join(' ／ ') || '0 円';
    put(view, h('section', {class: 'card', 'data-statement': st.producer.producer_ref},
      h('h2', null, st.producer.display_name), h('p', {class: 'small muted'}, '所属：' + (st.producer.coop_display_name || st.producer.coop_tenant) + ' ・ 生産者の参照番号 ', h('span', {class: 'mono'}, st.producer.producer_ref),
        ' ・ 明細のハッシュ ', h('span', {class: 'mono', title: st.statement_hash}, short(st.statement_hash))),
      h('div', {class: 'grid three'},
        h('div', {class: 'card tight kpi', 'data-testid': 'kpi-month'}, h('span', {class: 'muted small'}, '今月（日本時間）の分配'), h('b', null, monthText), h('span', {class: 'explain'}, monthLines.length + '件（調整で戻した分を除く）')),
        kpi('計上済み（確定前）', 'planned', 'kpi-planned'), kpi('確定（振込の指図待ち）', 'releasable', 'kpi-releasable'), kpi('振込予定', 'scheduled', 'kpi-scheduled'),
        kpi('支払済み（模擬）', 'paid', 'kpi-paid'), kpi('保留中', 'frozen', 'kpi-frozen')),
      frozen.length ? h('div', {class: 'notice danger', 'data-testid': 'producer-hold'}, h('b', null, '保留中の分配があります。'),
        ' 分配を止めていますが、取り消してはいません。再確認が終わり資産が再開されると、自動で元の状態に戻ります。',
        h('ul', null, frozen.map(l => h('li', null, l.asset_title + '：' + (l.hold && l.hold.reasons.length ? l.hold.reasons.map(r => EVENT_JA[r.event_type] || r.event_type).join('、') : '資産の取引停止') + ' ・ 再確認：' +
          (l.hold && l.hold.reverification.length ? l.hold.reverification.map(r => r.unmet.length ? '未充足の条件 ' + r.unmet.length + '件（' + r.unmet.join(', ') + '）' : '条件は満たしています（判断待ち）').join('、') : (l.asset_market_status === 'DELISTED' ? '上場廃止（組合が調整を記録します）' : '判断待ち')))))) : null,
      h('h3', null, '分配の内訳'),
      table(['日付', '資産', '内容', {label: '金額', num: true}, '状態', '振込', '計算の根拠'], lines.map(l => h('tr', {'data-line': l.allocation_id},
        h('td', {class: 'nowrap'}, fmtTime(l.created_at)), h('td', null, l.asset_title, h('span', {class: 'explain'}, l.asset_id + ' ・ 約定 ' + l.trade_id)),
        h('td', null, ALLOCATION_KIND_JA[l.kind] || l.kind), h('td', {class: 'num'}, money(l)), h('td', null, distBadge(lineStatus(l))),
        h('td', {class: 'small'}, l.payout ? [dj(l.payout.status), h('span', {class: 'explain'}, l.payout.rail_label_ja + ' ・ 予定日 ' + l.payout.value_date)] : l.status === 'RELEASED' ? '支払済み' : '—'),
        h('td', null, h('details', null, h('summary', null, '根拠を見る'), h('dl', {class: 'kv small'},
          h('dt', null, '売却額'), h('dd', null, num(l.basis.gross) + ' ' + l.currency), h('dt', null, '市場の手数料'), h('dd', null, num(l.basis.market_fee)),
          h('dt', null, '組合の受取額'), h('dd', null, num(l.basis.seller_receipt)), h('dt', null, 'MRV の費用'), h('dd', null, num(l.basis.mrv_cost)),
          h('dt', null, '組合の手数料'), h('dd', null, num(l.basis.coop_fee)), h('dt', null, '保留分'), h('dd', null, num(l.basis.holdback)),
          h('dt', null, '端数（組合）'), h('dd', null, num(l.basis.rounding_residual)), h('dt', null, '生産者への分配の総額'), h('dd', null, num(l.basis.producer_pool)),
          h('dt', null, 'あなたの割合'), h('dd', null, pct(l.basis.my_bps) + '（' + l.basis.my_bps + ' bps）'),
          h('dt', null, '端数の配り方'), h('dd', null, '最大剰余法（同じ大きさの端数は参照番号の順）'),
          h('dt', null, 'ポリシー'), h('dd', {class: 'mono'}, l.policy_id + '（バージョン' + l.policy_version + '）・ ' + short(l.policy_hash)),
          h('dt', null, '根拠の証憑'), h('dd', {class: 'mono'}, short(l.evidence_package_hash)))))
      )), {testid: 'statement-lines', empty: '分配はまだありません', stack: true}),
      st.recovery_claims.length ? h('div', null, h('h3', null, '回収の請求の記録（模擬）'), h('p', {class: 'small muted'}, '上場廃止や訂正で、支払済みの額が本来より多かったことの記録です。このサンドボックスは回収も相殺もしません。'),
        table(['記録', {label: '金額', num: true}, '状態'], st.recovery_claims.map(c => h('tr', null, h('td', {class: 'mono'}, c.clawback_id), h('td', {class: 'num'}, money(c)), h('td', null, dj(c.status)))))) : null,
      h('p', {class: 'explain'}, '分配の割合は、組合が宣言し、別の担当者が承認したポリシーで決まります。研究上の削減量の推計から金額を計算することはありません。')));
  }
}

async function renderCoop(view) {
  put(view, h('h1', null, PAGE_JA.coop), h('p', {class: 'lead'}, '生産者の登録、分配ポリシーの作成と承認、分配の結果、模擬の振込、調整の履歴を管理します。'), h('div', {class: 'notice'}, SIM_NOTICE));
  if (!has('COOP_ADMIN')) { put(view, needLogin('分配の管理（組合の分配担当か承認者の利用者）')); return; }
  const [{producers, coop}, {policies}, {runs}, {payouts}, adj, {assets}, cal, {rails}, portfolio] = await Promise.all([api('GET', '/api/v1/distribution/producers'), api('GET', '/api/v1/distribution/policies'),
    api('GET', '/api/v1/distribution/runs'), api('GET', '/api/v1/distribution/payouts'), api('GET', '/api/v1/distribution/adjustments'), api('GET', '/api/v1/market/assets'),
    api('GET', '/api/v1/settlement/calendar?days=14'), api('GET', '/api/v1/settlement/rails'), api('GET', '/api/v1/portfolio')]);
  const details = await Promise.all(runs.slice(0, 20).map(r => api('GET', '/api/v1/distribution/runs/' + r.run_id).then(x => x.run)));
  const mine = assets.filter(a => coop && a.seller_display_name === coop.display_name && a.market_status !== 'DELISTED');
  const nameOf = ref => (producers.find(p => p.producer_ref === ref) || {}).display_name || ref;
  // 1. producers
  const pName = h('input', {id: 'prd-name', value: '合成 生産者 ' + 'ABCDEFGHIJ'[producers.length % 10], maxlength: 60});
  const pLogin = h('select', {id: 'prd-login'}, h('option', {value: ''}, 'ログインを紐付けない'), ['T-PRD-A', 'T-PRD-B', 'T-PRD-C'].map(t => h('option', {value: t, selected: t === 'T-PRD-' + 'ABC'[producers.length]}, t + '（生産者 ' + t.slice(-1) + ' の利用者）')));
  const pField = h('select', {id: 'prd-field'}, h('option', {value: ''}, '圃場の参照なし'), [...new Set(mine.map(a => a.permanent_field_ref).filter(Boolean))].map(f => h('option', {value: f}, f)));
  put(view, h('div', {class: 'card'}, h('h2', null, '1. 生産者の登録'),
    h('p', {class: 'small muted'}, '実名、住所、口座番号、圃場の座標は登録できません。表示名は「合成」で始めてください。圃場の参照は、資産の証憑に同じ参照があるかどうかの確認（所属の確認）だけに使い、分配の割合には使いません。'),
    h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '表示名（合成）', pName), h('label', {class: 'field'}, 'ログインの紐付け', pLogin), h('label', {class: 'field'}, '圃場の参照（任意）', pField),
      h('button', {id: 'btn-register-producer', onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/producers', {display_name: pName.value.trim(), ...(pLogin.value ? {account_tenant: pLogin.value} : {}), ...(pField.value ? {field_refs: [pField.value]} : {})}),
        r => r.result.producer.producer_ref + '（' + r.result.producer.display_name + '）を登録しました')}, '生産者を登録')),
    table(['参照番号', '表示名', 'ログイン', '圃場の参照'], producers.map(p => h('tr', {'data-producer': p.producer_ref}, h('td', {class: 'mono'}, p.producer_ref), h('td', null, p.display_name), h('td', null, p.linked_login ? '紐付けあり' : 'なし'), h('td', {class: 'mono small'}, p.field_refs.join(', ') || '—'))),
      {testid: 'producers', empty: '生産者はまだ登録されていません', stack: true})));
  // 2. policy
  const active = policies.filter(p => p.status === 'ACTIVE');
  const assetBoxes = mine.map(a => h('label', {class: 'check'}, h('input', {type: 'checkbox', 'data-policy-asset': a.asset_id, checked: ['AST-000001', 'AST-000003'].includes(a.asset_id)}), ' ' + a.asset_id + ' ' + a.title));
  const n = producers.length, defaults = n === 3 ? [5000, 3000, 2000] : producers.map((p, i) => Math.floor(10000 / n) + (i < 10000 % n ? 1 : 0));
  const shareInputs = producers.map((p, i) => h('input', {'data-share': p.producer_ref, inputmode: 'numeric', value: String(defaults[i] || 0), 'aria-label': p.display_name + ' の割合（bps）', class: 'short'}));
  const sumOut = h('output', {id: 'share-sum'});
  const updateSum = () => { const sum = shareInputs.reduce((a, x) => a + (Number.parseInt(x.value, 10) || 0), 0); sumOut.textContent = '合計 ' + sum.toLocaleString('ja-JP') + ' bps（' + pct(sum) + '）' + (sum === 10000 ? '' : ' ・ 10,000 bps にしてください'); sumOut.className = sum === 10000 ? 'ok-text' : 'danger-text'; };
  shareInputs.forEach(x => x.addEventListener('input', updateSum)); updateSum();
  const dIn = (id, v) => h('input', {id, value: v, inputmode: 'numeric', class: 'short'});
  const f = {mrv: dIn('pol-mrv', '300'), coop: dIn('pol-coop', '200'), hold: dIn('pol-holdback', '500'), days: dIn('pol-days', '0'),
    rule: h('select', {id: 'pol-rule'}, ['T0', 'T1'].map(r => h('option', {value: r}, VALUE_RULE_JA[r]))),
    railJpyc: h('select', {id: 'pol-rail-jpyc'}, ['SIM-ZENGIN-TRANSFER', 'SIM-JPYC'].map(r => h('option', {value: r}, rails.find(x => x.rail_id === r).label_ja))),
    railJpy: h('select', {id: 'pol-rail-jpy'}, ['SIM-ZENGIN-TRANSFER', 'SIM-JPY-LEDGER'].map(r => h('option', {value: r}, rails.find(x => x.rail_id === r).label_ja))),
    supersede: h('select', {id: 'pol-supersede'}, h('option', {value: ''}, '新しいポリシー'), active.map(p => h('option', {value: p.policy_id}, p.policy_id + '（バージョン' + p.version + '）の次のバージョン'))), note: h('input', {id: 'pol-note', maxlength: 500, value: ''})};
  put(view, h('div', {class: 'card'}, h('h2', null, '2. 分配ポリシーの作成'),
    h('div', {class: 'notice'}, '控除の割合、保留の日数、振込日の決め方、決済手段の初期値は研究用の仮定値です。業界の標準や実際の金融機関の条件ではありません。割合は組合が宣言する値で、研究上の推計からは計算しません。'),
    n ? h('div', null,
      h('fieldset', null, h('legend', null, '対象の資産（この組合が登録した資産）'), assetBoxes.length ? assetBoxes : h('span', {class: 'muted'}, '対象にできる資産がありません')),
      h('fieldset', null, h('legend', null, '組合の受取額からの控除（bps。100 bps = 1%）'), h('div', {class: 'toolbar'}, h('label', {class: 'field'}, 'MRV の費用', f.mrv), h('label', {class: 'field'}, '組合の手数料', f.coop), h('label', {class: 'field'}, '保留分', f.hold))),
      h('fieldset', null, h('legend', null, '生産者ごとの割合（bps。合計 10,000）'), h('div', {class: 'toolbar'}, producers.map((p, i) => h('label', {class: 'field'}, p.display_name + '（' + p.producer_ref + '）', shareInputs[i]))), sumOut),
      h('fieldset', null, h('legend', null, '振込'), h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '確定までの保留の日数', f.days), h('label', {class: 'field'}, '振込日の決め方（銀行振込）', f.rule),
        h('label', {class: 'field'}, 'SIM-JPYC で売れた代金', f.railJpyc), h('label', {class: 'field'}, 'SIM-JPY で売れた代金', f.railJpy)),
        h('p', {class: 'explain'}, '模擬の銀行振込は、締め時刻を日本時間 ' + rails.find(x => x.rail_id === 'SIM-ZENGIN-TRANSFER').cutoff_jst + ' と仮定し、合成の営業日カレンダーで振込日を決めます。SIM-USDC で売れた代金は SIM-USDC のまま扱います（比較用）。')),
      h('div', {class: 'toolbar'}, h('label', {class: 'field'}, 'バージョン', f.supersede), h('label', {class: 'field'}, 'メモ（任意）', f.note)),
      h('button', {id: 'btn-create-policy', onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/policies', {
        asset_ids: [...view.querySelectorAll('[data-policy-asset]')].filter(x => x.checked).map(x => x.dataset.policyAsset),
        deductions: {mrv_cost_bps: Number.parseInt(f.mrv.value, 10), coop_fee_bps: Number.parseInt(f.coop.value, 10), holdback_bps: Number.parseInt(f.hold.value, 10)},
        shares: shareInputs.map(x => ({producer_ref: x.dataset.share, bps: Number.parseInt(x.value, 10) || 0})).filter(x => x.bps !== 0),
        hold_period_days: Number.parseInt(f.days.value, 10), value_date_rule: f.rule.value, payout_rails: {'SIM-JPYC': f.railJpyc.value, 'SIM-JPY': f.railJpy.value},
        ...(f.supersede.value ? {supersedes_policy_id: f.supersede.value} : {}), ...(f.note.value.trim() ? {note: f.note.value.trim()} : {})}),
        r => r.result.policy.policy_id + '（バージョン' + r.result.policy.version + '）を下書きとして作成しました。別の承認者が承認すると有効になります')}, '下書きとして作成')) : h('div', {class: 'empty'}, '先に生産者を登録してください')));
  // 3. policies and approval
  const approveRow = p => {
    const reason = h('input', {placeholder: '承認の理由（10文字以上）', maxlength: 1000, 'data-approve-reason': p.policy_id, 'aria-label': p.policy_id + ' の承認の理由'});
    const self = state.user && state.user.user_id === p.created_by;
    return h('div', null, reason, h('button', {class: 'small', 'data-approve': p.policy_id, disabled: self, title: self ? '作成した人は承認できません' : null,
      onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/policies/' + p.policy_id + '/approve', {reason: reason.value}), r => r.result.policy.policy_id + ' を承認しました（有効）')}, '承認する'),
      self ? h('span', {class: 'explain'}, 'あなたが作成したため承認できません。承認者の利用者に切り替えてください') : null);
  };
  put(view, h('div', {class: 'card'}, h('h2', null, '3. ポリシーとバージョン、承認'),
    h('p', {class: 'small muted'}, '作成した人と承認する人は別の人である必要があります。承認済みのバージョンは変更できません。訂正するときは新しいバージョンを作り、承認します。'),
    table(['ポリシー', '状態', '対象', '割合', '控除', '振込', '作成と承認', ''], policies.map(p => h('tr', {'data-policy': p.policy_id},
      h('td', {class: 'mono'}, p.policy_id + '（バージョン' + p.version + '）', h('span', {class: 'explain', title: p.policy_hash}, 'ハッシュ ' + short(p.policy_hash))),
      h('td', null, distBadge(p.status)), h('td', {class: 'small'}, p.asset_ids.join(', ')),
      h('td', {class: 'small'}, p.shares.map(x => nameOf(x.producer_ref) + ' ' + pct(x.bps)).join('、'), (n => h('span', {class: 'explain'}, n ? '圃場の参照が証憑と一致：' + n + '人（割合には使いません）' : '割合は組合の宣言のみ'))(p.membership.filter(m => m.basis === 'FIELD_REF_IN_ASSET_EVIDENCE').length)),
      h('td', {class: 'small'}, 'MRV ' + pct(p.deductions.mrv_cost_bps) + ' ・ 組合 ' + pct(p.deductions.coop_fee_bps) + ' ・ 保留 ' + pct(p.deductions.holdback_bps)),
      h('td', {class: 'small'}, VALUE_RULE_JA[p.value_date_rule] + ' ・ 保留 ' + p.hold_period_days + '日'),
      h('td', {class: 'small'}, '作成 ' + p.created_by, h('br'), p.approved_by ? '承認 ' + p.approved_by : '未承認'),
      h('td', null, p.status === 'DRAFT' ? approveRow(p) : ''))), {testid: 'policies', empty: 'ポリシーはまだありません', stack: true})));
  // 4. runs
  const distributed = new Set(runs.map(r => r.settlement_id)), covered = new Set(active.flatMap(p => p.asset_ids));
  const pendingTrades = portfolio.trades.filter(t => t.my_side === 'SELL' && t.settlement_status === 'SETTLED' && !distributed.has(t.settlement_id) && covered.has(t.asset_id));
  put(view, h('div', {class: 'card'}, h('h2', null, '4. 分配の結果'),
    h('p', {class: 'small muted'}, '組合が売り手の約定が決済されると、同じ処理の中で分配を計算します。計算式：売却額 ＝ 市場の手数料 ＋ 組合の受取額、組合の受取額 ＝ MRV の費用 ＋ 組合の手数料 ＋ 保留分 ＋ 端数 ＋ 生産者への分配の合計（最小単位まで一致）。'),
    pendingTrades.length ? h('div', {class: 'notice warn'}, 'ポリシーの承認前に決済された売却があります。', pendingTrades.map(t => h('button', {class: 'small', 'data-distribute': t.settlement_id,
      onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/settlements/' + t.settlement_id + '/distribute', {}), r => r.result.run.run_id + ' を作成しました（' + dj(r.result.run.status) + '）')}, t.settlement_id + ' を分配する'))) : null,
    table(['分配', '資産', {label: '組合の受取額', num: true}, '控除と保留', '生産者ごとの金額', '状態', ''], details.map(r => h('tr', {'data-run': r.run_id},
      h('td', {class: 'mono'}, r.run_id, h('span', {class: 'explain'}, '約定 ' + r.trade_id + ' ・ ' + r.currency)),
      h('td', null, r.asset_id, h('span', {class: 'explain'}, ja(r.asset_market_status))),
      h('td', {class: 'num'}, num(r.amounts.seller_receipt), h('span', {class: 'explain'}, '売却額 ' + num(r.amounts.gross) + ' ・ 手数料 ' + num(r.amounts.market_fee))),
      h('td', {class: 'small'}, 'MRV ' + num(r.amounts.mrv_cost) + ' ・ 組合 ' + num(r.amounts.coop_fee) + ' ・ 保留 ' + num(r.amounts.holdback_remaining) + (r.amounts.rounding_residual !== '0' ? ' ・ 端数 ' + num(r.amounts.rounding_residual) : '')),
      h('td', {class: 'small'}, h('ul', {class: 'plain'}, r.allocations.map(a => h('li', null, nameOf(a.producer_ref) + '：' + moneyText(a) + ' ', distBadge(a.status), a.kind !== 'PRIMARY' ? h('span', {class: 'explain'}, ALLOCATION_KIND_JA[a.kind]) : null)))),
      h('td', null, distBadge(r.status), h('span', {class: 'explain'}, '保留分：' + (HOLDBACK_STATE_JA[r.holdback_state] || r.holdback_state))),
      h('td', null, r.status === 'ACTIVE' && r.holdback_state === 'HELD' && r.amounts.holdback_remaining !== '0' ? h('button', {class: 'small secondary', 'data-release-holdback': r.run_id,
        onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/runs/' + r.run_id + '/release-holdback', {reason: '保留期間を終えたため、ポリシーの割合で払い出す'}), x => '保留分 ' + num(x.result.released) + ' を生産者に払い出しました')}, '保留分を払い出す') : ''))),
      {testid: 'runs', empty: '分配はまだありません', stack: true})));
  // 5. payouts
  put(view, h('div', {class: 'card'}, h('h2', null, '5. 模擬の振込'),
    h('p', {class: 'small muted'}, '確定した分配から振込の指図を作り、振込日が来たら実行します。銀行振込の模擬では「送金済み・着金待ち」になり、着金の確認を記録すると支払済みになります。送金後の取り消しは組戻し（模擬）として記録します。'),
    h('div', {class: 'row-actions'}, h('button', {id: 'btn-prepare-payouts', onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/payouts/prepare', {}), r => '振込の指図を ' + r.result.created.length + '件作りました')}, '振込の指図を作る'),
      h('button', {id: 'btn-execute-payouts', class: 'secondary', onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/payouts/execute-due', {}),
        r => '振込日の来た ' + r.result.results.length + '件を処理しました' + (r.result.results.some(x => x.error_class) ? '（失敗 ' + r.result.results.filter(x => x.error_class).map(x => RAIL_ERROR_JA[x.error_class] || x.error_class).join('、') + '）' : ''))}, '振込日の来た振込を実行')),
    table(['振込', '生産者', {label: '金額', num: true}, '決済手段と振込日', '状態', ''], payouts.map(p => h('tr', {'data-payout': p.payout_id},
      h('td', {class: 'mono'}, p.payout_id, h('span', {class: 'explain'}, p.asset_id)), h('td', null, nameOf(p.producer_ref)), h('td', {class: 'num'}, money(p)),
      h('td', {class: 'small'}, p.rail_label_ja, h('span', {class: 'explain'}, '振込日 ' + p.value_date + ' ・ ' + VALUE_RULE_JA[p.value_rule] + (p.cutoff_jst ? ' ・ 締め ' + p.cutoff_jst : ''))),
      h('td', null, distBadge(p.status), p.hold_reason ? h('span', {class: 'explain'}, reasonJa(p.hold_reason)) : null, p.in_flight_at_freeze ? h('span', {class: 'explain'}, '送金後に資産が止まりました') : null),
      h('td', null, p.status === 'SENT_AWAITING_ARRIVAL' ? h('div', {class: 'row-actions'}, h('button', {class: 'small', 'data-confirm': p.payout_id, onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/payouts/' + p.payout_id + '/confirm-arrival', {}), p.payout_id + '：着金を記録しました（模擬）')}, '着金を確認'),
          h('button', {class: 'small danger', 'data-recall': p.payout_id, onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/payouts/' + p.payout_id + '/return', {reason: '組戻しの依頼（模擬）を記録する'}), p.payout_id + '：組戻しを記録しました（模擬）')}, '組戻し'))
        : ['SCHEDULED', 'HELD', 'FAILED_RETRYABLE'].includes(p.status) ? h('button', {class: 'small secondary', 'data-cancel-payout': p.payout_id, onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/payouts/' + p.payout_id + '/return', {reason: '送金前に振込の指図を取り消す'}), p.payout_id + '：取り消しました')}, '取消') : ''))),
      {testid: 'payouts', empty: '振込の指図はまだありません', stack: true})));
  // 6. adjustments
  const delistRuns = details.filter(r => r.asset_market_status === 'DELISTED' && r.status !== 'ADJUSTED_DELISTED');
  const corrRuns = details.filter(r => r.status === 'ACTIVE').map(r => ({r, next: active.find(p => p.lineage_id === (policies.find(x => x.policy_id === r.effective_policy_id) || {}).lineage_id && p.policy_id !== r.effective_policy_id)})).filter(x => x.next);
  const adjReason = h('input', {id: 'adj-reason', maxlength: 2000, placeholder: '調整の理由（20文字以上）', value: ''});
  put(view, h('div', {class: 'card'}, h('h2', null, '6. 調整の履歴'),
    h('p', {class: 'small muted'}, '過去の分配や支払済みの記録は書き換えません。上場廃止とポリシーの訂正は、元の記録を参照する新しい調整として記録します。支払済みの額を超える分は、回収の請求の記録（模擬）だけを残します。'),
    delistRuns.length || corrRuns.length ? h('div', null, h('label', {class: 'field'}, '調整の理由', adjReason),
      h('div', {class: 'row-actions'}, delistRuns.map(r => h('button', {class: 'small danger', 'data-adjust-delist': r.run_id, onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/adjustments', {run_id: r.run_id, kind: 'DELIST_REVERSAL', reason: adjReason.value}), x => x.result.adjustment.adjustment_id + ' を記録しました')}, r.run_id + '：上場廃止の調整を記録')),
        corrRuns.map(({r, next}) => h('button', {class: 'small', 'data-adjust-correct': r.run_id, onclick: e => act(e.target, () => api('POST', '/api/v1/distribution/adjustments', {run_id: r.run_id, kind: 'POLICY_CORRECTION', policy_id: next.policy_id, reason: adjReason.value}), x => x.result.adjustment.adjustment_id + ' を記録しました')}, r.run_id + '：' + next.policy_id + '（バージョン' + next.version + '）で訂正')))) : null,
    table(['調整', '内容', '分配', {label: '戻した額', num: true}, '元の記録', '新しい記録', '判断者と理由'], adj.adjustments.map(a => h('tr', {'data-adjustment': a.adjustment_id},
      h('td', {class: 'mono'}, a.adjustment_id, h('span', {class: 'explain'}, fmtTime(a.at))), h('td', null, ADJUSTMENT_KIND_JA[a.kind] || a.kind), h('td', {class: 'mono'}, a.run_id), h('td', {class: 'num'}, num(a.reversed_amount)),
      h('td', {class: 'mono small'}, a.original_allocation_ids.join(', ') || '—'), h('td', {class: 'mono small'}, a.new_allocation_ids.join(', ') || (a.clawback_ids.length ? '回収の請求の記録 ' + a.clawback_ids.join(', ') : '—')),
      h('td', {class: 'small'}, a.decided_by + '：' + a.reason))), {testid: 'adjustments', empty: '調整はまだありません', stack: true})));
  // 7. calendar
  put(view, h('div', {class: 'card'}, h('h2', null, '営業日カレンダー（合成）'),
    h('p', {class: 'small muted'}, cal.calendar_id + '（バージョン' + cal.version + '）・ ハッシュ ' + short(cal.hash) + '。公式の資料（内閣府の祝日の一覧など）とは照合していない、研究用の合成のカレンダーです。'),
    h('ol', {class: 'calendar', 'data-testid': 'calendar'}, cal.days.map(d => h('li', {class: d.business_day ? 'bd' : 'nbd'}, d.date.slice(5), h('span', {class: 'explain'}, d.business_day ? '営業日' : (d.label || '休業日')))))));
}

// ------------------------------------------------------------------ P83: Evidence Impact Explorer
const nodeKind = id => { const p = String(id).split(':')[0]; return {naft: 'NAFT_NODE', claim: 'CLAIM', package: 'EVIDENCE_PACKAGE', methodology: 'METHODOLOGY_VERSION', asset: 'ENVIRONMENTAL_ASSET', order: 'ORDER', trade: 'TRADE',
  settlement: 'SETTLEMENT', run: 'DISTRIBUTION_RUN', allocation: 'ALLOCATION', payout: 'PAYOUT', retirement: 'RETIREMENT'}[p] || 'NAFT_NODE'; };
const nodeLabel = id => { const parts = String(id).split(':'), rest = parts.slice(1).join(':'); return /^[0-9a-f]{64}$/.test(rest) ? short(rest) : rest.length > 46 ? rest.slice(0, 44) + '…' : rest; };
/** A dependency path as a chain of labelled nodes (text only; no HTML strings). */
const pathChain = path => h('ol', {class: 'path-chain', 'aria-label': '依存の経路（変更された所から資産まで）'}, path.map((id, i) => h('li', {class: 'path-node ' + nodeKind(id).toLowerCase()},
  h('span', {class: 'path-kind'}, NODE_TYPE_JA[nodeKind(id)] || nodeKind(id)), h('span', {class: 'mono path-id', title: id}, nodeLabel(id)), i < path.length - 1 ? h('span', {class: 'path-arrow', 'aria-hidden': 'true'}, '→') : null)));
const decisionBadge = d => badge(DECISION_JA[d] || d, d === 'STOP' ? 'danger' : d === 'FOLLOW_UP' ? 'warn' : 'ok');
const controlReason = r => (CONTROL_REASON_JA[r] || CONTROL_REASON_JA[String(r).split(':')[0]] || r);

async function renderImpact(view, assetArg) {
  put(view, h('h1', null, PAGE_JA.impact), h('p', {class: 'lead'}, 'NaFT Core から届いた証憑の変更が、どの資産・注文・決済・分配に届くかを依存の経路で示します。止めるのは検証の結果が変わった資産だけです。来歴だけの変更は取引を止めずに追跡します。'));
  if (!(has('RISK_OFFICER') || has('MARKET_ADMIN'))) { put(view, needLogin('証憑の影響の確認（リスク管理者か市場管理者）')); return; }
  const [{decisions}, scen, {assets}] = await Promise.all([api('GET', '/api/v1/risk/control-decisions'), api('GET', '/api/v1/admin/naft/node-delta-scenarios'), api('GET', '/api/v1/market/assets')]);
  // 1. scenarios: node-level vs claim-level vs ground truth, and the relay for the market administrator
  const label = {SEMANTIC_CHANGE: 'S', PROVENANCE_ONLY: 'P', NO_OP: '—'};
  put(view, h('div', {class: 'card'}, h('h2', null, '1. NaFT Core の変更シナリオ'),
    h('p', {class: 'small muted'}, '固定した NaFT のコミット（' + String(scen.source_commit || '').slice(0, 12) + '）で書き出した、合成データの変更です。ノード単位（D）の分類、クレーム単位（C、P81/P82 の方式）の分類、全件を計算し直した正解を並べます。S は止める必要がある変更、P は来歴だけの変更です。正解と違う所に下線を引きます。'),
    table(['シナリオ', 'ノード単位（D）', 'クレーム単位（C）', '正解（全件の再計算）', ''], scen.scenarios.map(x => {
      const truth = new Map(x.ground_truth.filter(r => r.label !== 'NONE').map(r => [r.claim_id, r.label === 'SEMANTIC' ? 'S' : r.label === 'PROVENANCE' ? 'P' : r.label]));
      // Each Claim is marked when the method's label differs from the ground truth (a missed or an extra stop).
      const cells = (rows, check) => rows.length ? h('span', null, rows.map((r, i) => h('span', {class: check && truth.get(r.claim_id) !== r.v ? 'label-diff' : null, title: check && truth.get(r.claim_id) !== r.v ? '正解は ' + (truth.get(r.claim_id) || '影響なし') : null},
        (i ? '、' : '') + r.claim_id.replace('NFTM-CLM-', '#') + ' ' + r.v))) : '影響なし';
      return h('tr', {'data-scenario': x.scenario_id}, h('td', null, h('span', {class: 'mono'}, x.scenario_id), h('span', {class: 'explain'}, (FAMILY_JA[x.family] || x.family) + ' ・ ' + (EVENT_JA[x.event_type] || x.event_type))),
        h('td', {class: 'small', 'data-level': 'node'}, cells(x.node_level.filter(r => r.classification !== 'NO_OP').map(r => ({claim_id: r.claim_id, v: label[r.classification] || r.classification})), true)),
        h('td', {class: 'small', 'data-level': 'claim'}, cells(x.claim_level.map(r => ({claim_id: r.claim_id, v: r.requires_reverification ? 'S' : 'P'})), true)),
        h('td', {class: 'small'}, cells([...truth].map(([claim_id, v]) => ({claim_id, v})), false)),
        h('td', null, x.relayed ? badge('送信済み', 'ok') : has('MARKET_ADMIN') ? h('button', {class: 'small', 'data-relay-node': x.scenario_id, onclick: e => act(e.target, () => api('POST', '/api/v1/admin/naft/relay-node-delta', {scenario_id: x.scenario_id}),
          r => x.scenario_id + '：停止 ' + r.result.affected_assets.length + '件・追跡 ' + r.result.follow_up_assets.length + '件・継続 ' + r.result.continued_assets.length + '件')}, '市場へ送る') : '—'));
    }), {testid: 'node-delta-scenarios', stack: true})));
  // 2. decisions
  const pick = (location.hash.split('?')[1] || '').replace(/^d=/, '') || (decisions[0] && decisions[0].decision_id);
  const one = pick && decisions.some(d => d.decision_id === pick) ? (await api('GET', '/api/v1/risk/control-decisions/' + pick)).decision : null;
  put(view, h('div', {class: 'card'}, h('h2', null, '2. 制御の判断（新しい順）'),
    table(['判断', '変更', '停止', '追跡', '継続', '安全側の停止', '記録のハッシュ'], decisions.map(d => h('tr', {'data-decision': d.decision_id, class: d.decision_id === pick ? 'selected' : null},
      h('td', null, h('a', {href: '#/impact' + (assetArg ? '/' + assetArg : '') + '?d=' + d.decision_id, class: 'mono id'}, d.decision_id), h('span', {class: 'explain'}, fmtTime(d.recorded_at))),
      h('td', null, EVENT_JA[d.event_type] || d.event_type, h('span', {class: 'explain mono'}, d.event_id)), h('td', {class: 'num'}, String(d.totals.stop)), h('td', {class: 'num'}, String(d.totals.follow_up)), h('td', {class: 'num'}, String(d.totals.continue)),
      h('td', null, d.safe_mode ? badge(controlReason(d.safe_mode), 'danger') : 'なし'), h('td', {class: 'mono small'}, short(d.record_hash)))), {testid: 'control-decisions', empty: 'まだ判断はありません。上のシナリオを市場へ送ると記録されます。', stack: true}),
    one ? h('div', {class: 'decision-detail', 'data-testid': 'decision-detail'},
      h('h3', null, one.decision_id + ' の内訳'),
      h('p', {class: 'small muted'}, '方針 ' + one.decision.policy_version + ' ・ 解析 ' + one.decision.info_versions.analysis_method + '（' + one.decision.info_versions.engine_version + '、NaFT ' + String(one.decision.info_versions.naft_source_commit).slice(0, 12) + '）・ 全体停止は使いません（' + one.decision.global_halt_policy + '）'),
      one.decision.assets.map(a => {
        const ap = one.applied.find(x => x.asset_id === a.asset_id);
        return h('div', {class: 'decision-asset ' + a.decision.toLowerCase(), 'data-asset-decision': a.asset_id + ':' + a.decision},
          h('div', {class: 'decision-head'}, h('a', {href: '#/asset/' + a.asset_id}, a.asset_id), ' ', decisionBadge(a.decision), h('span', {class: 'muted small'}, ' ' + a.claim_id + ' ・ ' + a.reasons.map(controlReason).join('、'))),
          ap && ap.path ? pathChain(ap.path) : null,
          a.resume_conditions.length ? h('p', {class: 'small'}, (a.decision === 'FOLLOW_UP' ? '追跡を閉じる条件：' : '再開の条件：') + a.resume_conditions.map(c => RESUME_JA[c] || c).join('、')) : null,
          ap && ap.effects ? h('p', {class: 'small'}, '実際に止めたもの：注文の取消 ' + ap.effects.cancelled_orders.length + '件、決済の保留 ' + ap.effects.held_settlements.length + '件、配分の保留 ' + ap.effects.frozen_allocations + '件、振込の保留 ' + ap.effects.held_payouts.length + '件、決済済みの約定への通知 ' + ap.effects.settled_trade_notices.length + '件'
            + (ap.exposure_notices.length ? '、変更が届くまでの間の約定への通知 ' + ap.exposure_notices.length + '件' : '') + ' ・ エポック ' + ap.epoch_before + ' → ' + ap.epoch_after) : null,
          ap && ap.decision === 'FOLLOW_UP' ? h('p', {class: 'small'}, '追跡の依頼 ' + ap.request_id + '（取引は止めません。証憑のエポックは ' + ap.epoch_after + ' のままで、出ている見積もりと注文はそのまま使えます）') : null);
      }),
      h('p', {class: 'explain'}, '記録のハッシュ ', h('span', {class: 'mono', 'data-testid': 'decision-hash'}, one.record_hash), ' ・ グラフ ' + one.graph.nodes + 'ノード、' + one.graph.edges + '辺（' + short(one.graph.digest) + '）' + (one.graph.problems.length ? ' ・ 検査で見つかった問題 ' + one.graph.problems.length + '件' : ''))) : null));
  // 3. one asset: what a stop would touch now
  const assetId = assetArg || (assets[0] && assets[0].asset_id);
  const picker = h('select', {id: 'impact-asset', onchange: e => { location.hash = '#/impact/' + e.target.value; }}, assets.map(a => h('option', {value: a.asset_id, selected: a.asset_id === assetId}, a.asset_id + ' ' + a.title)));
  const imp = assetId ? (await api('GET', '/api/v1/risk/assets/' + assetId + '/impact')).impact : null;
  put(view, h('div', {class: 'card'}, h('h2', null, '3. 資産ごとの影響の範囲'), h('div', {class: 'toolbar'}, h('label', {class: 'field'}, '資産', picker)),
    imp ? h('div', {'data-testid': 'asset-impact'},
      h('p', null, statusBadge(imp.market_status), ' 証憑のエポック ' + imp.evidence_epoch + ' ・ 来歴のエポック ' + imp.provenance_epoch + ' ・ この画面は読み取りだけで、何も変えません。'),
      h('h3', null, 'いまこの資産を止めると届くもの'),
      h('ul', {class: 'touch-list'}, Object.entries(imp.would_touch).map(([k, v]) => h('li', null, (TOUCH_JA[k] || k) + '：' + v.length + '件'))),
      h('p', {class: 'small muted'}, 'グラフ ' + imp.graph.nodes.length + 'ノード、' + imp.graph.edges.length + '辺 ・ ダイジェスト ' + short(imp.graph.digest) + (imp.graph.problems.length ? ' ・ 検査で見つかった問題：' + imp.graph.problems.map(p => p.code).join(', ') : ' ・ 検査で問題は見つかっていません')),
      imp.decisions.length ? table(['判断', '結果', '理由', '経路'], imp.decisions.map(d => h('tr', null, h('td', {class: 'mono id'}, d.decision_id), h('td', null, decisionBadge(d.decision)), h('td', {class: 'small'}, d.reasons.map(controlReason).join('、')),
        h('td', null, d.path ? pathChain(d.path) : '—'))), {stack: true}) : h('div', {class: 'empty'}, 'この資産についての判断はまだありません'),
      imp.epoch_history.length ? h('details', null, h('summary', null, 'エポックの履歴'), h('ol', {class: 'small'}, imp.epoch_history.map(e => h('li', null, fmtTime(e.at) + ' ' + (e.kind || '') + ' ' + (e.epoch ?? '') + ' ' + (e.reason || ''))))) : null) : h('div', {class: 'empty'}, '資産がありません')));
}

// ------------------------------------------------------------------ P84: Market Research Console (measured results only)
const ratePct = x => x === null || x === undefined ? '—' : (Math.round(x * 1000) / 10).toFixed(1) + '%';
const msText = x => x === null || x === undefined ? '—' : x < 1 ? x.toFixed(3) + ' ms' : x < 100 ? x.toFixed(1) + ' ms' : num(String(Math.round(x))) + ' ms';
const intText = x => x === null || x === undefined ? '—' : num(String(x));
function rcScenarioName(x) {
  const id = x.id;
  if (x.group === 'ratio' || x.kind === 'ratio') return '変更率 ' + (x.ratio * 100) + '%（種類を混在' + (x.seed ? '・seed ' + x.seed : '') + '）';
  const fam = x.family || id.replace(/^[GF]-/, '').replace(/-[0-9.]+$/, '');
  return (FAMILY_JA[fam] || FAMILY_JA[id.split('-')[0]] || id) + (x.group === 'family' ? '（' + (x.ratio * 100) + '%）' : '');
}
async function renderResearch(view) {
  put(view, h('h1', null, PAGE_JA.research), h('div', {class: 'notice info research-note'}, '市場とは別の研究用の画面です。表示するのは、このリポジトリで実行した比較実験の測定値だけです（合成データ）。推定値には「推定」と書きます。実際の圃場での効果、本番の処理能力、取引の実績ではありません。'));
  const r = await api('GET', '/api/v1/research/continuum-summary');
  if (!r.available) { put(view, h('div', {class: 'empty'}, '測定結果のファイル（reports/continuum/summary.json）がありません。scripts/research の実験を実行してください。')); return; }
  const S = r.summary, sets = [];
  for (const c of S.core || []) sets.push({key: 'core-' + c.n, label: 'NaFT Core 由来 ・ ' + c.n + '件のクレーム（市場の資産 ' + c.market_assets + '件）', kind: 'core', data: c});
  for (const c of S.scale || []) sets.push({key: 'scale-' + c.structure + '-' + c.n, label: '市場単体の合成 ・ ' + (FAMILY_JA['STRUCT_' + c.structure] || c.structure) + ' ・ ' + num(String(c.n)) + '件', kind: 'scale', data: c});
  const get = (k, d) => { try { return sessionStorage.getItem(k) || d; } catch { return d; } }, set = (k, v) => { try { sessionStorage.setItem(k, v); } catch {} };
  const ds = sets.find(x => x.key === get('rc-set', '')) || sets.find(x => x.key === 'core-1000') || sets[0];
  const scenarios = ds.data.scenarios.filter(x => x.kind !== 'fault');
  const sc = scenarios.find(x => x.id === get('rc-scn', '')) || scenarios.find(x => x.id === (ds.kind === 'core' ? 'R-0.05-s1' : 'R-0.05')) || scenarios[0];
  const method = ['A', 'B', 'C', 'D'].includes(get('rc-m', '')) ? get('rc-m', '') : 'D';
  const setSel = h('select', {id: 'rc-set', onchange: e => { set('rc-set', e.target.value); render(); }}, sets.map(x => h('option', {value: x.key, selected: x.key === ds.key}, x.label)));
  const scnSel = h('select', {id: 'rc-scenario', onchange: e => { set('rc-scn', e.target.value); render(); }}, scenarios.map(x => h('option', {value: x.id, selected: x.id === sc.id}, rcScenarioName(x) + ' ・ ' + x.id)));
  // Uniform view of one method on the selected scenario.
  const row = m => {
    if (ds.kind === 'core') {
      const v = sc.methods[m], t = sc.timing_ms, c = v.market;
      const time = m === 'A' ? '0 ms（解析せずに止める）' : m === 'B' ? msText(t.B_window) + '（この間はすべて停止）' : m === 'C' ? msText(t.C_scoped) + (t.C_full.measured !== undefined ? '／P81 の呼び方 ' + msText(t.C_full.measured) : '／P81 の呼び方 推定 ' + msText(t.C_full.estimated)) : msText(t.D_analysis + t.D_market_decision);
      return {stops: c.stops, need: c.tp + c.fn, fp: c.fp, fn: c.fn, follow: c.follow_ups, unrelated: c.unrelated_continuation_rate, frozen: v.frozen_notional_jpy, time, strictFn: v.market_strict.fn};
    }
    const v = sc.methods[m], c = v.confusion;
    return {stops: c.stops, need: c.tp + c.fn, fp: c.fp, fn: c.fn, follow: c.follow_ups, unrelated: c.unrelated_continuation_rate, frozen: v.effects.frozen_notional_jpy,
      time: m === 'A' ? '0 ms（解析せずに止める）' : 'p50 ' + msText(v.timing.p50_ms) + ' ・ p95 ' + msText(v.timing.p95_ms) + '（' + v.timing.n + '回）' + (m === 'B' ? '（この間はすべて停止）' : ''), payouts: v.effects.frozen_payouts_jpy};
  };
  const cur = row(method);
  const tabs = h('div', {class: 'method-tabs', role: 'tablist', 'aria-label': '制御の方式'}, ['A', 'B', 'C', 'D'].map(m => h('button', {type: 'button', role: 'tab', 'aria-selected': m === method ? 'true' : 'false', class: 'method-tab' + (m === method ? ' active' : ''), 'data-method': m,
    onclick: () => { set('rc-m', m); render(); }}, METHOD_JA[m][0])));
  put(view, h('div', {class: 'card'}, h('h2', null, '同じシナリオで A〜D を切り替える'),
    h('div', {class: 'toolbar'}, h('label', {class: 'field'}, 'データ', setSel), h('label', {class: 'field'}, 'シナリオ', scnSel)),
    h('p', {class: 'small muted'}, '正解：' + Object.entries(sc.labels).map(([k, v]) => (TRUTH_JA[k] || k) + ' ' + intText(v) + '件').join('、') + ' ・ 変更 ' + intText(sc.changes) + '件'),
    tabs,
    h('div', {class: 'method-panel', role: 'tabpanel', 'data-testid': 'method-panel', 'data-method': method},
      h('p', null, h('b', null, METHOD_JA[method][0]), '：' + METHOD_JA[method][1]),
      h('div', {class: 'grid four'},
        h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '止めた資産'), h('b', {'data-testid': 'rc-stops'}, intText(cur.stops)), h('span', {class: 'explain'}, '止める必要があったのは ' + intText(cur.need) + '件')),
        h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '止めすぎ（不要な停止）'), h('b', {'data-testid': 'rc-fp'}, intText(cur.fp))),
        h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '見逃し（止めるべきなのに継続）'), h('b', {'data-testid': 'rc-fn'}, intText(cur.fn))),
        h('div', {class: 'card tight kpi'}, h('span', {class: 'muted small'}, '影響のない資産が取引を続けた割合'), h('b', null, ratePct(cur.unrelated)))),
      h('p', {class: 'small'}, '判断までの時間：' + cur.time + ' ・ 止めた出品額（合成）：' + num(cur.frozen) + ' 円' + (cur.payouts ? ' ・ 止めた未払いの分配（合成）：' + num(cur.payouts) + ' 円' : '') + ' ・ 来歴の追跡（停止しない）：' + intText(cur.follow) + '件'
        + (cur.strictFn !== undefined && cur.strictFn ? ' ・ 方法論の識別子の変更も止める基準（strict）では見逃し ' + cur.strictFn + '件' : ''))),
    h('h3', null, '4方式の比較（同じシナリオ・同じ入力）'),
    table(['方式', '止めた資産', '止めすぎ', '見逃し', '追跡', '影響のない資産の継続率', '止めた出品額（円）', '判断までの時間'], ['A', 'B', 'C', 'D'].map(m => { const x = row(m); return h('tr', {class: m === method ? 'selected' : null, 'data-compare': m},
      h('td', null, METHOD_JA[m][0]), h('td', {class: 'num'}, intText(x.stops)), h('td', {class: 'num'}, intText(x.fp)), h('td', {class: 'num'}, intText(x.fn)), h('td', {class: 'num'}, intText(x.follow)), h('td', {class: 'num'}, ratePct(x.unrelated)), h('td', {class: 'num'}, num(x.frozen)), h('td', {class: 'small'}, x.time)); }),
      {testid: 'method-compare', stack: true}),
    h('p', {class: 'explain'}, 'B の最終的な判定は、正解と同じ全件の再計算なので、正確さは独立した結果ではありません。D は、人が判断した評価に結び付く来歴の変更も、判断を使い回さずに止めます。そのため、止める必要がある件数より多く止めることがあります。')));
  // Where D did worse than another method: extracted from the whole summary, independent of the selection.
  const worse = [];
  for (const c of S.core || []) {
    const m = c.scenarios.find(x => x.id === 'G-METHODOLOGY_V1_TO_V2');
    if (m && m.methods.D.market_strict.fn) worse.push('NaFT Core 由来 ' + c.n + '件：方法論の識別子の変更も止める基準（strict）では、D は市場の資産 ' + m.methods.D.market_strict.fn + '件を見逃します（通常の基準では見逃し ' + m.methods.D.market.fn + '件）。D は、検証の結果が同じなら識別子の変更だけでは止めないためです。');
    const full = c.scenarios.filter(x => x.group === 'ratio' && x.ratio === 1), slower = full.filter(x => x.timing_ms.D_analysis + x.timing_ms.D_market_decision > x.timing_ms.B_window);
    if (slower.length) worse.push('NaFT Core 由来 ' + c.n + '件：変更率 100% の ' + full.length + 'シナリオのうち ' + slower.length + 'つで、D の判断時間が B の全件の再計算より長くなりました。');
  }
  const scaleFull = (S.scale || []).map(c => ({c, x: c.scenarios.find(x => x.id === 'R-1')})).filter(({x}) => x && x.methods.D.timing && x.methods.B.timing);
  const slowerCells = scaleFull.filter(({x}) => x.methods.D.timing.p50_ms > x.methods.B.timing.p50_ms);
  if (slowerCells.length) {
    const top = slowerCells.slice().sort((a, b) => b.c.n - a.c.n || b.x.methods.D.timing.p50_ms / b.x.methods.B.timing.p50_ms - a.x.methods.D.timing.p50_ms / a.x.methods.B.timing.p50_ms)[0];
    worse.push('市場単体の合成：変更率 100% では、' + scaleFull.length + 'セルのうち ' + slowerCells.length + 'セルで D の p50 が B より遅くなりました（例：' + (FAMILY_JA['STRUCT_' + top.c.structure] || top.c.structure) + ' ' + num(String(top.c.n)) + '件で D ' + msText(top.x.methods.D.timing.p50_ms) + '、B ' + msText(top.x.methods.B.timing.p50_ms) + '）。');
  }
  const faultMiss = (S.scale || []).flatMap(c => c.scenarios.filter(x => x.kind === 'fault' && x.methods.D_no_check).map(x => x.methods.D_no_check.confusion.fn)), maxMiss = Math.max(0, ...faultMiss);
  if (maxMiss) worse.push('依存グラフの欠けを注入した実験：宣言された入力との照合を外すと、D は最大 ' + maxMiss + '件を見逃しました。照合がある状態では見逃しは 0件ですが、その分だけ止めすぎが増えます。');
  const dOver = (S.scale || []).reduce((a, c) => a + c.scenarios.filter(x => x.kind !== 'fault' && x.methods.D && x.methods.D.confusion.fp > 0).length, 0);
  if (dOver) worse.push('人が判断した評価に結び付く来歴の変更は、判断を使い回さずに止めるので、合成の ' + dOver + 'シナリオで D にも止めすぎが出ています。');
  put(view, h('div', {class: 'card', 'data-testid': 'd-worse'}, h('h2', null, 'D が他の方式より不利だった測定'), h('p', {class: 'small muted'}, '測定結果のファイル全体から自動で取り出しています。選んでいるデータやシナリオには左右されません。'),
    worse.length ? h('ul', {class: 'small'}, worse.map(w => h('li', null, w))) : h('div', {class: 'empty'}, '該当する測定はありません')));
  // Fault injection (D only) and provenance of the numbers
  const faults = ds.kind === 'scale' ? ds.data.scenarios.filter(x => x.kind === 'fault') : [];
  if (faults.length) put(view, h('div', {class: 'card'}, h('h2', null, '依存グラフの欠けを注入したとき（D のみ）'),
    h('p', {class: 'small muted'}, '逆引きの索引から辺を一定の割合で取り除き、宣言された入力との照合がある場合とない場合を比べます。照合がないと、止めるべき資産を見逃します。'),
    table(['取り除いた割合', '照合', '止めた資産', '止めすぎ', '見逃し'], faults.flatMap(f => Object.entries(f.methods).map(([m, v]) => h('tr', null, h('td', {class: 'num'}, ratePct(f.drop_fraction)), h('td', null, m === 'D_declared_check' ? 'あり' : 'なし'),
      h('td', {class: 'num'}, intText(v.confusion.stops)), h('td', {class: 'num'}, intText(v.confusion.fp)), h('td', {class: 'num'}, intText(v.confusion.fn))))), {testid: 'fault-table'})));
  const src = ds.kind === 'core' ? S.sources.core : S.sources.scale;
  put(view, h('div', {class: 'card'}, h('h2', null, '測定の条件'), h('dl', {class: 'kv'},
    h('dt', null, 'ファイル'), h('dd', {class: 'mono small'}, src.file + ' ・ SHA-256 ' + short(src.sha256)),
    ds.kind === 'core' ? [h('dt', null, 'NaFT Core'), h('dd', {class: 'mono small'}, src.naft_commit)] : null,
    h('dt', null, '環境'), h('dd', {class: 'small'}, 'Node ' + src.environment.node + ' ・ ' + src.environment.cpus + ' CPU ・ ' + (src.environment.cpu_model || '') + ' ・ メモリ ' + num(String(src.environment.total_memory_mb)) + ' MB'),
    h('dt', null, '繰り返し'), h('dd', {class: 'small'}, ds.kind === 'core' ? '各方式 ' + src.parameters.repeat + '回の中央値（ウォームアップ 1シナリオ）' : 'ウォームアップ ' + src.parameters.warmup + '回、測定 ' + src.parameters.runs + '回。測定の回数が少ないので、p95 と p99 は最大値に近く、裾の推定ではありません'),
    h('dt', null, '失敗'), h('dd', {class: 'small'}, '記録された失敗 ' + src.failures + '件' + (src.gates ? ' ・ 正しさのゲート ' + src.gates.total + '件中 不合格 ' + src.gates.failed + '件' : '')))));
}

// ------------------------------------------------------------------ routing
const ROUTES = {market: renderMarket, trade: renderTrade, asset: renderAsset, seller: renderSeller, portfolio: renderPortfolio, evidence: renderEvidence, risk: renderRisk, producer: renderProducer, coop: renderCoop,
  impact: renderImpact, research: renderResearch, ...tradingViews, institutional: showInstitutional, settlement: settlementPages.settlement, dvp: settlementPages.dvp,
  carbon: carbonPages.carbon};
const TITLES = PAGE_JA;
let navigated = false;
let renderVersion = 0;
async function render() {
  const version = ++renderVersion;
  const [, rawName = 'market', rawArg] = (location.hash || '#/market').split('?')[0].split('/');
  const name = Object.hasOwn(ROUTES, rawName) ? rawName : 'market';
  let arg;
  try { arg = rawArg ? decodeURIComponent(rawArg) : undefined; } catch { arg = undefined; }
  const fn = ROUTES[name];
  document.title = TITLES[name] + (arg ? ' ' + arg.slice(0, 20) : '') + ' — NaFT Market（研究用サンドボックス）';
  document.querySelectorAll('[data-nav]').forEach(a => { if (a.dataset.nav === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  document.querySelectorAll('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === name));
  const view = document.getElementById('view'), next = document.createElement('div');
  try { await fn(next, arg); }
  catch (e) { next.replaceChildren(h('div', {class: 'notice danger'}, '読み込みに失敗しました：' + errorText(e))); }
  if (version !== renderVersion) return;
  view.replaceChildren(next);
  if (navigated) { navigated = false; view.focus({preventScroll: true}); window.scrollTo(0, 0); }   // screen readers start at the new page
  renderStatus();
}
async function login(userId) {
  state.sessionVersion++;
  renderVersion++;
  const selector = document.getElementById('persona');
  selector.disabled = true;
  document.getElementById('view').replaceChildren();
  try {
    if (state.token) await api('POST', '/api/v1/session/logout', {}).catch(() => {});
    state.token = null;
    state.user = null;
    try { sessionStorage.removeItem('nftm-token'); } catch {}
    if (!userId) return;
    const r = await api('POST', '/api/v1/session/demo-login', {user_id: userId});
    state.token = r.token;
    state.user = r.user;
    try { sessionStorage.setItem('nftm-token', r.token); } catch {}
    toast(r.user.display_name + ' としてサンドボックスに入りました');
  } finally {
    selector.value = state.user?.user_id ?? '';
    selector.disabled = false;
    await render();
  }
}
async function boot() {
  const {personas} = await api('GET', '/api/v1/sandbox/personas');
  state.personas = personas;
  const sel = document.getElementById('persona');
  for (const p of personas) sel.append(h('option', {value: p.user_id}, p.display_name));
  try {
    const saved = sessionStorage.getItem('nftm-token');
    if (saved) { state.token = saved; const me = await api('GET', '/api/v1/session/me'); state.user = me.user; sel.value = me.user.user_id; }
  } catch { state.token = null; }
  sel.addEventListener('change', e => login(e.target.value).catch(err => toast(errorText(err), true)));
  const cur = document.getElementById('display-currency');
  try { state.display = sessionStorage.getItem('nftm-display') || 'JPY'; } catch {}
  cur.value = state.display;
  cur.addEventListener('change', e => { state.display = e.target.value; try { sessionStorage.setItem('nftm-display', state.display); } catch {} render(); });
  window.addEventListener('hashchange', () => { navigated = true; render(); });
  const skip = document.getElementById('skip');
  if (skip) skip.addEventListener('click', () => document.getElementById('view').focus());
  await render();
}
boot();
