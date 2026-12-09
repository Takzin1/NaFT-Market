// Phase IV settlement center: DvP overview, pending and finished settlements, wallet layers, reconciliation and evidence.
// Read views are plain renderings of API responses; every change goes through a POST route (MarketService.execute).
import {SETTLEMENT_JA as T, DVP_STATUS_JA, DVP_METHOD_JA, LAYER_JA, FINDING_JA, EXCEPTION_STATUS_JA, OUTCOME_JA, RESOLUTION_REASON_JA,
  SCENARIO_JA, REVERIFICATION_JA} from './messages-ja.js';

const root = '/api/v1';
const TABS = ['overview', 'pending', 'history', 'wallet', 'reconciliation', 'evidence'];
const OPEN = ['PENDING', 'RESERVED', 'PREPARED', 'EXECUTING', 'CONFIRMING', 'RECONCILIATION_REQUIRED'];
const SCENARIOS = Object.keys(SCENARIO_JA);
const CURRENCIES = ['SIM-USDC', 'SIM-JPYC', 'SIM-JPY'];
const CANCEL_REASON = 'PARTY_WITHDREW';
const HEX64 = /^[0-9a-f]{64}$/;

export function settlementViews({h, api, act, has, needLogin, state, fmtTime, badge, table, input, select, label}) {
  const num = v => typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v) ? v.replace(/^(-?[0-9]+)/, i => i.replace(/\B(?=([0-9]{3})+(?![0-9]))/g, ',')) : v;
  const short = hash => hash ? hash.slice(0, 10) + '…' + hash.slice(-6) : '—';
  const staff = () => ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'].some(has);
  const status = s => badge(DVP_STATUS_JA[s] ?? s, s === 'SETTLED' ? 'ok' : s === 'RECONCILIATION_REQUIRED' ? 'danger' : ['FAILED', 'EXPIRED', 'CANCELLED'].includes(s) ? 'info' : 'warn');
  const exceptionStatus = s => badge(EXCEPTION_STATUS_JA[s] ?? s, s === 'RESOLVED' ? 'ok' : s === 'PROPOSED' ? 'warn' : 'danger');
  const method = m => h('span', {class: 'nowrap'}, DVP_METHOD_JA[m] ?? m);
  const code = text => h('span', {class: 'explain mono'}, text);
  const kv = fields => h('dl', {class: 'kv'}, fields.flatMap(([name, value]) => [h('dt', null, name), h('dd', null, value ?? '—')]));
  const card = (title, ...body) => h('section', {class: 'card'}, h('h2', null, title), body);
  const post = (path, body) => api('POST', root + path, body);
  const idLink = id => h('a', {class: 'mono id', href: '#/dvp/' + encodeURIComponent(id)}, id);
  const amount = (value, currency) => h('span', {class: 'nowrap'}, num(value) + ' ' + currency);

  function header(tab) {
    const link = (href, key, current) => h('a', {href, class: 'btn-link', 'aria-current': current ? 'page' : null}, T[key]);
    const roles = Object.entries(T.roles).filter(([role]) => has(role));
    return [
      h('h1', null, T.title), h('p', {class: 'lead'}, T.lead), h('div', {class: 'notice info', 'data-testid': 'settlement-demo-label'}, T.demo),
      h('nav', {class: 'row-actions exchange-subnav', 'aria-label': T.views, 'data-testid': 'settlement-views'},
        link('#/settlement', 'overview', tab === 'overview'), link('#/trade', 'orderBook'), link('#/rfq', 'rfq'), link('#/portfolio', 'portfolio'),
        link('#/settlement/wallet', 'wallet', tab === 'wallet'), link('#/settlement/pending', 'pending', tab === 'pending'), link('#/settlement/history', 'history', tab === 'history'),
        link('#/institutional', 'compliance'), link('#/settlement/reconciliation', 'reconciliation', tab === 'reconciliation'), link('#/settlement/evidence', 'evidence', tab === 'evidence')),
      h('section', {class: 'card', 'data-testid': 'settlement-role'}, h('h2', null, T.roleTitle),
        roles.length ? h('ul', null, roles.map(([role, [name, text]]) => h('li', {'data-role': role}, h('strong', null, name), '：', text))) : h('p', null, T.roleNone))
    ];
  }

  function settlementRows(list, actions) {
    return list.map(s => h('tr', {'data-dvp': s.dvp_id},
      h('td', null, idLink(s.dvp_id), code(s.trade_kind || '')),
      h('td', {class: 'nowrap'}, h('a', {href: '#/asset/' + s.asset_id}, s.asset_id), h('span', {class: 'explain'}, s.asset_title)),
      h('td', null, method(s.method)),
      h('td', {class: 'num'}, num(s.quantity)),
      h('td', {class: 'num'}, amount(s.buyer_pays, s.currency)),
      h('td', null, s.seller_tenant + ' → ' + s.buyer_tenant),
      h('td', null, status(s.status), s.blocked_reasons.length ? h('span', {class: 'explain'}, T.blocked + '：' + s.blocked_reasons.join('、')) : null),
      actions ? h('td', null, actions(s)) : null));
  }
  const settlementHeaders = withActions => [T.id, T.asset, T.method, {label: T.quantity, num: true}, {label: T.buyerPays, num: true}, T.seller + ' → ' + T.buyer, T.status,
    ...(withActions ? [T.actions] : [])];

  // -------------------------------------------------------------- overview
  async function overview(view) {
    const {settlements, overview: o} = await api('GET', root + '/dvp-settlements');
    const counts = obj => Object.entries(obj).sort(([a], [b]) => a.localeCompare(b));
    view.append(
      h('div', {class: 'grid stats', 'data-testid': 'settlement-overview'},
        h('div', {class: 'card stat'}, h('span', {class: 'muted small'}, T.total), h('strong', {'data-stat': 'total'}, String(o.total))),
        h('div', {class: 'card stat'}, h('span', {class: 'muted small'}, T.openExceptions), h('strong', {'data-stat': 'open-exceptions'}, String(o.open_exceptions))),
        h('div', {class: 'card stat'}, h('span', {class: 'muted small'}, T.inFlight),
          Object.keys(o.in_flight_minor).length ? counts(o.in_flight_minor).map(([cur, v]) => h('div', {class: 'mono'}, num(v) + ' ' + cur + '（最小単位）')) : h('strong', null, '0'))),
      h('div', {class: 'grid two'},
        card(T.byStatus, table([T.status, {label: '件数', num: true}], counts(o.by_status).map(([s, n]) => h('tr', null, h('td', null, status(s)), h('td', {class: 'num'}, String(n)))), {empty: T.noSettlements})),
        card(T.byMethod, table([T.method, {label: '件数', num: true}], counts(o.by_method).map(([m, n]) => h('tr', null, h('td', null, method(m)), h('td', {class: 'num'}, String(n)))), {empty: T.noSettlements}))),
      card(T.latest, table(settlementHeaders(false), settlementRows(settlements.slice(0, 10)), {testid: 'settlement-latest', empty: T.noSettlements, stack: true})));
  }

  // -------------------------------------------------------------- pending (actions by role)
  function rowActions(s) {
    const out = [];
    const mine = side => state.user && (side === 'buyer' ? s.buyer_tenant : s.seller_tenant) === state.user.tenant_id;
    const button = (text, onclick, attrs = {}) => h('button', {class: 'small', type: 'button', onclick, ...attrs}, text);
    if (has('TRADER') && s.status === 'PENDING' && mine('buyer'))
      out.push(button(T.accept, e => act(e.target, () => post('/dvp-settlements/' + s.dvp_id + '/accept', {}), T.accepted), {'data-action': 'accept'}));
    if ((has('TRADER') && (mine('buyer') || mine('seller')) || has('MARKET_ADMIN')) && ['PENDING', 'RESERVED', 'PREPARED'].includes(s.status))
      out.push(button(T.cancel, e => act(e.target, () => post('/dvp-settlements/' + s.dvp_id + '/cancel', {reason: has('MARKET_ADMIN') ? 'OPERATOR_DECISION' : CANCEL_REASON}), T.cancelled), {'data-action': 'cancel', class: 'small secondary'}));
    if (has('MARKET_ADMIN') && ['RESERVED', 'PREPARED'].includes(s.status))
      out.push(button(T.prepare, e => act(e.target, () => post('/dvp-settlements/' + s.dvp_id + '/prepare', {}), T.prepared), {'data-action': 'prepare', class: 'small secondary'}));
    if (has('MARKET_ADMIN') && s.status === 'PREPARED' && s.context_hash)
      out.push(button(T.execute, e => act(e.target, () => post('/dvp-settlements/' + s.dvp_id + '/execute', {expected_context_hash: s.context_hash}), T.executed), {'data-action': 'execute'}));
    if (has('MARKET_ADMIN') && ['EXECUTING', 'CONFIRMING'].includes(s.status) && s.method !== 'INTERNAL_ATOMIC') {
      const scenario = select('scenario', SCENARIOS.map(x => [x, SCENARIO_JA[x] + '（' + x + '）']), 'FINALIZE');
      scenario.setAttribute('aria-label', s.dvp_id + ' ' + T.scenario);
      out.push(h('span', {class: 'row-actions'}, scenario, button(T.runScenario, e => act(e.target, () => post('/admin/settlement/mock-provider-step', {dvp_id: s.dvp_id, scenario: scenario.value}), T.scenarioSent),
        {'data-action': 'provider-step'})));
    }
    return out.length ? h('div', {class: 'row-actions'}, out) : '—';
  }

  async function proposeForm() {
    const [{assets}, personas] = [await api('GET', root + '/market/assets'), state.personas];
    const buyers = [...new Set(personas.filter(p => p.roles.includes('TRADER') && p.tenant_id !== state.user.tenant_id).map(p => p.tenant_id))].sort();
    const asset = select('asset_id', assets.map(a => [a.asset_id, a.asset_id + ' ' + a.title]));
    const quantity = input('quantity', '1', {inputmode: 'decimal', pattern: '[0-9]+(\\.[0-9]{1,3})?', maxlength: 30});
    const buyer = select('buyer_tenant', buyers.map(t => [t, t]));
    const currency = select('currency', CURRENCIES.map(c => [c, c]), 'SIM-USDC');
    const price = input('price', '10', {inputmode: 'decimal', pattern: '[0-9]+(\\.[0-9]+)?', maxlength: 40});
    const dvpMethod = select('method', Object.entries(DVP_METHOD_JA), 'ESCROW');
    const minutes = input('deadline_minutes', '60', {type: 'number', min: 1, max: 10080});
    const button = h('button', {type: 'submit'}, T.propose);
    return card(T.propose, h('p', {class: 'small'}, T.proposeHelp), h('form', {class: 'toolbar phase3-form', 'data-testid': 'dvp-propose', onsubmit: event => {
      event.preventDefault();
      act(button, () => post('/dvp-settlements', {asset_id: asset.value, quantity: quantity.value.trim(), buyer_tenant: buyer.value, currency: currency.value, price: price.value.trim(),
        method: dvpMethod.value, deadline_ms: Date.now() + Number(minutes.value) * 60_000}), r => T.proposed + '（' + r.result.settlement.dvp_id + '）');
    }}, label(T.asset, asset), label(T.quantity, quantity), label(T.buyerTenant, buyer), label(T.currency, currency), label(T.price, price), label(T.method, dvpMethod),
    label(T.deadlineMinutes, minutes), button));
  }

  async function pending(view) {
    const {settlements} = await api('GET', root + '/dvp-settlements');
    const open = settlements.filter(s => OPEN.includes(s.status));
    if (has('TRADER')) view.append(await proposeForm());
    view.append(card(T.pending, table(settlementHeaders(true), settlementRows(open, rowActions), {testid: 'settlement-pending', empty: T.noPending, stack: true})));
  }

  // -------------------------------------------------------------- history
  async function history(view) {
    const {settlements} = await api('GET', root + '/dvp-settlements');
    const done = settlements.filter(s => !OPEN.includes(s.status));
    const rows = done.map(s => h('tr', {'data-dvp': s.dvp_id},
      h('td', null, idLink(s.dvp_id)), h('td', null, method(s.method)), h('td', null, status(s.status)),
      h('td', {class: 'num'}, amount(s.buyer_pays, s.currency)), h('td', {class: 'num'}, amount(s.seller_receives, s.currency)), h('td', {class: 'num'}, amount(s.fees, s.currency)),
      h('td', {class: 'mono small'}, s.external_refs.length ? s.external_refs.map(r => r.provider_id + ' / ' + r.external_ref).join('、') : '—'),
      h('td', null, s.corrections.length ? s.corrections.map(c => c.kind + '（' + c.exception_id + '）').join('、') : '—'),
      h('td', null, fmtTime(s.settled_at || s.history.at(-1)?.at))));
    view.append(card(T.history, table([T.id, T.method, T.status, {label: T.buyerPays, num: true}, {label: T.sellerReceives, num: true}, {label: T.fees, num: true}, T.externalRefs, T.corrections, T.at],
      rows, {testid: 'settlement-history', empty: T.noHistory, stack: true})));
  }

  // -------------------------------------------------------------- wallet (ledger layers)
  async function wallet(view) {
    const {wallet: w} = await api('GET', root + '/dvp-wallet');
    view.append(h('p', {class: 'small'}, T.walletHelp));
    for (const t of w.tenants) {
      const rows = t.instruments.map(i => h('tr', {'data-instrument': i.instrument}, h('td', {class: 'mono'}, i.instrument), w.layers.map(k => h('td', {class: 'num', 'data-layer': k}, num(i[k])))));
      view.append(card(T.tenant + ' ' + t.tenant_id, table([T.instrument, ...w.layers.map(k => ({label: LAYER_JA[k] ?? k, num: true}))], rows,
        {testid: 'wallet-' + t.tenant_id, empty: T.noWallet, stack: true})));
    }
    if (!w.tenants.length) view.append(h('div', {class: 'empty'}, T.noWallet));
    view.append(h('p', {class: 'muted small'}, w.boundary));
  }

  // -------------------------------------------------------------- reconciliation center
  function exceptionActions(x) {
    if (!has('RISK_OFFICER') || x.status === 'RESOLVED') return x.resolution ? h('span', {class: 'small'}, OUTCOME_JA[x.resolution.outcome] ?? x.resolution.outcome) : '—';
    if (x.status === 'PROPOSED') {
      if (x.proposal.by === state.user.user_id) return h('span', {class: 'small', 'data-waiting': x.exception_id}, T.waitSecond);
      const decide = decision => e => act(e.target, () => post('/reconciliation/exceptions/' + x.exception_id + '/approve', {decision}), decision === 'APPROVE' ? T.approved : T.rejected);
      return h('div', {class: 'row-actions'}, h('button', {class: 'small', type: 'button', 'data-action': 'approve', onclick: decide('APPROVE')}, T.approve),
        h('button', {class: 'small secondary', type: 'button', 'data-action': 'reject', onclick: decide('REJECT')}, T.reject));
    }
    const outcome = select('outcome', Object.entries(OUTCOME_JA)), reason = select('reason', Object.entries(RESOLUTION_REASON_JA));
    const evidence = input('evidence_reference', '', {pattern: '[0-9a-f]{64}', maxlength: 64, spellcheck: false});
    const external = input('external_ref', '', {required: false, maxlength: 120, spellcheck: false});
    const button = h('button', {type: 'submit', class: 'small'}, T.proposeResolution);
    return h('form', {class: 'toolbar phase3-form', 'data-propose': x.exception_id, onsubmit: event => {
      event.preventDefault();
      const body = {outcome: outcome.value, reason: reason.value, evidence_reference: evidence.value.trim().toLowerCase()};
      if (external.value.trim()) body.external_ref = external.value.trim();
      if (!HEX64.test(body.evidence_reference)) { evidence.reportValidity(); return; }
      act(button, () => post('/reconciliation/exceptions/' + x.exception_id + '/propose', body), T.resolutionProposed);
    }}, label(T.outcome, outcome), label(T.reason, reason), label(T.evidenceRef, evidence), label(T.externalRef, external), button);
  }

  async function reconciliation(view) {
    const r = await api('GET', root + '/reconciliation');
    view.append(h('p', {class: 'small'}, T.reconHelp));
    if (has('MARKET_ADMIN') || has('RISK_OFFICER')) view.append(h('div', {class: 'row-actions', 'data-testid': 'reconcile-mock'}, ['ESCROW', 'ONCHAIN_LOCAL'].map(m =>
      h('button', {type: 'button', class: 'secondary', 'data-method': m, onclick: e => act(e.target, () => post('/admin/settlement/reconcile-mock', {method: m}),
        x => T.reconciled + '（' + x.result.run.run_id + '）')}, T.runMock + '：' + DVP_METHOD_JA[m]))));
    const exceptionRows = r.exceptions.map(x => h('tr', {'data-exception': x.exception_id},
      h('td', {class: 'mono id'}, x.exception_id), h('td', null, FINDING_JA[x.kind] ?? x.kind, code(x.kind)), h('td', null, x.dvp_id ? idLink(x.dvp_id) : '—'),
      h('td', null, exceptionStatus(x.status)),
      h('td', {class: 'small'}, x.proposal ? (OUTCOME_JA[x.proposal.outcome] ?? x.proposal.outcome) + '（' + T.proposedBy + '：' + x.proposal.by + '）' : '—'),
      h('td', null, exceptionActions(x))));
    const runRows = r.runs.map(run => h('tr', {'data-run': run.run_id},
      h('td', {class: 'mono id'}, run.run_id), h('td', {class: 'mono small'}, run.engine), h('td', {class: 'num'}, String(run.auto_applied.length)),
      h('td', {class: 'num'}, String(run.exceptions.length)), h('td', {class: 'num'}, String((run.already_decided || []).length)), h('td', null, fmtTime(new Date(run.at_ms).toISOString()))));
    const noticeRows = r.notices.slice(0, 50).map(n => h('tr', null, h('td', {class: 'mono small'}, n.notice_id), h('td', null, n.dvp_id ? idLink(n.dvp_id) : '—'),
      h('td', null, n.kind), h('td', {class: 'num'}, String(n.sequence)), h('td', {class: 'small'}, n.effect), h('td', null, n.status_after ? status(n.status_after) : '—')));
    view.append(
      card(T.exceptions, table([T.exception, T.kind, T.id, T.status, T.proposal, T.actions], exceptionRows, {testid: 'reconciliation-exceptions', empty: T.noExceptions, stack: true})),
      card(T.runs, table([T.run, T.engine, {label: T.autoApplied, num: true}, {label: T.opened, num: true}, {label: T.alreadyDecided, num: true}, T.at], runRows,
        {testid: 'reconciliation-runs', empty: T.noRuns, stack: true})),
      card(T.notices, table([T.notice, T.id, T.kind, {label: T.sequence, num: true}, T.effect, T.status], noticeRows, {testid: 'settlement-notices', empty: T.noNotices, stack: true})));
  }

  // -------------------------------------------------------------- evidence explorer (list)
  async function evidence(view) {
    const {settlements} = await api('GET', root + '/dvp-settlements');
    view.append(h('p', {class: 'small'}, T.evidenceHelp), card(T.evidence, table([T.id, T.method, T.status, T.created, ''], settlements.map(s => h('tr', {'data-dvp': s.dvp_id},
      h('td', null, idLink(s.dvp_id)), h('td', null, method(s.method)), h('td', null, status(s.status)), h('td', null, fmtTime(s.created_at)),
      h('td', null, h('a', {class: 'btn-link', href: '#/dvp/' + encodeURIComponent(s.dvp_id)}, T.openEvidence)))), {testid: 'evidence-list', empty: T.noSettlements, stack: true})));
  }

  const pages = {overview, pending, history, wallet, reconciliation, evidence};
  async function settlement(view, tab) {
    const current = TABS.includes(tab) ? tab : 'overview';
    view.append(...header(current));
    if (!state.user) { view.append(needLogin(T.title + 'の表示')); return; }
    if (current === 'reconciliation' && !staff()) { view.append(h('div', {class: 'notice warn'}, T.roles.RISK_OFFICER[0] + '、' + T.roles.MARKET_ADMIN[0] + '、' + T.roles.AUDITOR[0] + 'が使う画面です。')); return; }
    await pages[current](view);
  }

  // -------------------------------------------------------------- one settlement: details, re-verification, signed evidence
  async function dvp(view, id) {
    view.append(h('h1', null, T.detailTitle), h('div', {class: 'notice info'}, T.demo), h('p', null, h('a', {href: '#/settlement/evidence'}, '← ' + T.evidence)));
    if (!state.user) { view.append(needLogin(T.detailTitle + 'の表示')); return; }
    if (!id) { view.append(h('div', {class: 'empty'}, T.notFound)); return; }
    const [{settlement: s}, {reverification: rv}, ev] = await Promise.all([api('GET', root + '/dvp-settlements/' + encodeURIComponent(id)),
      api('GET', root + '/dvp-settlements/' + encodeURIComponent(id) + '/reverification'), api('GET', root + '/dvp-settlements/' + encodeURIComponent(id) + '/evidence')]);
    const b = ev.bundle;
    const download = h('button', {type: 'button', class: 'secondary', 'data-action': 'download-bundle', onclick: () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(b, null, 2) + '\n'], {type: 'application/json'}));
      const a = h('a', {href: url, download: s.dvp_id + '-evidence.json'});
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }}, T.download);
    const historyRows = s.history.map(e => h('tr', null, h('td', null, e.from ? status(e.from) : '—'), h('td', null, status(e.to)), h('td', {class: 'small mono'}, e.cause),
      h('td', {class: 'small'}, e.by), h('td', null, fmtTime(e.at)), h('td', {class: 'num'}, e.journal_seq ?? '—')));
    const changes = rv.current.changes_since_preparation;
    view.append(
      h('section', {class: 'card', 'data-testid': 'dvp-detail', 'data-dvp': s.dvp_id}, h('h2', null, s.dvp_id, ' ', status(s.status)), kv([
        [T.asset, s.asset_id + ' ' + s.asset_title], [T.method, method(s.method)], [T.quantity, num(s.quantity)], [T.buyerPays, amount(s.buyer_pays, s.currency)],
        [T.sellerReceives, amount(s.seller_receives, s.currency)], [T.fees, amount(s.fees, s.currency)], [T.seller + ' → ' + T.buyer, s.seller_tenant + ' → ' + s.buyer_tenant],
        [T.deadline, fmtTime(s.deadline)], [T.settled, fmtTime(s.settled_at)],
        [T.externalRefs, s.external_refs.length ? s.external_refs.map(r => r.provider_id + ' / ' + r.external_ref).join('、') : '—'],
        [T.corrections, s.corrections.length ? s.corrections.map(c => c.kind + '（' + c.exception_id + '）').join('、') : '—']])),
      card(T.historyTitle, table([T.from, T.to, T.cause, T.by, T.at, {label: 'ジャーナル', num: true}], historyRows, {testid: 'dvp-history', stack: true})),
      h('section', {class: 'card', 'data-testid': 'dvp-reverification'}, h('h2', null, T.reverification), kv([
        [T.historical, h('span', null, REVERIFICATION_JA[rv.historical.validity] ?? rv.historical.validity, code(rv.historical.validity))],
        [T.current, h('span', null, REVERIFICATION_JA[rv.current.conformity] ?? rv.current.conformity, code(rv.current.conformity),
          rv.current.failures.length ? h('span', {class: 'explain'}, rv.current.failures.join('、')) : null)],
        [T.recordedPolicy, rv.rules.recorded_policy ? rv.rules.recorded_policy.version + '（' + short(rv.rules.recorded_policy.policy_hash) + '）' : '—'],
        [T.currentPolicy, rv.rules.current_policy ? rv.rules.current_policy.version + '（' + short(rv.rules.current_policy.policy_hash) + '）' : '—']]),
        h('h3', null, T.changes), changes.length ? h('ul', null, changes.map(c => h('li', {class: 'small mono'}, c.field + '：' + JSON.stringify(c.at_preparation) + ' → ' + JSON.stringify(c.now))))
          : h('p', {class: 'small'}, T.noChanges), h('p', {class: 'muted small'}, T.unchanged)),
      h('section', {class: 'card', 'data-testid': 'dvp-bundle'}, h('h2', null, T.bundle), h('p', {class: 'small'}, T.bundleNote), kv([
        [T.keyId, h('span', {class: 'mono'}, b.key_id)], [T.bodyHash, h('span', {class: 'mono', 'data-body-hash': b.body_hash}, b.body_hash)], [T.signedAt, fmtTime(new Date(b.signed_at_ms).toISOString())],
        [T.journalRefs, String(b.body.journal.refs.length)], [T.verifyWith, h('code', null, ev.verify_with)]]), download, h('p', {class: 'muted small'}, b.boundary)));
  }

  return {settlement, dvp};
}
