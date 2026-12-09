import {INSTITUTIONAL_JA as T, INSTITUTIONAL_STATUS_JA as STATUS} from './messages-ja.js';

const root = '/api/v1';
const currencies = ['SIM-USDC', 'SIM-JPYC', 'SIM-JPY'];
const ms = 60_000;

export function exchangeViews({h, api, act, has, needLogin, state, fmtTime, badge, submitTrade, form, input, select, label}) {
  const refresh = () => h('button', {class: 'secondary', type: 'button', onclick: () => act(null, async () => {}, T.refresh)}, T.refresh);
  const heading = (page, help) => [
    h('h1', null, T[page]), h('p', {class: 'lead'}, help),
    h('nav', {class: 'row-actions exchange-subnav', 'aria-label': T.tradeForms},
      [['exchange', 'fixed'], ['rfq', 'rfq'], ['retirement', 'retirement']].map(([route, key]) => h('a', {
        href: '#/' + route, class: 'btn-link', 'aria-current': key === page ? 'page' : null
      }, T[key])), refresh())
  ];
  const value = (control) => control.value.trim();
  const decimal = (name, initial, readOnly = false) => input(name, initial, {
    inputmode: 'decimal', pattern: '[0-9]+(\\.[0-9]+)?', maxlength: 60, readonly: readOnly
  });
  const minutes = (name, initial) => input(name, initial, {type: 'number', min: 1, max: 10080});
  const status = s => badge(STATUS[s] ?? s, ['FILLED', 'REGISTRY_CONFIRMED', 'ACCEPTED'].includes(s) ? 'ok' : 'info');
  const tradeResult = message => r => r.proposal ? T.proposalSent : message;
  const empty = message => h('div', {class: 'empty'}, message);
  const settleMessage = r => r.proposal ? T.proposalSent : '約定しました（' + r.result.trade.trade_id + '）';

  async function fixed(view, assetId) {
    const query = assetId ? '?asset_id=' + encodeURIComponent(assetId) : '';
    const {listings} = await api('GET', root + '/market/listings' + query);
    const rows = listings.map(listing => {
      const quantity = decimal('quantity', listing.divisible ? '1' : listing.remaining, !listing.divisible);
      return h('article', {class: 'card stack-layout', 'data-listing': listing.listing_id},
        h('div', {class: 'toolbar'}, h('h2', null, h('a', {href: '#/asset/' + listing.asset_id}, listing.title)),
          badge(listing.tradable ? '取引可能' : '停止中', listing.tradable ? 'ok' : 'danger')),
        h('dl', {class: 'kv'},
          h('dt', null, T.listing), h('dd', {class: 'mono'}, listing.listing_id),
          h('dt', null, '売り手'), h('dd', null, listing.seller_display_name || '—'),
          h('dt', null, T.unitPrice), h('dd', null, listing.price + ' ' + listing.currency),
          h('dt', null, T.available), h('dd', null, listing.remaining)),
        has('TRADER') && listing.tradable ? form([label(T.amount, quantity)], T.buy, () => submitTrade('BUY_LISTING',
          root + '/listings/' + listing.listing_id + '/buy', {listing_id: listing.listing_id, quantity: value(quantity), expected_price: listing.price}), settleMessage) : null);
    });
    view.append(...heading('fixed', T.fixedHelp), ...(state.user ? [] : [needLogin(T.buy)]),
      rows.length ? h('div', {class: 'grid two'}, rows) : empty(T.noListings));
  }

  function rfqCard(rfq, assetTitles) {
    const open = rfq.status === 'OPEN', trader = has('TRADER');
    const activeAnswer = rfq.responses.some(response => response.own && response.status === 'OPEN');
    const price = decimal('price', '');
    const validity = minutes('valid-for', '30');
    const path = root + '/rfqs/' + rfq.rfq_id;
    return h('article', {class: 'card stack-layout', 'data-rfq': rfq.rfq_id},
      h('h2', null, assetTitles.get(rfq.asset_id) || rfq.asset_id),
      h('div', {class: 'row-actions'}, h('span', {class: 'mono id'}, rfq.rfq_id),
        badge(rfq.mode === 'BILATERAL' ? T.bilateral : T.openRfq), status(rfq.status)),
      h('dl', {class: 'kv'},
        h('dt', null, T.amount), h('dd', null, rfq.quantity),
        h('dt', null, T.currency), h('dd', null, rfq.currency),
        h('dt', null, T.expiry), h('dd', null, fmtTime(rfq.expires_at)),
        rfq.invited_tenants ? [h('dt', null, T.counterparty), h('dd', null, rfq.invited_tenants.join('、'))] : null),
      open && trader && rfq.own ? form([], T.cancelRfq, () => api('POST', path + '/cancel', {}), '見積依頼を取り消しました') : null,
      open && trader && !rfq.own && !activeAnswer ? form([label(T.unitPrice, price), label(T.minutes, validity)], T.respond,
        () => submitTrade('RESPOND_RFQ', path + '/responses', {
          rfq_id: rfq.rfq_id, price: value(price), valid_for_ms: Number(validity.value) * ms
        }), tradeResult('見積もりを提出しました')) : null,
      rfq.responses.length ? h('h3', null, '提出された見積もり') : null,
      rfq.responses.map(response => {
        const responsePath = root + '/rfq-responses/' + response.response_id;
        const actionable = open && trader && response.status === 'OPEN';
        return h('section', {class: 'market-response stack-layout', 'data-response': response.response_id},
          h('div', {class: 'row-actions'}, h('span', {class: 'mono'}, response.response_id),
            h('strong', null, response.price + ' ' + response.currency), status(response.status)),
          h('span', {class: 'explain'}, T.expiry + ' ' + fmtTime(response.valid_until)),
          actionable && rfq.own ? form([], T.accept, () => submitTrade('ACCEPT_RFQ_RESPONSE',
            responsePath + '/accept', {response_id: response.response_id, expected_price: response.price}), settleMessage) : null,
          actionable && response.own ? form([], T.withdraw, () => api('POST', responsePath + '/withdraw', {}), '見積もりを取り下げました') : null);
      }));
  }

  async function rfq(view, assetId) {
    view.append(...heading('rfq', T.rfqHelp));
    if (!state.user) { view.append(needLogin(T.rfq)); return; }
    const [{assets}, {rfqs}] = await Promise.all([api('GET', root + '/market/assets'), api('GET', root + '/rfqs')]);
    const titles = new Map(assets.map(asset => [asset.asset_id, asset.title]));
    const asset = select('asset', assets.filter(a => a.tradability.tradable).map(a => [a.asset_id, a.title]), assetId);
    const quantity = decimal('quantity', '1'), currency = select('currency', currencies), expiry = minutes('expires-in', '60');
    const tenants = new Map(state.personas.filter(p => p.tenant_id !== state.user.tenant_id && p.roles.includes('SELLER'))
      .map(p => [p.tenant_id, p.display_name + '（' + p.tenant_id + '）']));
    const invited = select('invited-tenant', [['', T.openRfq], ...tenants]);
    if (has('TRADER') && asset.options.length) view.append(h('section', {class: 'card stack-layout'}, h('h2', null, '新しい見積依頼'),
      form([label(T.asset, asset), label(T.currency, currency), label(T.amount, quantity), label(T.minutes, expiry), label(T.counterparty, invited)],
        T.request, () => submitTrade('CREATE_RFQ', root + '/rfqs', {
          asset_id: asset.value, currency: currency.value, quantity: value(quantity), expires_in_ms: Number(expiry.value) * ms,
          ...(invited.value ? {invited_tenants: [invited.value]} : {})
        }), tradeResult('見積依頼を登録しました'))));
    view.append(h('h2', null, '見積依頼の一覧'),
      rfqs.length ? h('div', {class: 'grid two'}, rfqs.map(request => rfqCard(request, titles))) : empty(T.noRfqs));
  }

  async function retirement(view) {
    view.append(...heading('retirement', T.retireHelp));
    if (!state.user) { view.append(needLogin(T.retirement)); return; }
    const [{retirement_requests: requests}, holdings] = await Promise.all([
      api('GET', root + '/retirement-requests'),
      has('TRADER') ? api('GET', root + '/portfolio').then(p => p.holdings.filter(a => Number(a.available) > 0)) : []
    ]);
    if (has('TRADER')) {
      const asset = select('asset', holdings.map(a => [a.asset_id, a.title + '（保有 ' + a.available + ' ' + a.unit + '）']));
      const quantity = decimal('quantity', '1'), beneficiary = input('beneficiary', 'SYN-BENEFICIARY', {pattern: 'SYN-[A-Z0-9\\-]{1,80}', maxlength: 84});
      view.append(h('section', {class: 'card stack-layout'}, h('h2', null, '新しい模擬償却申請'),
        holdings.length ? form([label(T.asset, asset), label(T.amount, quantity), label('合成の受益者参照', beneficiary)],
          T.submitRetirement, () => submitTrade('REQUEST_RETIREMENT', root + '/retirement-requests', {
            asset_id: asset.value, quantity: value(quantity), beneficiary_note: value(beneficiary)
          }), tradeResult('模擬償却を申請しました')) : empty(T.noHoldings)));
    }
    view.append(h('h2', null, '償却申請の一覧'), requests.length ? h('div', {class: 'grid two'}, requests.map(r => {
      const pending = r.status === 'PENDING_REGISTRY';
      const registry = decision => api('POST', root + '/admin/registry/mock-retirement-decision', {request_id: r.request_id, decision});
      return h('article', {class: 'card stack-layout', 'data-retirement': r.request_id},
        h('h3', null, r.request_id), status(r.status),
        h('p', null, h('a', {href: '#/asset/' + r.asset_id}, r.asset_id), ' ・ ', r.quantity),
        r.registry_reference ? h('p', {class: 'mono'}, r.registry_reference) : null,
        pending && has('TRADER') ? form([], T.cancelRetirement, () => api('POST', root + '/retirement-requests/' + r.request_id + '/cancel', {}), '申請を取り消しました') : null,
        pending && has('MARKET_ADMIN') ? h('div', {class: 'row-actions'},
          form([], T.confirmRegistry, () => registry('CONFIRM'), '模擬登録簿で確認しました'),
          form([], T.rejectRegistry, () => registry('REJECT'), '模擬登録簿で却下しました')) : null);
    })) : empty(T.noRetirements));
  }

  return {exchange: fixed, rfq, retirement};
}
