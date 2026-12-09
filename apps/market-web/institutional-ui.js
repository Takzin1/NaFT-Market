import {INSTITUTIONAL_JA as T, INSTITUTIONAL_STATUS_JA as STATUS, INSTITUTIONAL_ACTION_JA as ACTION,
  INSTITUTIONAL_FIELD_JA as FIELD} from './messages-ja.js';

const root = '/api/v1/institutional';
const checks = [['KYC', '本人確認'], ['KYB', '法人確認'], ['AML', '資金洗浄対策'], ['SANCTIONS', '制裁の照合'],
  ['PEP', '重要な公的地位の照合'], ['BENEFICIAL_OWNERSHIP', '実質的支配者の確認']];
const reasons = [['REVIEW_COMPLETE', '審査結果を記録'], ['SIGNAL_REVIEW', '懸念の確認'], ['PERIODIC_REVIEW', '定期審査'],
  ['POLICY_BREACH', '市場規則への抵触'], ['DOCUMENT_EXPIRY', '確認資料の期限'], ['APPEAL', '異議申立て'],
  ['AUTHORITY_WITHDRAWN', '権限の取消'], ['SYNTHETIC_SCENARIO', '合成シナリオ']];
const roleLabels = [['MAKER', '作成者'], ['CHECKER', '承認者'], ['BOTH', '作成者と承認者'], ['REVOKED', '取消']];
const permissionLabels = [['TRADE', '取引'], ['RETIRE', '模擬償却'], ['ISSUE', '資産・証憑の登録'], ['PAYOUT', '分配・支払']];
const dispositions = {PENDING: ['VERIFY', 'REJECT', 'REVOKE'], REVIEW_REQUIRED: ['VERIFY', 'REJECT', 'RESTRICT', 'REVOKE'],
  VERIFIED: ['RESTRICT', 'REVOKE'], RESTRICTED: ['RELEASE', 'REVOKE']};

