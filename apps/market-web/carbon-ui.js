// Environmental value screens (#/carbon/...): market overview, credit explorer and detail (the trace from evidence to the market),
// evidence inspector, methodology registry, verification dashboard, order-book simulator, portfolio, rights state explorer,
// audit trail and research laboratory. Read views render API responses as they are; every change goes through a POST route
// (MarketService.execute). Nothing here computes a quantity, a price or a verdict of its own.
import {CARBON_JA as T, CREDIT_STATE_JA, CREDIT_TRANSITION_JA, CREDIT_ACTOR_JA, CREDIT_CONDITION_JA, CREDIT_DISPUTE_JA, CARBON_NODE_JA, CARBON_STATUS_JA, BUYER_DECISION_JA as B} from './messages-ja.js';

const root = '/api/v1';
const TABS = ['overview', 'credits', 'evidence', 'methodologies', 'verification', 'simulator', 'portfolio', 'rights', 'audit', 'lab', 'decision'];
const OPEN_TABS = ['overview', 'methodologies', 'simulator', 'rights', 'decision'];          // readable without logging in (public routes only)
const STAFF_TABS = ['audit'];
const CREDIT_ID = /^CRL-[0-9]{6}$/;
const VERIFIER_PATH = 'tools/credit-verifier/verify-credit-package.mjs';

