// Human-readable form of the buyer decision scenarios: Markdown built from the JSON and the display labels the caller
// passes in (apps/market-web/messages-ja.js for Japanese). It adds no finding of its own: every line comes from a field
// of the JSON, and a code without a label is shown as the code.
import {DIMENSIONS} from '../../tools/credit-verifier/verify-credit-package-v3.mjs';

export function renderMarkdown(set, M) {
  const t = (map, k) => (map && typeof k === 'string' && Object.hasOwn(map, k) ? map[k] : null);
  const code = c => '`' + c + '`';
  const withCode = (map, c) => (t(map, c) ? t(map, c) + '（' + code(c) + '）' : code(c));
  const codeText = c => withCode(M.code, c);
  const out = ['# ' + M.title, '', M.lead, '', M.boundary, ''];
  out.push('| ' + M.scenarios + ' | ' + M.items + ' | ' + M.eligibility + ' |', '| --- | --- | --- |');
  for (const s of set.scenarios) out.push('| ' + (t(M.scenario, s.scenario_id) ?? s.scenario_id) + ' | ' + s.items.length + ' | ' + s.items.map(i => t(M.status, i.market_eligibility.status) ?? i.market_eligibility.status).join('、') + ' |');
  for (const s of set.scenarios) {
    out.push('', '## ' + (t(M.scenario, s.scenario_id) ?? s.scenario_id), '', code(s.scenario_id), '', t(M.scenarioNote, s.scenario_id) ?? s.description, '');
    out.push('### ' + M.timeline, '');
    for (const e of s.timeline) out.push('- ' + (t(M.step, e.step) ?? code(e.step)) + '：' + (e.outcome === 'APPLIED' ? M.applied : M.refused + '（' + codeText(e.code) + '）'));
    for (const i of s.items) {
      out.push('', '### ' + (t(M.label, i.label) ?? i.label), '');
      out.push('| ' + M.dimensionTitle + ' | ' + M.result + ' | ' + M.codes + ' |', '| --- | --- | --- |');
      for (const d of DIMENSIONS) out.push('| ' + (t(M.dimension, d) ?? d) + ' | ' + (t(M.status, i.dimensions[d].status) ?? i.dimensions[d].status) + ' | ' + (i.dimensions[d].codes.map(codeText).join('、') || '-') + ' |');
      const e = i.market_eligibility;
      out.push('', M.eligibility + '：' + (t(M.status, e.status) ?? e.status) + (e.never_purchasable ? '（' + M.neverPurchasable + '）' : ''), '');
      out.push(M.market + '：' + M.state + ' ' + code(i.market.state) + '、' + M.assetStatus + ' ' + (i.market.asset_market_status ? code(i.market.asset_market_status) : '-')
        + '、' + M.openFindings + ' ' + (i.market.open_findings.map(code).join('、') || '-'));
      if (i.missing_material.length) { out.push('', M.missing, ''); for (const m of i.missing_material) out.push('- ' + (t(M.material, m.material) ?? code(m.material)) + '（' + (t(M.from, m.from) ?? m.from) + '）'); }
      if (i.questions_for_a_person.length) { out.push('', M.questions, ''); for (const q of i.questions_for_a_person) out.push('- ' + (t(M.question, q.question) ?? code(q.question)) + (q.code ? '（' + code(q.code) + '）' : '')); }
      out.push('', M.actions + '（' + M.actionsNote + '）', '');
      for (const a of i.actions_open_to_a_person) out.push('- ' + (t(M.action, a) ?? code(a)));
      out.push('', M.decision + '：' + M.undecided);
    }
  }
  return out.join('\n') + '\n';
}