export function institutionalView({h, api, act, has, needLogin, state, fmtTime, badge, table, form, input, select, label}) {
  const section = (title, ...body) => h('section', {class: 'card stack-layout'}, h('h2', null, title), body);
  const empty = message => h('div', {class: 'empty'}, message);
  const status = value => badge(STATUS[value] ?? value, ['VERIFIED', 'APPROVED', 'CONSUMED'].includes(value) ? 'ok' : 'info');
  const date = value => Number.isFinite(value) ? fmtTime(value) : '—';
  const kv = fields => h('dl', {class: 'kv'}, fields.flatMap(([name, value]) => [h('dt', null, name), h('dd', null, value ?? '—')]));
  const auditHash = value => h('span', {class: 'mono'}, value || '—');
  const evidenceInput = () => input('evidence-reference', '', {pattern: '[A-Fa-f0-9]{64}', maxlength: 64, spellcheck: false});
  const caseActionOptions = actions => actions.map(action => [action, ACTION[action]]);
  const dateLabel = (value) => '適用開始 ' + date(value);
  const post = (path, body) => api('POST', root + path, body);

  function approvalPanel(approvals, person) {
    return section(T.approvalQueue, approvals.length ? h('div', {class: 'stack-layout'}, approvals.map(a => {
      const canSign = ['CHECKER', 'BOTH'].includes(person.membership?.role) && a.status === 'PENDING' && !a.own && !a.signed;
      const aPath = '/approvals/' + a.approval_id;
      return h('article', {class: 'market-response stack-layout', 'data-approval': a.approval_id},
        h('div', {class: 'row-actions'}, h('strong', null, ACTION[a.command_type]), status(a.status)),
        kv([['依頼ID', auditHash(a.approval_id)],
          ...Object.entries(a.command_payload).map(([key, value]) => [FIELD[key] || key, Array.isArray(value) ? value.join('、') : value]),
          [T.approvals, a.valid + ' / ' + a.required], [T.expiry, date(a.expires_at_ms)]]),
        h('details', null, h('summary', null, 'コマンドのハッシュ'), auditHash(a.command_hash)),
        canSign ? form([], T.approve, () => post(aPath + '/sign', {}), '承認しました') : null,
        a.own && a.status === 'APPROVED' ? form([], T.execute, () => post(aPath + '/execute', {}), '承認した内容を実行しました') : null);
    })) : empty(T.noApprovals));
  }

  function caseForm(record, staff) {
    const assigned = staff && record.reviewer === state.user.user_id;
    const actions = staff ? [
      ...((['OPEN', 'ESCALATED', 'RESTRICTED', 'APPEALED'].includes(record.status)
        && (!record.reviewer || assigned) && record.prior_reviewer !== state.user.user_id) ? ['ASSIGN'] : []),
      ...((['OPEN', 'ASSIGNED', 'RESTRICTED', 'APPEALED', 'RESOLVED'].includes(record.status) && (!record.reviewer || assigned)) ? ['ESCALATE'] : []),
      ...(assigned && record.status === 'ASSIGNED' ? ['RESTRICT'] : []),
      ...(assigned && ['ASSIGNED', 'RESTRICTED'].includes(record.status) ? ['CLEAR', 'UPHOLD'] : []),
      ...(assigned ? ['ADD_EVIDENCE'] : [])
    ] : ['ADD_EVIDENCE', ...(record.status === 'RESOLVED' && record.decision === 'UPHOLD' && !record.appealed ? ['APPEAL'] : [])];
    if (!actions.length) return null;
    const action = select('case-action', caseActionOptions(actions)), reason = select('case-reason', reasons);
    const evidence = evidenceInput(), duration = input('restriction-minutes', '60', {type: 'number', min: 1, max: 10080});
    const holder = label(T.holdMinutes, duration);
    const toggle = () => { holder.hidden = action.value !== 'RESTRICT'; duration.disabled = holder.hidden; };
    action.addEventListener('change', toggle);
    toggle();
    return form([label(T.decision, action), label(T.reviewReason, reason), label(T.evidence, evidence), holder],
      '審査記録を更新', () => post('/cases/' + record.case_id + '/action', {action: action.value, reason: reason.value,
        evidence_reference: evidence.value.trim().toLowerCase(),
        ...(action.value === 'RESTRICT' ? {restriction_expires_at_ms: Date.now() + Number(duration.value) * 60000} : {})
      }), '審査記録を更新しました');
  }

  function casePanel(cases, staff, selected) {
    return section(T.reviewQueue, h('p', {class: 'muted'}, T.caseHelp), cases.length ? h('div', {class: 'stack-layout'}, cases.map(c => {
      const risk = c.case_id === selected?.case.case_id ? selected.risk?.evaluation : null;
      return h('article', {class: 'market-response stack-layout', 'data-case': c.case_id},
        h('div', {class: 'row-actions'}, auditHash(c.case_id), status(c.status)),
        kv([['対象の参加者', c.participant_id], ['担当者', c.reviewer], ['一時制限の期限', date(c.restriction_expires_at_ms)]]),
        staff && c.risk_evaluation_ref && !risk ? h('a', {href: '#/institutional/' + c.case_id}, '記録された取引リスクを見る') : null,
        risk ? kv([['スコア', risk.score], ['推奨措置', risk.recommended_action], ['理由コード', risk.reason_codes.join('、')],
          ['規則の観測値と閾値', risk.triggered_rules.map(rule => rule.code + '　' + rule.measured + ' / ' + rule.threshold).join('、')],
          ['証拠参照', risk.evidence_references.map(ref => h('div', {class: 'mono'}, ref))], ['適用ポリシー', risk.policy_version]]) : null,
        h('details', null, h('summary', null, '審査履歴'),
          h('ol', null, c.history.map(entry => h('li', null,
            (ACTION[entry.action] ?? entry.action) + ' ・ ' + entry.by + ' ・ ' + date(entry.at_ms) + ' ・ ' + entry.reason,
            h('div', {class: 'explain'}, 'ポリシー ' + (entry.policy_version || '—')), auditHash(entry.evidence_reference))))),
        caseForm(c, staff));
    })) : empty(T.noCases));
  }

  function trustPanel(participant, organization) {
    if (!participant) return section(T.me, empty(T.notEnrolled));
    return section(T.me, h('div', {class: 'row-actions'}, h('strong', null, participant.participant_id), status(participant.effective_status)),
      kv([['組織', organization.organization_id], [T.expiry, date(participant.expires_at_ms)],
        [T.membership, roleLabels.find(([role]) => role === participant.membership?.role)?.[1]], ['必要な法人承認', organization.approval_count],
        ['リスク区分', participant.risk_classification]]),
      table([T.checks, '結果', T.expiry], checks.map(([code, name]) => h('tr', null,
        h('td', null, name), h('td', null, participant.checks[code] ? status(participant.checks[code].outcome) : T.none),
        h('td', null, date(participant.checks[code]?.expires_at_ms)))), {stack: true}));
  }

  function reviewerActions(p) {
    const key = '/participants/' + p.participant_id;
    const out = [];
    if (!['PENDING', 'REVOKED'].includes(p.status)) out.push(form([], T.review, () => post(key + '/review', {reason: 'PERIODIC_REVIEW'}), '確認を開始しました'));
    if (['PENDING', 'REVIEW_REQUIRED'].includes(p.status)) {
      const kind = select('check-kind', checks), scenario = select('check-scenario', [['CLEAR', '問題なし'], ['FLAG', '要確認'],
        ['OUTAGE', '障害'], ['TIMEOUT', '応答なし'], ['MALFORMED', '不正形式'], ['EXPIRED', '期限切れ']]);
      out.push(form([label(T.checks, kind), label(T.scenario, scenario)], T.runCheck, () => post(key + '/mock-verification',
        {kind: kind.value, scenario: scenario.value, generation: p.generation, sequence: (p.checks[kind.value]?.sequence ?? 0) + 1}),
      '合成の確認結果を記録しました'));
    }
    const available = dispositions[p.status] ?? [];
    if (available.length) {
      const action = select('trust-action', caseActionOptions(available)), reason = select('trust-reason', reasons);
      const evidence = evidenceInput(), risk = select('risk-classification', ['LOW', 'MEDIUM', 'HIGH'], p.risk_classification || 'LOW');
      out.push(form([label(T.decision, action), label(T.reviewReason, reason), label(T.evidence, evidence), label('リスク区分', risk)],
        T.recordDecision, () => post(key + '/decision', {action: action.value, reason: reason.value,
          evidence_reference: evidence.value.trim().toLowerCase(), risk_classification: risk.value}), '参加資格の判断を記録しました'));
    }
    return out;
  }

  function authorityForm(p) {
    const role = select('member-role', roleLabels, p.membership?.role);
    const days = input('member-days', '7', {type: 'number', min: 1, max: 90});
    const permissions = permissionLabels.map(([code, name]) => ({code, name,
      control: h('input', {type: 'checkbox', checked: p.membership?.permissions.includes(code) || code === 'TRADE'})}));
    return form([label(T.membership, role), label('有効期間（日）', days),
      h('fieldset', null, h('legend', null, '許可する操作'), permissions.map(({name, control}) => h('label', {class: 'check'}, control, name)))],
    T.grant, () => post('/authority', {participant_id: p.participant_id, role: role.value,
      permissions: role.value === 'REVOKED' ? ['TRADE'] : permissions.filter(item => item.control.checked).map(item => item.code),
      expires_at_ms: Date.now() + Number(days.value) * 86400000, reason: 'SYNTHETIC_SCENARIO'}), '所属権限を更新しました');
  }

  function organizationRegistration(directory) {
    const pendingTenants = new Map(state.personas.filter(user => !directory.organizations.some(org => org.tenant_id === user.tenant_id)
      && user.roles.some(role => ['TRADER', 'SELLER', 'COOP_ADMIN'].includes(role))).map(user => [user.tenant_id, user.tenant_id]));
    const tenant = select('tenant-id', [...pendingTenants]), count = input('required-approvals', '1', {type: 'number', min: 0, max: 3});
    const limit = input('quantity-limit', '100000', {inputmode: 'numeric', pattern: '[1-9][0-9]{0,23}'});
    const pendingUsers = state.personas.flatMap(user => {
      const org = directory.organizations.find(item => item.tenant_id === user.tenant_id);
      return org && !directory.participants.some(p => p.user_id === user.user_id && p.tenant_id === user.tenant_id) ? [{user, org}] : [];
    });
    const user = select('participant-user', pendingUsers.map(({user}) => [user.user_id, user.display_name]));
    return [
      pendingTenants.size ? form([label('組織のテナント', tenant), label('必要な承認者数', count), label('数量上限（最小単位）', limit)],
        T.registerOrg, () => post('/organizations', {organization_id: 'SYN-ORG-' + tenant.value, tenant_id: tenant.value,
          approval_count: Number(count.value), quantity_limit_atoms: limit.value}), '合成組織を登録しました') : null,
      pendingUsers.length ? form([label('合成の利用者', user)], T.registerParticipant, () => {
        const entry = pendingUsers.find(item => item.user.user_id === user.value);
        return post('/participants', {organization_id: entry.org.organization_id, user_id: entry.user.user_id,
          participant_id: 'SYN-P-' + entry.user.user_id.toUpperCase()});
      }, '参加者を登録しました') : null
    ];
  }

  function directoryPanel(directory) {
    return section(T.directory, has('MARKET_ADMIN') ? organizationRegistration(directory) : null,
      directory.participants.length ? directory.participants.map(p => h('details', {class: 'market-response stack-layout', 'data-participant': p.participant_id},
        h('summary', null, p.participant_id + ' ・ ' + p.organization_id + ' ・ ' + (STATUS[p.status] ?? p.status)),
        kv([['確認済みの項目', checks.filter(([kind]) => p.checks[kind]?.outcome === 'CLEAR').map(([, name]) => name).join('、') || '—'],
          [T.expiry, date(p.expires_at_ms)]]), has('RISK_OFFICER') ? reviewerActions(p) : authorityForm(p))) : empty(T.noDirectory));
  }

  function policyForms(policies) {
    const base = policies.activations.find(policy => policy.policy_hash === policies.active_policy_hash) ?? policies.defaults;
    const version = input('policy-version', 'SYN-POLICY-' + Date.now().toString(36).toUpperCase(), {pattern: 'SYN-POLICY-[A-Z0-9\\-]{1,64}'});
    const wait = input('policy-delay', '5', {type: 'number', min: 1, max: 10080});
    const matrix = [
      ['max_quantity_atoms', '数量上限（最小単位）'], ['review_quantity_atoms', '数量の審査基準（最小単位）'],
      ['max_frequency', '1時間の取引回数'], ['reference_deviation_bps', '価格乖離（bps）'],
      ['review_score', '審査を始めるスコア'], ['recent_authority_ms', '権限変更直後の期間（ミリ秒）']
    ];
    const controls = Object.fromEntries(matrix.map(([key]) => [key, input(key, base[key], {pattern: '[0-9]{1,24}', inputmode: 'numeric'})]));
    const selectRisk = permission => h('input', {type: 'checkbox', checked: base.risk_classes.includes(permission)});
    const risks = ['LOW', 'MEDIUM', 'HIGH'].map(code => [code, selectRisk(code)]);
    const amountInputs = Object.fromEntries(['max_notional_minor', 'review_notional_minor'].map(key => [key,
      Object.fromEntries(Object.entries(base[key]).map(([currency, value]) => [currency,
        input(key + '-' + currency, value, {inputmode: 'numeric', pattern: '[1-9][0-9]{0,30}'})]))]));
    const amountFields = Object.entries(amountInputs).map(([key, values]) => h('fieldset', null,
      h('legend', null, key === 'max_notional_minor' ? '金額の上限（通貨の最小単位）' : '金額の審査基準（通貨の最小単位）'),
      Object.entries(values).map(([currency, control]) => label(currency, control))));
    const work = form([label('新しい版', version), label('適用開始まで（分）', wait),
      ...matrix.map(([key, name]) => label(name, controls[key])),
      h('fieldset', null, h('legend', null, '許可するリスク区分'), risks.map(([code, control]) => h('label', {class: 'check'}, control, code))),
      ...amountFields], '新しいポリシーを予約', () => post('/policies', {
      effective_at_ms: Date.now() + Number(wait.value) * 60000,
      rules: {version: version.value.trim(), risk_classes: risks.filter(([, control]) => control.checked).map(([code]) => code),
        ...Object.fromEntries(Object.entries(controls).map(([key, control]) => [key, key.endsWith('_atoms') ? control.value : Number(control.value)])),
        ...Object.fromEntries(Object.entries(amountInputs).map(([key, values]) => [key, Object.fromEntries(Object.entries(values).map(([currency, control]) => [currency, control.value]))]))
      }
    }), '新しいポリシーの適用を予約しました');
    const previous = select('rollback-version', [...new Set(policies.activations.map(policy => policy.version))]);
    const delay = input('rollback-delay', '5', {type: 'number', min: 1, max: 10080});
    return h('div', {class: 'stack-layout'}, h('details', {class: 'market-response'}, h('summary', null, 'ポリシーを作成'), work),
      policies.activations.length ? form([label('再適用する版', previous), label('適用開始まで（分）', delay)], '以前の版を再適用',
        () => post('/policies/rollback', {version: previous.value, effective_at_ms: Date.now() + Number(delay.value) * 60000, reason: 'PERIODIC_REVIEW'}),
        '以前のポリシーの再適用を予約しました') : null);
  }

  return async function renderInstitutional(view, caseId) {
    view.append(h('h1', null, T.institution), h('button', {type: 'button', class: 'secondary', onclick: () => act(null, async () => {}, T.refresh)}, T.refresh));
    if (!state.user) { view.append(needLogin(T.institution)); return; }
    const staff = has('RISK_OFFICER'), operator = staff || has('MARKET_ADMIN'), trader = has('TRADER');
    const [me, approvals, queue, policies, selected, directory] = await Promise.all([
      api('GET', root + '/me'),
      trader ? api('GET', root + '/approvals').catch(error => {
        if (error.status === 403) return {approvals: []};
        throw error;
      }) : {approvals: []},
      staff ? api('GET', root + '/cases') : null,
      operator ? api('GET', root + '/policies') : null,
      staff && caseId ? api('GET', root + '/cases/' + encodeURIComponent(caseId)) : null,
      operator ? api('GET', root + '/directory') : null
    ]);
    if (!operator) view.append(trustPanel(me.participant, me.organization));
    if (trader) view.append(approvalPanel(approvals.approvals, me.participant));
    if (staff || trader) view.append(casePanel(queue?.cases ?? me.cases, staff, selected));
    if (directory) view.append(directoryPanel(directory));
    if (policies) view.append(section(T.policies, policies.activations.length ? h('ol', null,
      policies.activations.slice().reverse().map(policy => h('li', null, policy.version + ' ・ ' + dateLabel(policy.effective_at_ms),
        policy.policy_hash === policies.active_policy_hash ? badge('適用中', 'ok') : null, h('div', null, auditHash(policy.policy_hash))))
    ) : empty('登録されたポリシーはありません'), has('MARKET_ADMIN') ? policyForms(policies) : null));
  };
}