export function carbonViews({h, api, act, has, needLogin, state, fmtTime, badge, table, input, select, label}) {
  const num = v => typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v) ? v.replace(/^(-?[0-9]+)/, i => i.replace(/\B(?=([0-9]{3})+(?![0-9]))/g, ',')) : v;
  const short = hash => hash ? hash.slice(0, 10) + '…' + hash.slice(-6) : '—';
  const mono = (text, attrs = {}) => h('span', {class: 'mono', ...attrs}, text ?? '—');
  const code = text => h('span', {class: 'explain mono'}, text);
  const ja = (map, v) => map[v] ?? v;
  const withCode = (map, v) => v ? h('span', null, ja(map, v), map[v] ? code(v) : null) : '—';
  const kv = fields => h('dl', {class: 'kv'}, fields.flatMap(([name, value]) => [h('dt', null, name), h('dd', null, value ?? '—')]));
  const card = (title, ...body) => h('section', {class: 'card'}, title ? h('h2', null, title) : null, body);
  const post = (path, body) => api('POST', root + path, body);
  const get = path => api('GET', root + path);
  const enc = encodeURIComponent;
  const staff = () => ['MARKET_ADMIN', 'RISK_OFFICER', 'AUDITOR'].some(has);
  const stateBadge = s => badge(ja(CREDIT_STATE_JA, s), ['LISTED', 'ISSUED', 'TRANSFERRED', 'VERIFIED'].includes(s) ? 'ok' : s === 'DISPUTED' ? 'danger' : ['RETIRED', 'INVALIDATED'].includes(s) ? 'info' : 'warn');
  const statusBadge = s => badge(ja(CARBON_STATUS_JA, s), ['COMPUTED', 'EXECUTABLE', 'CURRENT', 'INTACT', 'PASS', 'CONSISTENT', 'CONFIRMED', 'SOURCE_VERIFIED'].includes(s) ? 'ok'
    : ['MISMATCH', 'FAIL', 'VERIFICATION_STALE', 'REJECTED'].includes(s) ? 'danger' : 'warn');
  const creditLink = id => h('a', {class: 'mono id', href: '#/carbon/credits/' + enc(id)}, id);
  const methodLink = m => m ? h('a', {href: '#/carbon/methodologies/' + enc(m.methodology_id)}, m.methodology_id + ' 版 ' + m.methodology_version) : '—';
  const quantity = q => q && q.quantity !== null && q.quantity !== undefined ? h('span', {class: 'nowrap'}, num(q.quantity) + ' ' + (q.unit || '')) : '—';
  const range = r => r ? h('span', {class: 'nowrap'}, num(r.low) + '〜' + num(r.high)) : '—';
  const download = (name, data) => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], {type: 'application/json'}));
    const a = h('a', {href: url, download: name});
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const sha256Hex = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
  /** A pack expression as text, read from the frozen JSON (data, never code). */
  const expr = e => {
    if (!e || typeof e !== 'object') return '?';
    if ('const' in e) return e.const;
    if ('input' in e) return e.input;
    if ('param' in e) return e.param;
    if ('ref' in e) return e.ref;
    const args = (e.args || []).map(expr);
    const infix = {add: ' + ', sub: ' − ', mul: ' × ', div: ' ÷ '}[e.op];
    return infix ? '(' + args.join(infix) + ')' : e.op + '(' + args.join(', ') + ')';
  };
  /** '#/carbon/credits/CRL-000001' → ['credits', 'CRL-000001']. The app router passes only the first segment. */
  const segments = () => (location.hash || '').split('?')[0].split('/').slice(2).map(p => { try { return decodeURIComponent(p); } catch { return ''; } });

  function header(tab) {
    const link = key => h('a', {href: key === 'overview' ? '#/carbon' : '#/carbon/' + key, class: 'btn-link', 'aria-current': tab === key ? 'page' : null, 'data-tab': key}, T.tabs[key]);
    const roles = Object.entries(T.roles).filter(([role]) => has(role));
    return [
      h('h1', null, T.title), h('p', {class: 'lead'}, T.lead), h('div', {class: 'notice info', 'data-testid': 'carbon-demo-label'}, T.demo),
      h('nav', {class: 'row-actions exchange-subnav', 'aria-label': T.views, 'data-testid': 'carbon-views'}, TABS.map(link)),
      state.user ? h('section', {class: 'card', 'data-testid': 'carbon-role'}, h('h2', null, T.roleTitle),
        roles.length ? h('ul', null, roles.map(([role, [name, text]]) => h('li', {'data-role': role}, h('strong', null, name), '：', text))) : h('p', null, T.roleNone)) : null
    ];
  }
  const creditOptions = (credits, selected) => h('select', {name: 'credit', 'data-testid': 'credit-select'},
    credits.map(c => h('option', {value: c.credit_id, selected: c.credit_id === selected}, c.credit_id + ' ' + c.activity_id + '（' + ja(CREDIT_STATE_JA, c.state) + '）')));
  function creditPicker(credits, selected, tab) {
    if (!credits.length) return h('div', {class: 'empty'}, T.noCredits);
    const sel = creditOptions(credits, selected);
    return h('form', {class: 'toolbar', onsubmit: e => { e.preventDefault(); location.hash = '#/carbon/' + tab + '/' + enc(sel.value); }},
      label(T.selectCredit, sel), h('button', {type: 'submit', class: 'secondary'}, T.show));
  }

  // -------------------------------------------------------------- 1 market overview (public)
  async function overview(view) {
    const [{credits}, {methodologies}] = await Promise.all([get('/market/credits'), get('/methodologies')]);
    const counts = {};
    for (const c of credits) counts[c.state] = (counts[c.state] || 0) + 1;
    view.append(
      h('div', {class: 'grid stats', 'data-testid': 'carbon-overview'},
        h('div', {class: 'card stat'}, h('span', {class: 'muted small'}, T.publicCredits), h('strong', {'data-stat': 'credits'}, String(credits.length))),
        h('div', {class: 'card stat'}, h('span', {class: 'muted small'}, T.methodologies), h('strong', {'data-stat': 'methodologies'}, String(methodologies.length))),
        h('div', {class: 'card stat'}, h('span', {class: 'muted small'}, T.states), h('strong', null, '12'))),
      card(T.byState, table([T.state, {label: T.count, num: true}], Object.entries(counts).sort().map(([s, n]) => h('tr', null, h('td', null, stateBadge(s)), h('td', {class: 'num'}, String(n)))), {empty: T.noCredits})),
      card(T.publicCredits, h('p', {class: 'muted small'}, T.overviewNote),
        table([T.id, T.state, T.methodology, {label: T.estimate, num: true}, T.range, T.registryRef, T.reconciled], credits.map(c => h('tr', {'data-credit': c.credit_id},
          h('td', null, state.user ? creditLink(c.credit_id) : mono(c.credit_id)), h('td', null, stateBadge(c.state)), h('td', null, methodLink(c.methodology)),
          h('td', {class: 'num'}, quantity(c.quantification)), h('td', null, range(c.quantification?.range)),
          h('td', null, c.registry ? mono(c.registry.registry_reference) : '—'), h('td', null, c.registry ? (c.registry.reconciled ? badge(T.reconciledYes, 'ok') : badge(T.reconciledNo, 'warn')) : '—'))),
        {testid: 'carbon-public-credits', empty: T.noCredits, stack: true})));
  }

  // -------------------------------------------------------------- 2 carbon asset explorer
  async function credits(view, id) {
    if (id) return creditDetail(view, id);
    const {credits: list} = await get('/credits');
    if (has('SELLER')) {
      const {activities} = await get('/sandbox/carbon-activities');
      const taken = new Set(list.map(c => c.activity_id));
      const free = activities.filter(a => !taken.has(a.activity.activity_id));
      const pick = h('select', {name: 'activity', 'data-testid': 'activity-select'}, free.map(a => h('option', {value: a.activity.activity_id},
        a.activity.activity_id + '（' + a.activity.methodology.methodology_id + ' 版 ' + a.activity.methodology.methodology_version + '、証憑 ' + a.documents.length + '件）')));
      view.append(card(T.submitTitle, h('p', {class: 'small muted'}, T.submitHelp), free.length ? h('form', {class: 'toolbar', 'data-testid': 'submit-activity', onsubmit: e => {
        e.preventDefault();
        const chosen = free.find(a => a.activity.activity_id === pick.value);
        act(e.submitter, () => post('/credits', chosen), r => T.submitted + '（' + (r.result ?? r).subject + '）');
      }}, label(T.pick, pick), h('button', {type: 'submit'}, T.submit)) : h('div', {class: 'empty'}, T.noFixtures)));
    }
    view.append(card(T.tabs.credits, table([T.id, T.activity, T.state, T.methodology, {label: T.estimate, num: true}, T.registrant + ' / ' + T.holder, T.registryRef],
      list.map(c => h('tr', {'data-credit': c.credit_id}, h('td', null, creditLink(c.credit_id)), h('td', {class: 'mono'}, c.activity_id), h('td', null, stateBadge(c.state)),
        h('td', null, methodLink(c.methodology)), h('td', {class: 'num'}, quantity(c.quantification)), h('td', null, c.registrant_tenant + ' / ' + c.holder_tenant),
        h('td', null, c.registry ? mono(c.registry.registry_reference) : '—'))), {testid: 'carbon-credits', empty: T.noCredits, stack: true})));
  }

  function nextActions(c, holdings) {
    const out = [];
    const mine = state.user && c.registrant_tenant === state.user.tenant_id;
    const transition = (name, evidence) => post('/credits/' + c.credit_id + '/transitions', {transition: name, expected_revision: c.revision, ...(evidence ? {evidence} : {})});
    const button = (text, onclick, action) => h('button', {type: 'button', 'data-action': action, onclick}, text);
    if (has('SELLER') && mine) {
      if (c.state === 'EVIDENCE_SUBMITTED') out.push(button(T.quantify, e => act(e.target, () => transition('QUANTIFY'), T.quantified), 'quantify'));
      if (c.state === 'QUANTIFIED') out.push(button(T.requestVerification, e => act(e.target, () => transition('REQUEST_VERIFICATION'), T.verificationRequested), 'request-verification'));
      if (c.state === 'VERIFIED') {
        const qty = input('requested_quantity', '', {inputmode: 'decimal', pattern: '[0-9]+(\\.[0-9]{1,6})?', 'data-testid': 'requested-quantity'});
        out.push(h('form', {class: 'toolbar', 'data-testid': 'request-issuance', onsubmit: e => { e.preventDefault();
          act(e.submitter, () => transition('REQUEST_ISSUANCE', {registry_id: 'NFTM-MOCK-CREDIT-REGISTRY', requested_quantity: qty.value.trim()}), T.issuanceRequested); }},
        label(T.requestedQuantity, qty), h('button', {type: 'submit'}, T.requestIssuance)), h('p', {class: 'muted small'}, T.declaredNote));
      }
    }
    if ((has('SELLER') || has('TRADER')) && state.user && c.holder_tenant === state.user.tenant_id && ['ISSUED', 'TRANSFERRED'].includes(c.state)) {
      // Every holding is offered; the server checks ASSET_LINKABLE (owner, listable, not linked elsewhere, no more units than issued).
      if (holdings.length) {
        const pick = h('select', {name: 'asset_id', 'data-testid': 'asset-select'}, holdings.map(x => h('option', {value: x.asset_id},
          x.asset_id + ' ' + x.title + '（' + T.available + ' ' + x.available + '・' + T.reserved + ' ' + x.reserved + '）')));
        out.push(h('form', {class: 'toolbar', 'data-testid': 'list-credit', onsubmit: e => { e.preventDefault(); act(e.submitter, () => transition('LIST', {asset_id: pick.value}), T.listed); }},
          label(T.assetToLink, pick), h('button', {type: 'submit'}, T.list)));
      } else out.push(h('p', {class: 'muted small'}, T.noAssets));
    }
    return out;
  }

  function staffActions(c) {
    if (!has('RISK_OFFICER') && !has('MARKET_ADMIN')) return null;
    const decide = (transition, reason, evidence) => post('/credits/' + c.credit_id + '/decisions', {transition, reason, expected_revision: c.revision, ...(evidence ? {evidence} : {})});
    const forms = [];
    if (has('RISK_OFFICER') && c.state === 'VERIFICATION_PENDING') {
      const statement = h('textarea', {name: 'statement', rows: 3, required: true, minlength: 10, maxlength: 2000, 'data-testid': 'verify-statement'});
      const why = input('reason', '', {minlength: 10, maxlength: 1000, 'data-testid': 'verify-reason'});
      forms.push(h('form', {class: 'phase3-form', 'data-testid': 'verify-credit', onsubmit: e => { e.preventDefault();
        act(e.submitter, async () => decide('VERIFY', why.value.trim(), {statement_sha256: await sha256Hex(statement.value), attested_result_hash: c.current.result_hash}), T.verified); }},
      h('h3', null, T.verifyTitle), h('p', {class: 'small muted'}, T.verifyHelp), kv([[T.currentResult, mono(c.current.result_hash, {'data-current-result': c.current.result_hash})]]),
      label(T.statementText, statement), label(T.reason, why), h('button', {type: 'submit'}, T.verify)));
    }
    if (!['DISPUTED', 'RETIRED', 'INVALIDATED'].includes(c.state)) {
      const why = input('reason', '', {minlength: 10, maxlength: 1000});
      const which = select('dispute_code', Object.keys(CREDIT_DISPUTE_JA).filter(k => k !== 'EVIDENCE_CHANGED_AFTER_VERIFICATION').map(k => [k, CREDIT_DISPUTE_JA[k]]), 'REVIEW_REQUESTED');
      forms.push(h('form', {class: 'phase3-form', 'data-testid': 'dispute-credit', onsubmit: e => { e.preventDefault(); act(e.submitter, () => decide('DISPUTE', why.value.trim(), {dispute_code: which.value}), T.disputed); }},
        h('h3', null, T.disputeTitle), label(T.disputeCode, which), label(T.reason, why), h('button', {type: 'submit', class: 'secondary'}, T.dispute)));
    }
    if (c.state === 'DISPUTED') {
      const why = input('reason', '', {minlength: 10, maxlength: 1000, 'data-testid': 'decision-reason'});
      forms.push(h('form', {class: 'phase3-form', 'data-testid': 'resolve-dispute', onsubmit: e => e.preventDefault()}, h('p', {class: 'small muted'}, T.twoPeople),
        c.pending_decision ? kv([[T.pending, ja(CREDIT_TRANSITION_JA, c.pending_decision.transition) + '（' + c.pending_decision.proposed_by + '）']]) : null, label(T.reason, why),
        h('div', {class: 'row-actions'},
          h('button', {type: 'button', 'data-action': 'restore', onclick: e => act(e.target, () => decide('RESTORE', why.value.trim()), T.restored)}, T.restore),
          h('button', {type: 'button', class: 'secondary', 'data-action': 'invalidate', onclick: e => act(e.target, () => decide('INVALIDATE', why.value.trim()), T.invalidated)}, T.invalidate))));
    }
    return forms.length ? h('section', {class: 'card', 'data-testid': 'credit-staff-actions'}, h('h2', null, T.next), forms) : null;
  }

  function historyTable(entries, testid) {
    return table([{label: T.seq, num: true}, T.transition, T.from, T.to, T.by, T.at, T.entryHash], entries.map(e => h('tr', {'data-seq': e.seq},
      h('td', {class: 'num'}, String(e.seq)), h('td', null, withCode(CREDIT_TRANSITION_JA, e.transition)), h('td', null, e.from ? stateBadge(e.from) : '—'), h('td', null, stateBadge(e.to)),
      h('td', {class: 'small'}, e.actor.user_id + '（' + e.actor.tenant_id + '）'), h('td', null, fmtTime(e.at)), h('td', null, mono(short(e.entry_hash), {title: e.entry_hash})))),
    {testid, stack: true});
  }

  /** The detail: one ordered chain from the documents to the market, each step showing what it reads from the previous one. */
  async function creditDetail(view, id) {
    view.append(h('p', null, h('a', {href: '#/carbon/credits'}, '← ' + T.back)));
    if (!CREDIT_ID.test(id)) { view.append(h('div', {class: 'empty'}, T.notFound)); return; }
    const {credit: c} = await get('/credits/' + enc(id));
    const [mth, portfolio] = await Promise.all([get('/methodologies/' + enc(c.methodology.methodology_id)), (has('SELLER') || has('TRADER')) ? get('/portfolio') : Promise.resolve({holdings: []})]);
    const packEntry = mth.versions.find(v => v.methodology_version === c.methodology.methodology_version);
    const pack = packEntry?.pack;
    const lin = c.lineage, res = lin.result;
    const deps = res?.dependencies?.inputs || {};
    const usedBy = docId => Object.entries(deps).filter(([, d]) => d.evidence.includes(docId)).map(([name]) => name);
    const step = (key, ...body) => h('li', {class: 'card trace-step', 'data-step': key}, h('h3', null, T.step[key]), body);
    const params = res?.dependencies?.parameters || Object.keys(pack?.parameters || {});
    view.append(
      h('section', {class: 'card', 'data-testid': 'credit-detail', 'data-credit': c.credit_id}, h('h2', null, c.credit_id, ' ', stateBadge(c.state)), kv([
        [T.activity, mono(c.activity_id)], [T.methodology, methodLink(c.methodology)], [T.registrant + ' / ' + T.holder, c.registrant_tenant + ' / ' + c.holder_tenant],
        [T.historyCheck, statusBadge(c.history_check)], [T.integrity, statusBadge(lin.integrity.status)],
        [T.flags, c.review_flags.length ? c.review_flags.map(f => withCode(CARBON_STATUS_JA, f)) : T.none],
        [T.findings, c.findings.length ? c.findings.map(f => mono(f.code || f.finding_id)) : T.none], [T.conflicts, c.conflicts.length ? c.conflicts.map(x => mono(x.code || JSON.stringify(x))) : T.none]]),
      h('div', {class: 'notice warn', 'data-testid': 'rights-note'}, T.rightsNote)),
      ...nextActions(c, portfolio.holdings).map(x => card(null, x)),
      staffActions(c),
      h('section', {class: 'card'}, h('h2', null, T.traceTitle), h('p', {class: 'small muted'}, T.traceHelp),
        h('ol', {class: 'trace', 'data-testid': 'trace-chain'},
          step('evidence', kv([[T.evidenceRoot, mono(c.evidence_root, {'data-evidence-root': c.evidence_root})]]),
            table([T.docId, T.docType, T.sha256, T.usedBy], c.evidence.map(d => h('tr', {'data-evidence': d.evidence_id}, h('td', null, h('a', {class: 'mono', href: '#/carbon/evidence/' + enc(c.credit_id)}, d.evidence_id)),
              h('td', {class: 'mono small'}, d.type), h('td', null, mono(short(d.sha256), {title: d.sha256})), h('td', {class: 'mono small'}, usedBy(d.evidence_id).join('、') || '—'))), {stack: true})),
          step('activity', kv([[T.activity, mono(c.activity_id)], [T.monitoring, c.monitoring.start + '〜' + c.monitoring.end], [T.days, res?.monitoring?.days ?? '—']]),
            table([T.input, T.value, T.fromDoc], Object.entries(c.inputs).map(([name, value]) => h('tr', {'data-input': name}, h('td', {class: 'mono'}, name), h('td', {class: 'mono'}, String(value)),
              h('td', {class: 'mono small'}, (deps[name]?.evidence || []).join('、') || '—'))), {stack: true})),
          step('methodology', kv([[T.methodology, methodLink(c.methodology)], [T.provenance, withCode(CARBON_STATUS_JA, packEntry?.provenance)], [T.packStatus, statusBadge(packEntry?.status)],
            [T.packHash, mono(short(c.quantification?.pack_hash || packEntry?.pack_hash), {title: c.quantification?.pack_hash || packEntry?.pack_hash})]]),
            pack ? table([T.parameter, T.value, T.role, T.paramStatus, T.source], params.filter(p => pack.parameters[p]).map(p => h('tr', {'data-parameter': p}, h('td', {class: 'mono'}, p),
              h('td', {class: 'mono nowrap'}, (pack.parameters[p].value ?? '—') + ' ' + pack.parameters[p].unit), h('td', {class: 'mono small'}, pack.parameters[p].role),
              h('td', null, withCode(CARBON_STATUS_JA, pack.parameters[p].status)), h('td', {class: 'small'}, pack.parameters[p].source))), {stack: true}) : null),
          step('calculation', res?.trace?.length ? table([T.formula, T.exact, T.reads], res.trace.map(t => h('tr', {'data-formula': t.formula}, h('td', null, h('div', {class: 'mono'}, t.formula),
              pack?.formulas?.[t.formula] ? h('span', {class: 'explain mono'}, '= ' + expr(pack.formulas[t.formula])) : null), h('td', {class: 'mono'}, t.value),
            h('td', {class: 'mono small'}, [...t.reads.inputs, ...t.reads.params, ...t.reads.refs].join('、')))), {stack: true}) : h('div', {class: 'empty'}, ja(CARBON_STATUS_JA, res?.status || c.quantification?.status || 'MISSING_INPUT')),
            res?.conditions?.length ? table([T.condition, T.input, T.conditionResult], res.conditions.map(x => h('tr', null, h('td', {class: 'mono'}, x.id), h('td', {class: 'mono'}, x.input), h('td', null, statusBadge(x.result)))), {stack: true}) : null),
          step('result', c.quantification ? [kv([[T.quantity, h('strong', {'data-quantity': c.quantification.quantity}, quantity(c.quantification))],
            [T.range, range(c.quantification.range)], [T.rounding, (res?.quantity?.rounding || '—') + '・' + (res?.quantity?.decimals ?? '—') + '桁'],
            [T.components, res?.components ? Object.entries(res.components).map(([k, v]) => h('div', {class: 'mono small'}, k + ' = ' + v.display)) : '—'],
            [T.resultHash, mono(c.quantification.result_hash, {'data-result-hash': c.quantification.result_hash})]]), h('p', {class: 'muted small'}, T.kindNote)] : h('div', {class: 'empty'}, T.none)),
          step('verification', c.verification ? kv([[T.verificationStatus, statusBadge(lin.verification?.status)], [T.verifiedBy, c.verification.verified_by], [T.verifierTenant, c.verification.verifier_tenant],
            [T.at, fmtTime(c.verification.at)], [T.statement, mono(short(c.verification.statement_sha256), {title: c.verification.statement_sha256})],
            [T.attested, mono(short(c.verification.attested_result_hash), {title: c.verification.attested_result_hash})], [T.currentResult, mono(short(c.current.result_hash), {title: c.current.result_hash})]])
            : h('div', {class: 'empty'}, T.notVerified)),
          step('registry', c.registry ? [kv([[T.registry, mono(c.registry.registry_id)], [T.registryRef, mono(c.registry.registry_reference)], [T.issued, num(c.registry.issued_quantity)],
            [T.requested, num(c.registry.requested_quantity)], [T.confirmedBy, mono(c.registry.confirmed_by)], [T.confirmedAt, fmtTime(c.registry.confirmed_at)],
            [T.reconciled, c.registry.reconciled ? badge(T.reconciledYes, 'ok') : badge(T.reconciledNo, 'warn')]]), h('p', {class: 'muted small'}, T.declaredNote)]
            : h('div', {class: 'empty'}, c.pending_registry_request ? withCode(CREDIT_STATE_JA, c.state) : T.notIssued)),
          step('market', c.asset_link ? kv([[T.asset, h('a', {href: '#/asset/' + enc(c.asset_link.asset_id)}, c.asset_link.asset_id)], [T.linkedAt, fmtTime(c.asset_link.linked_at)],
            [T.unitsOutside, c.market_units_outside_holder.length ? c.market_units_outside_holder.map(u => h('div', {class: 'mono small'}, u.account + '：' + u.units)) : T.none]]) : h('p', {class: 'small'}, T.noAsset),
            h('h4', null, T.trades), table(['ID', {label: T.quantity, num: true}, T.status, T.flags], (lin.trades || []).map(t => h('tr', null, h('td', {class: 'mono'}, t.trade_id),
              h('td', {class: 'num'}, t.quantity), h('td', null, statusBadge(t.status)), h('td', null, (t.credit_flags || []).map(f => withCode(CARBON_STATUS_JA, f))))), {empty: T.noTrades}),
            lin.credit_check ? kv([[T.flags, lin.credit_check.flags.length ? lin.credit_check.flags.map(f => withCode(CARBON_STATUS_JA, f)) : T.none]]) : null,
            h('p', {class: 'muted small'}, T.rightsNote)))),
      card(T.historyTitle, kv([[T.historyCheck, statusBadge(c.history_check)], ['head', mono(short(c.history_head), {title: c.history_head})]]), historyTable(c.history, 'credit-history')),
      await packageCard(c),
      h('p', {class: 'muted small'}, c.boundary));
  }

  async function packageCard(c) {
    const {keys, note} = await get('/credit-package-keys');
    const ids = Object.keys(keys);
    const button = h('button', {type: 'button', class: 'secondary', 'data-action': 'download-package', onclick: e => act(e.target, async () => {
      const r = await get('/credits/' + enc(c.credit_id) + '/verification-package');
      download(c.credit_id + '-verification-package.json', r.package);
      return r;
    }, r => T.download + '：' + r.package.package_id)}, T.download);
    return h('section', {class: 'card', 'data-testid': 'credit-package'}, h('h2', null, T.package), h('p', {class: 'small'}, T.verificationHelp),
      kv([[T.keyId, ids.length ? ids.map(k => mono(k, {'data-key-id': k})) : '—'], [T.cli, h('code', null, 'node ' + VERIFIER_PATH + ' ' + c.credit_id + '-verification-package.json --trusted-keys keys.json')]]),
      button, h('p', {class: 'muted small'}, T.keyNote), h('p', {class: 'muted small'}, T.proves), note ? h('p', {class: 'muted small'}, note) : null);
  }

  // -------------------------------------------------------------- 3 evidence inspector
  async function evidence(view, id) {
    const {credits: list} = await get('/credits');
    view.append(card(T.tabs.evidence, h('p', {class: 'small muted'}, T.evidenceHelp), creditPicker(list, id, 'evidence')));
    const chosen = id && list.find(c => c.credit_id === id);
    if (!chosen) return;
    const {credit: c} = await get('/credits/' + enc(id));
    const deps = c.lineage.result?.dependencies?.inputs || {};
    const ints = c.lineage.integrity;
    view.append(h('section', {class: 'card', 'data-testid': 'evidence-inspector', 'data-credit': c.credit_id}, h('h2', null, c.credit_id + ' ' + c.activity_id),
      kv([[T.evidenceRoot, mono(c.evidence_root)], [T.integrityStatus, statusBadge(ints.status)], [T.hashMismatch, ints.hash_mismatch.join('、') || T.none],
        [T.revoked, ints.revoked.join('、') || T.none], [T.absent, ints.absent.join('、') || T.none]]),
      table([T.docId, T.docType, T.sha256, T.usedBy], c.evidence.map(d => h('tr', {'data-evidence': d.evidence_id}, h('td', {class: 'mono'}, d.evidence_id), h('td', {class: 'mono small'}, d.type),
        h('td', null, mono(d.sha256)), h('td', {class: 'mono small'}, Object.entries(deps).filter(([, x]) => x.evidence.includes(d.evidence_id)).map(([n]) => n).join('、') || '—'))), {testid: 'evidence-documents', stack: true}),
      h('p', null, h('a', {href: '#/carbon/credits/' + enc(c.credit_id)}, T.traceTitle + ' →')), h('p', {class: 'muted small'}, T.proves)));
  }

  // -------------------------------------------------------------- 4 methodology registry (public)
  async function methodologies(view, id) {
    const {methodologies: list, note} = await get('/methodologies');
    view.append(card(T.tabs.methodologies, h('p', {class: 'small muted'}, T.registryHelp), h('p', {class: 'small'}, T.registryNote),
      table([T.methodology, T.version, T.title_, T.provenance, T.packStatus, T.supersedes, T.packHash], list.map(m => h('tr', {'data-methodology': m.methodology_id + '@' + m.methodology_version},
        h('td', null, h('a', {class: 'mono', href: '#/carbon/methodologies/' + enc(m.methodology_id)}, m.methodology_id)), h('td', {class: 'mono'}, m.methodology_version), h('td', {class: 'small'}, m.title),
        h('td', null, withCode(CARBON_STATUS_JA, m.provenance)), h('td', null, statusBadge(m.status), m.status_reason ? h('span', {class: 'explain'}, m.status_reason) : null),
        h('td', {class: 'mono'}, m.supersedes ?? '—'), h('td', null, mono(short(m.pack_hash), {title: m.pack_hash})))), {testid: 'methodology-list', stack: true}), h('p', {class: 'muted small'}, note)));
    if (!id) return;
    const d = await get('/methodologies/' + enc(id));
    const list2 = (obj, f) => Object.entries(obj || {}).map(f);
    for (const v of d.versions) {
      const p = v.pack;
      view.append(h('section', {class: 'card', 'data-testid': 'methodology-version', 'data-version': v.methodology_version}, h('h2', null, v.methodology_id + ' 版 ' + v.methodology_version, ' ', statusBadge(v.status)),
        kv([[T.title_, p.title], [T.provenance, withCode(CARBON_STATUS_JA, p.provenance)], [T.source, p.source_reference ? h('span', null, p.source_reference.title, code(p.source_reference.url), h('span', {class: 'explain'}, p.source_reference.note || '')) : '—'],
          [T.supersedes, p.supersedes ?? '—'], [T.packHash, mono(v.pack_hash)], [T.configRequired, v.config_required.length ? v.config_required.join('、') : T.none], [T.output, p.output.unit + '・' + p.output.decimals + '桁・' + p.output.rounding]]),
        h('h3', null, T.inputs), table([T.input, T.unit, T.fromDoc], list2(p.inputs, ([n, x]) => h('tr', null, h('td', {class: 'mono'}, n), h('td', {class: 'mono small'}, x.unit || x.type || '—'),
          h('td', {class: 'mono small'}, x.evidence_type || (x.evidence_types || []).join('、') || '—'))), {stack: true}),
        h('h3', null, T.parameter), table([T.parameter, T.value, T.role, T.paramStatus, T.source], list2(p.parameters, ([n, x]) => h('tr', {'data-parameter': n}, h('td', {class: 'mono'}, n),
          h('td', {class: 'mono nowrap'}, (x.value ?? '—') + ' ' + x.unit), h('td', {class: 'mono small'}, x.role), h('td', null, withCode(CARBON_STATUS_JA, x.status)), h('td', {class: 'small'}, x.source))), {stack: true}),
        h('h3', null, T.formula), table([T.formula, ''], list2(p.formulas, ([n, x]) => h('tr', {'data-formula': n}, h('td', {class: 'mono'}, n), h('td', {class: 'mono small'}, '= ' + expr(x)))), {stack: true}),
        h('h3', null, T.condition), table([T.condition, ''], (p.applicable_conditions || []).map(x => h('tr', null, h('td', {class: 'mono'}, x.id), h('td', {class: 'small'}, x.description))), {stack: true}),
        h('h3', null, T.uncertainty), h('pre', {class: 'mono small'}, JSON.stringify(p.uncertainty, null, 2))));
    }
    view.append(card(T.changes, d.changes.length ? d.changes.map(ch => h('div', {'data-testid': 'methodology-change'}, h('h3', null, '版 ' + ch.from + ' → 版 ' + ch.to),
      table([T.kind, T.added, T.removed, T.changed], Object.entries(ch).filter(([, x]) => x && typeof x === 'object' && !Array.isArray(x)).map(([k, x]) => h('tr', null, h('td', {class: 'mono'}, k),
        h('td', {class: 'mono small'}, (x.added || []).join('、') || '—'), h('td', {class: 'mono small'}, (x.removed || []).join('、') || '—'), h('td', {class: 'mono small'}, (x.changed || []).join('、') || '—'))), {stack: true})))
      : h('p', {class: 'small'}, T.noChanges), h('p', {class: 'muted small'}, d.note)));
  }

  // -------------------------------------------------------------- 5 verification dashboard
  async function verification(view, id) {
    const [{credits: list}, keys] = await Promise.all([get('/credits'), get('/credit-package-keys')]);
    const details = await Promise.all(list.map(c => get('/credits/' + enc(c.credit_id)).then(r => r.credit)));
    view.append(card(T.tabs.verification, h('p', {class: 'small muted'}, T.verificationHelp),
      table([T.id, T.state, T.verificationStatus, T.attested, T.currentResult, T.historyCheck, T.integrity, ''], details.map(c => h('tr', {'data-credit': c.credit_id},
        h('td', null, creditLink(c.credit_id)), h('td', null, stateBadge(c.state)), h('td', null, c.lineage.verification ? statusBadge(c.lineage.verification.status) : T.notVerified),
        h('td', null, mono(short(c.verification?.attested_result_hash))), h('td', null, mono(short(c.current.result_hash))), h('td', null, statusBadge(c.history_check)), h('td', null, statusBadge(c.lineage.integrity.status)),
        h('td', null, h('a', {href: '#/carbon/verification/' + enc(c.credit_id), class: 'small'}, T.package)))), {testid: 'verification-table', empty: T.noCredits, stack: true})),
    card(T.keys, kv(Object.entries(keys.keys).map(([k, v]) => [T.keyId, h('span', null, mono(k), h('span', {class: 'explain mono'}, typeof v === 'string' ? short(v) : ''))])), kv([[T.generated, mono(keys.generated)]]),
      h('p', {class: 'muted small'}, T.keyNote), h('p', {class: 'small'}, T.cliHelp), h('p', {class: 'muted small'}, T.proves)));
    const chosen = id && details.find(c => c.credit_id === id);
    if (chosen) view.append(await packageCard(chosen));
  }

  // -------------------------------------------------------------- 6 order book simulator (public, SIMULATION prices only)
  async function simulator(view) {
    const params = new URLSearchParams((location.hash.split('?')[1]) || '');
    const field = (name, dflt, text, attrs = {}) => label(text, input(name, params.get(name) ?? dflt, {inputmode: 'numeric', pattern: '[0-9]{1,7}', ...attrs}));
    const fields = [field('seed', '1', T.seed), field('ticks', '500', T.ticks), field('quality', '90', T.quality), field('discount_bps_per_point', '20', T.discount), field('min_quality', '0', T.minQuality)];
    const compare = h('input', {type: 'checkbox', name: 'compare', checked: params.get('compare') === '1'});
    view.append(card(T.tabs.simulator, h('div', {class: 'notice warn', 'data-testid': 'simulation-label'}, T.simHelp),
      h('form', {class: 'toolbar phase3-form', 'data-testid': 'simulation-form', onsubmit: e => {
        e.preventDefault();
        const q = new URLSearchParams();
        for (const el of e.target.querySelectorAll('input[type=text]')) if (el.value.trim()) q.set(el.name, el.value.trim());
        if (compare.checked) q.set('compare', '1');
        location.hash = '#/carbon/simulator?' + q.toString();
      }}, fields, h('label', {class: 'field'}, T.compare, compare), h('button', {type: 'submit'}, T.run))));
    const q = new URLSearchParams();
    for (const k of ['seed', 'ticks', 'quality', 'discount_bps_per_point', 'min_quality', 'compare']) if (params.get(k)) q.set(k, params.get(k));
    const r = await get('/research/market-simulation?' + q.toString());
    const sim = r.simulation, lot = sim.lots[0];
    const stat = x => x === null || x === undefined ? '—' : typeof x === 'object' ? h('span', {class: 'mono small'}, Object.entries(x).map(([k, v]) => k + '=' + v).join('・')) : String(x);
    view.append(h('section', {class: 'card', 'data-testid': 'simulation-result', 'data-run': sim.run_id}, h('h2', null, sim.run_id, ' ', badge('SIMULATION', 'warn')),
      kv([[T.referencePrice, num(sim.assumptions.reference_price.value) + ' ' + sim.currency + '（' + sim.assumptions.reference_price.kind + '）'], [T.quality, String(lot.evidence_quality)],
        [T.tradesCount, h('span', {'data-trades': lot.trades}, String(lot.trades))], [T.vwap, lot.vwap === null ? '—' : num(lot.vwap) + ' ' + sim.currency], [T.spread, stat(lot.quoted_spread)],
        [T.fills, stat(lot.fills)], [T.costs, stat(lot.costs)]]),
      h('h3', null, T.lastTrades), table(['tick', {label: T.price, num: true}, {label: T.quantity, num: true}], (lot.trade_log || []).slice(-10).map(t => h('tr', null, h('td', {class: 'num'}, String(t.tick)),
        h('td', {class: 'num'}, num(t.price)), h('td', {class: 'num'}, String(t.quantity)))), {empty: T.noTrades}),
      h('p', {class: 'muted small'}, sim.boundary)));
    if (r.compare) view.append(h('section', {class: 'card', 'data-testid': 'simulation-compare'}, h('h2', null, T.compare), h('p', {class: 'small muted'}, T.compareHelp),
      table([T.quality, T.vwap, T.tradesCount], r.compare.rows.map(row => h('tr', {'data-quality': row.evidence_quality}, h('td', {class: 'num'}, String(row.evidence_quality)),
        h('td', {class: 'small'}, row.vwap ? [T.mean, ' ', row.vwap.mean ?? '—', '・', T.min, ' ', row.vwap.min ?? '—', '・', T.max, ' ', row.vwap.max ?? '—', '（', T.n, ' ', row.vwap.n, '）'].join('') : '—'),
        h('td', {class: 'small'}, row.trades ? [T.mean, ' ', row.trades.mean, '・', T.min, ' ', row.trades.min, '・', T.max, ' ', row.trades.max].join('') : '—'))), {stack: true}),
      h('p', {class: 'muted small'}, r.boundary)));
  }

  // -------------------------------------------------------------- 7 portfolio: credits held vs market units
  async function portfolio(view) {
    const [{credits: list}, p] = await Promise.all([get('/credits'), get('/portfolio')]);
    const held = list.filter(c => c.holder_tenant === state.user.tenant_id);
    view.append(card(T.tabs.portfolio, h('div', {class: 'notice warn'}, T.portfolioHelp)),
      card(T.heldCredits, table([T.id, T.state, {label: T.issued, num: true}, T.registryRef, T.asset], held.map(c => h('tr', {'data-credit': c.credit_id}, h('td', null, creditLink(c.credit_id)),
        h('td', null, stateBadge(c.state)), h('td', {class: 'num'}, c.registry ? num(c.registry.issued_quantity) : '—'), h('td', null, c.registry ? mono(c.registry.registry_reference) : '—'),
        h('td', null, c.asset_link?.active ? mono(c.asset_link.asset_id) : '—'))), {testid: 'held-credits', empty: T.noHeld, stack: true})),
      card(T.marketUnits, table([T.asset, {label: T.available, num: true}, {label: T.reserved, num: true}, T.id], p.holdings.map(x => h('tr', {'data-asset': x.asset_id},
        h('td', null, h('a', {href: '#/asset/' + enc(x.asset_id)}, x.asset_id + ' ' + x.title)), h('td', {class: 'num'}, x.available), h('td', {class: 'num'}, x.reserved),
        h('td', null, list.filter(c => c.asset_link?.active && c.asset_link.asset_id === x.asset_id).map(c => creditLink(c.credit_id))))), {testid: 'market-units', empty: T.none, stack: true}),
      h('p', {class: 'muted small'}, T.rightsNote)));
  }

  // -------------------------------------------------------------- 8 rights state explorer (model public; timeline for parties and staff)
  async function rights(view, id) {
    const m = await get('/rights-model');
    view.append(card(T.tabs.rights, h('p', {class: 'small muted'}, T.rightsHelp),
      table([T.states, ''], m.states.map(s => h('tr', {'data-state': s}, h('td', null, stateBadge(s), code(s)),
        h('td', {class: 'small'}, [m.terminal_states.includes(s) ? T.terminal : null, m.registry_states.includes(s) ? T.registryState : null].filter(Boolean).join('・') || '—'))), {testid: 'rights-states', stack: true}),
      h('p', {class: 'muted small'}, m.boundary)),
    card(T.transitions, table([T.transition, T.from, T.to, T.actor, {label: T.approvals, num: true}, T.conditions, T.evidenceFields], Object.entries(m.transitions).map(([name, t]) => h('tr', {'data-transition': name},
      h('td', null, withCode(CREDIT_TRANSITION_JA, name)), h('td', {class: 'small'}, t.from.length ? t.from.map(s => ja(CREDIT_STATE_JA, s)).join('、') : '—'),
      h('td', {class: 'small'}, ['SAME', 'PREVIOUS'].includes(t.to) ? (t.to === 'SAME' ? '（変わらない）' : '（前の状態に戻る）') : ja(CREDIT_STATE_JA, t.to)),
      h('td', {class: 'small'}, ja(CREDIT_ACTOR_JA, t.by) + (t.roles.length ? '（' + t.roles.join('、') + '）' : '')), h('td', {class: 'num'}, String(t.approvals)),
      h('td', {class: 'small'}, t.conditions.length ? h('ul', null, t.conditions.map(cnd => h('li', null, ja(CREDIT_CONDITION_JA, cnd), code(cnd)))) : '—'),
      h('td', {class: 'mono small'}, t.evidence.join('、') || '—'))), {testid: 'rights-transitions', stack: true})),
    card(T.disputeCodes, h('ul', null, m.dispute_codes.map(d => h('li', null, ja(CREDIT_DISPUTE_JA, d), code(d))))));
    if (!state.user) return;
    const {credits: list} = await get('/credits');
    view.append(card(T.creditTimeline, creditPicker(list, id, 'rights')));
    const chosen = id && list.find(c => c.credit_id === id);
    if (chosen) {
      const {credit: c} = await get('/credits/' + enc(id));
      view.append(h('section', {class: 'card', 'data-testid': 'rights-timeline', 'data-credit': c.credit_id}, h('h2', null, c.credit_id, ' ', stateBadge(c.state)),
        kv([[T.historyCheck, statusBadge(c.history_check)], ['head', mono(c.history_head)]]), historyTable(c.history, 'rights-history')));
    }
  }

  // -------------------------------------------------------------- 9 audit trail (staff and auditors)
  async function audit(view) {
    const [reg, {credits: list}] = await Promise.all([get('/credit-registry'), get('/credits')]);
    const admin = [];
    if (has('MARKET_ADMIN')) admin.push(h('button', {type: 'button', 'data-action': 'mock-step', onclick: e => act(e.target, () => post('/admin/credit-registry/mock-step', {}), T.mockStepped)}, T.mockStep));
    if (has('MARKET_ADMIN') || has('RISK_OFFICER')) admin.push(h('button', {type: 'button', class: 'secondary', 'data-action': 'reconcile', onclick: e => act(e.target, () => post('/admin/credit-registry/reconcile-mock', {}), T.reconcileDone)}, T.reconcile));
    const entries = (await Promise.all(list.map(c => get('/credits/' + enc(c.credit_id)).then(r => r.credit.history)))).flat().sort((a, b) => b.journal_seq - a.journal_seq);
    view.append(card(T.tabs.audit, h('p', {class: 'small muted'}, T.auditHelp), admin.length ? h('div', {class: 'row-actions'}, admin) : null),
      card(T.registries, table([T.registry, T.mode, T.realConnected, ''], reg.registries.map(r => h('tr', null, h('td', {class: 'mono'}, r.registry_id), h('td', null, withCode(CARBON_STATUS_JA, r.mode)),
        h('td', null, r.real_registry_connected ? T.yes : T.no), h('td', {class: 'small'}, r.statement))), {stack: true})),
      card(T.requests, table([T.request, T.kind, T.id, T.status, {label: T.requested, num: true}, T.created, T.closed], reg.requests.map(r => h('tr', {'data-request': r.request_id},
        h('td', {class: 'mono'}, r.request_id), h('td', {class: 'mono small'}, r.kind), h('td', null, creditLink(r.credit_id)), h('td', null, statusBadge(r.status)),
        h('td', {class: 'num'}, r.requested_quantity ?? '—'), h('td', null, fmtTime(r.created_at)), h('td', null, fmtTime(r.closed_at)))), {testid: 'registry-requests', empty: T.none, stack: true})),
      card(T.events, table([T.event, T.kind, T.id, T.applied, T.bodyHash, T.at], reg.events.map(e => h('tr', null, h('td', {class: 'mono small'}, e.event_id), h('td', {class: 'mono small'}, e.type),
        h('td', null, creditLink(e.credit_id)), h('td', null, e.applied ? T.yes : T.no), h('td', null, mono(short(e.body_hash))), h('td', null, fmtTime(e.received_at)))), {testid: 'registry-events', empty: T.none, stack: true})),
      card(T.reconciliations, table([T.reconciliation, T.registry, {label: T.checked, num: true}, {label: T.matched, num: true}, T.registryFindings, T.runBy, T.at], reg.reconciliations.map(r => h('tr', {'data-reconciliation': r.reconciliation_id},
        h('td', {class: 'mono'}, r.reconciliation_id), h('td', {class: 'mono small'}, r.registry_id), h('td', {class: 'num'}, String(r.credits_checked)), h('td', {class: 'num'}, String(r.matched)),
        h('td', null, r.findings.length ? String(r.findings.length) : T.none), h('td', {class: 'small'}, r.run_by), h('td', null, fmtTime(r.run_at)))), {testid: 'registry-reconciliations', empty: T.none, stack: true})),
      card(T.registryFindings, table([T.finding, T.code, T.id, T.status], reg.findings.map(f => h('tr', null, h('td', {class: 'mono small'}, f.finding_id), h('td', {class: 'mono small'}, f.code),
        h('td', null, f.credit_id ? creditLink(f.credit_id) : '—'), h('td', {class: 'small'}, f.status || '—'))), {testid: 'registry-findings', empty: T.none, stack: true})),
      card(T.allHistory, table([{label: 'journal', num: true}, T.id, T.transition, T.from, T.to, T.by, T.at, T.entryHash], entries.map(e => h('tr', null, h('td', {class: 'num'}, String(e.journal_seq)),
        h('td', null, creditLink(e.credit_id)), h('td', null, withCode(CREDIT_TRANSITION_JA, e.transition)), h('td', null, e.from ? stateBadge(e.from) : '—'), h('td', null, stateBadge(e.to)),
        h('td', {class: 'small'}, e.actor.user_id), h('td', null, fmtTime(e.at)), h('td', null, mono(short(e.entry_hash), {title: e.entry_hash})))), {testid: 'audit-history', empty: T.none, stack: true})));
  }

  // -------------------------------------------------------------- 10 research laboratory
  async function lab(view, id) {
    const {credits: list} = await get('/credits');
    view.append(card(T.tabs.lab, h('div', {class: 'notice warn'}, T.labHelp), creditPicker(list, id, 'lab')));
    const chosen = id && list.find(c => c.credit_id === id);
    if (!chosen) return;
    const [impact, val, {credit: c}] = await Promise.all([get('/credits/' + enc(id) + '/methodology-impact'), get('/credits/' + enc(id) + '/valuation'), get('/credits/' + enc(id))]);
    view.append(h('section', {class: 'card', 'data-testid': 'methodology-impact'}, h('h2', null, T.impactTitle), table([T.version, '', T.packStatus, {label: T.quantity, num: true}, T.range, T.resultHash, T.reasons, T.changedCategories],
      impact.results.map(r => h('tr', {'data-version': r.methodology_version, 'data-used': r.used ? 'yes' : 'no'}, h('td', {class: 'mono'}, r.methodology_version), h('td', null, r.used ? badge(T.used, 'ok') : badge(T.notUsed, 'info')),
        h('td', null, statusBadge(r.status)), h('td', {class: 'num'}, r.quantity ? num(r.quantity) + ' ' + r.unit : '—'), h('td', null, range(r.range)), h('td', null, mono(short(r.result_hash))),
        h('td', {class: 'mono small'}, r.reasons.join('、') || '—'), h('td', {class: 'mono small'}, r.changed_categories.join('、') || '—'))), {stack: true}), h('p', {class: 'muted small'}, impact.note)));
    const v = val.valuation;
    view.append(h('section', {class: 'card', 'data-testid': 'valuation'}, h('h2', null, T.valuationTitle), h('p', {class: 'small muted'}, T.valuationHelp),
      v ? kv([[T.marketPrice, h('span', {'data-market-price': v.market_price_status}, v.market_price_status === 'MISSING' ? T.missing : v.market_price_status, code(v.market_price_status))],
        [T.quantity, num(v.quantity.point) + ' ' + v.unit + '（' + v.quantity.kind + '）'], [T.range, num(v.quantity.low) + '〜' + num(v.quantity.high)],
        ['headline', v.headline.total_value === null ? h('span', null, T.missing, code(v.headline.reason)) : JSON.stringify(v.headline)]]) : h('p', null, mono(val.status)),
      h('h3', null, T.sandboxTrades), table(['ID', {label: T.price, num: true}, {label: T.quantity, num: true}, ''], (val.sandbox_trades || []).map(t => h('tr', null, h('td', {class: 'mono'}, t.trade_id || '—'),
        h('td', {class: 'num'}, num(t.price) + ' ' + (t.currency || '')), h('td', {class: 'num'}, t.quantity), h('td', {class: 'mono small'}, t.price_kind + '・used_as_price=' + t.used_as_price))), {empty: T.noTrades}),
      h('p', {class: 'muted small'}, val.note || ''), h('p', {class: 'muted small'}, typeof val.boundary === 'string' ? val.boundary : '')));
    const byType = {}, byEdge = {};
    for (const n of c.lineage.nodes) byType[n.type] = (byType[n.type] || 0) + 1;
    for (const e of c.lineage.edges) byEdge[e.type] = (byEdge[e.type] || 0) + 1;
    view.append(h('section', {class: 'card', 'data-testid': 'dag-summary'}, h('h2', null, T.dagTitle), h('div', {class: 'grid two'},
      table([T.nodeType, {label: T.nodes, num: true}], Object.entries(byType).sort().map(([k, n]) => h('tr', null, h('td', null, withCode(CARBON_NODE_JA, k)), h('td', {class: 'num'}, String(n))))),
      table([T.edgeType, {label: T.edges, num: true}], Object.entries(byEdge).sort().map(([k, n]) => h('tr', null, h('td', {class: 'mono'}, k), h('td', {class: 'num'}, String(n)))))),
      h('p', {class: 'muted small'}, c.lineage.note)));
  }

  // -------------------------------------------------------------- 11 buyer decision support (public, synthetic scenarios)
  // Renders the scenario JSON as it is. Nothing here buys, approves or ranks: the decision box always says undecided.
  const dimBadge = s => badge(ja(B.status, s), s === 'PASS' ? 'ok' : s === 'FAIL' ? 'danger' : s === 'NOT_APPLICABLE' ? 'info' : 'warn');
  const codeList = list => list.length ? h('ul', {class: 'plain small'}, list.map(c => h('li', null, ja(B.code, c), B.code[c] ? code(c) : null, B.code[c] ? null : mono(c)))) : '—';
  function decisionItem(i) {
    const e = i.market_eligibility, sg = i.signals;
    return h('section', {class: 'card', 'data-testid': 'decision-item', 'data-label': i.label, 'data-eligibility': e.status},
      h('h3', null, ja(B.label, i.label), code(i.label)),
      table([B.dimensionTitle, B.result, B.codes], ['integrity', 'reproducibility', 'provenance', 'attestation', 'registry', 'rights', 'freshness'].map(d =>
        h('tr', {'data-dimension': d, 'data-status': i.dimensions[d].status}, h('td', null, h('span', {title: B.dimensionHelp[d]}, B.dimension[d])), h('td', null, dimBadge(i.dimensions[d].status)), h('td', null, codeList(i.dimensions[d].codes)))), {stack: true}),
      kv([[B.eligibility, h('span', {'data-testid': 'decision-eligibility'}, dimBadge(e.status), e.never_purchasable ? h('strong', null, ' ', B.neverPurchasable) : null)],
        [B.market, h('span', null, B.state, ' ', mono(i.market.state), '、', B.assetStatus, ' ', mono(i.market.asset_market_status ?? '—'))],
        [B.openFindings, i.market.open_findings.length ? i.market.open_findings.map(f => mono(f)) : '—'],
        [B.trustPath, sg.trust_path ? mono(sg.trust_path.kind + (sg.trust_path.channel ? ' / ' + sg.trust_path.channel : '')) : '—'], [B.keyStatus, mono(sg.key_status ?? '—')],
        [B.evidenceContent, mono(sg.evidence_content ?? '—')], [B.registryStatement, sg.registry_statement ? h('span', null, dimBadge(sg.registry_statement.status), ' ', sg.registry_statement.problems.map(p => mono(p))) : '—']]),
      h('p', {class: 'muted small'}, B.eligibilityRule),
      i.claim_checks ? h('div', null, h('h4', null, B.claimChecks), h('ul', {class: 'plain small'}, i.claim_checks.map(c => h('li', null, mono(c.check), ' ', dimBadge(c.status)))), h('p', {class: 'muted small'}, B.claimScope)) : null,
      i.missing_material.length ? h('div', {'data-testid': 'decision-missing'}, h('h4', null, B.missing), h('ul', null, i.missing_material.map(m => h('li', null, ja(B.material, m.material), '（', ja(B.from, m.from), '）', code(m.shown_by))))) : null,
      i.questions_for_a_person.length ? h('div', {'data-testid': 'decision-questions'}, h('h4', null, B.questions), h('ul', null, i.questions_for_a_person.map(q => h('li', {'data-question': q.question}, ja(B.question, q.question), q.code ? code(q.code) : null)))) : null,
      h('div', {'data-testid': 'decision-actions'}, h('h4', null, B.actions), h('p', {class: 'muted small'}, B.actionsNote), h('ul', null, i.actions_open_to_a_person.map(a => h('li', {'data-action': a}, ja(B.action, a))))),
      h('div', {class: 'notice info', 'data-testid': 'decision-box', 'data-decision': i.decision.status}, h('strong', null, B.decision), '：', B.undecided));
  }
  async function decision(view, id) {
    const set = await get('/research/buyer-decision-scenarios');
    const chosen = set.scenarios.find(s => s.scenario_id === id) || set.scenarios[0];
    view.append(card(B.title, h('p', null, B.lead), h('div', {class: 'notice warn', 'data-testid': 'decision-boundary'}, B.boundary),
      h('nav', {class: 'row-actions', 'aria-label': B.pick, 'data-testid': 'decision-scenarios'}, set.scenarios.map(s => h('a', {class: 'btn-link', href: '#/carbon/decision/' + enc(s.scenario_id),
        'aria-current': s === chosen ? 'page' : null, 'data-scenario': s.scenario_id}, ja(B.scenario, s.scenario_id)))),
      h('div', {class: 'row-actions'}, h('button', {type: 'button', class: 'secondary', 'data-testid': 'decision-download', onclick: () => download('buyer-decision-scenarios.json', set)}, B.download))));
    view.append(h('section', {class: 'card', 'data-testid': 'decision-scenario', 'data-scenario': chosen.scenario_id}, h('h2', null, ja(B.scenario, chosen.scenario_id), code(chosen.scenario_id)),
      h('p', null, ja(B.scenarioNote, chosen.scenario_id)), h('h3', null, B.timeline),
      h('ol', {'data-testid': 'decision-timeline'}, chosen.timeline.map(t => h('li', {'data-step': t.step, 'data-outcome': t.outcome}, ja(B.step, t.step), '：', t.outcome === 'APPLIED' ? B.applied : h('span', null, B.refused, '（', ja(B.code, t.code), '）', code(t.code)))))));
    for (const i of chosen.items) view.append(decisionItem(i));
  }

  const pages = {overview, credits, evidence, methodologies, verification, simulator, portfolio, rights, audit, lab, decision};
  async function carbon(view) {
    const [first, arg] = segments();
    const tab = TABS.includes(first) ? first : 'overview';
    view.append(...header(tab).filter(Boolean));
    if (!state.user && !OPEN_TABS.includes(tab)) { view.append(needLogin(T.tabs[tab] + 'の表示')); return; }
    if (STAFF_TABS.includes(tab) && !staff()) { view.append(h('div', {class: 'notice warn'}, T.needStaff)); return; }
    await pages[tab](view, arg);
  }
  return {carbon};
}
