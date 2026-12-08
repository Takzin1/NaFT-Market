// P82: simulated payout rails, the simulated stablecoin rail interface, and the synthetic business-day calendar.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {RAILS, RAIL_IDS, payoutUnit, crossUnit, createSimulatedStablecoinRail, attemptPayout, RAIL_ERROR_CLASSES} from '../../adapters/settlement-rails/rails.mjs';
import {DEFAULT_CALENDAR, loadCalendar, isBusinessDay, nextBusinessDay, valueDate, localParts, calendarView} from '../../packages/settlement-engine/business-calendar.mjs';

const codeOf = fn => { try { fn(); return null; } catch (e) { return e.code || e.message; } };
const jst = (date, hhmm) => Date.parse(date + 'T' + hhmm + ':00+09:00');

test('every rail is a simulation: no chain, no contract, no real value; units and compatibility are explicit', () => {
  assert.deepEqual(RAIL_IDS, ['SIM-JPY-LEDGER', 'SIM-ZENGIN-TRANSFER', 'SIM-JPYC', 'SIM-USDC']);
  for (const r of Object.values(RAILS)) {
    assert.equal(r.simulated, true); assert.equal(r.real_value_transfer, false); assert.equal(r.chain_id, null); assert.equal(r.contract_identifier, null);
  }
  assert.equal(payoutUnit('SIM-ZENGIN-TRANSFER', 'SIM-JPY'), 1n);
  assert.equal(payoutUnit('SIM-ZENGIN-TRANSFER', 'SIM-JPYC'), 10n ** 18n, 'whole yen from an 18-decimal simulated unit');
  assert.equal(payoutUnit('SIM-JPYC', 'SIM-JPYC'), 1n);
  assert.equal(codeOf(() => payoutUnit('SIM-ZENGIN-TRANSFER', 'SIM-USDC')), 'RAIL_CURRENCY_MISMATCH');
  assert.equal(codeOf(() => payoutUnit('SIM-JPY-LEDGER', 'SIM-JPYC')), 'RAIL_CURRENCY_MISMATCH');
  assert.equal(codeOf(() => payoutUnit('REAL-BANK', 'SIM-JPY')), 'UNKNOWN_RAIL');
  assert.equal(crossUnit('SIM-ZENGIN-TRANSFER', 'SIM-JPYC'), true);
  assert.equal(crossUnit('SIM-ZENGIN-TRANSFER', 'SIM-JPY'), false);
  assert.equal(RAILS['SIM-ZENGIN-TRANSFER'].reversible_after_send, true);
  assert.equal(RAILS['SIM-JPYC'].reversible_after_send, false);
});

test('simulated stablecoin rail interface: instruction only, never submitted, no keys or addresses', () => {
  const r = createSimulatedStablecoinRail('SIM-JPYC');
  assert.deepEqual([r.unit, r.decimals, r.chain_id, r.contract_identifier, r.real_value_transfer], ['SIM-JPYC', 18, null, null, false]);
  const ins = r.buildInstruction({payout_id: 'PAY-000001', amount_minor: 5n * 10n ** 18n, beneficiary_ref: 'PRD-000001'});
  assert.deepEqual([ins.status, ins.submitted, ins.chain_id, ins.beneficiary.account], ['INSTRUCTION_CREATED', false, null, 'SIMULATED_ACCOUNT_NO_REAL_ACCOUNT']);
  assert.equal(codeOf(() => r.buildInstruction({payout_id: 'PAY-000001', amount_minor: 0n, beneficiary_ref: 'PRD-000001'})), 'INVALID_INSTRUCTION');
  assert.equal(codeOf(() => r.buildInstruction({payout_id: 'PAY-000001', amount_minor: 5n, beneficiary_ref: '0x0000000000000000000000000000000000000001'})), 'INVALID_INSTRUCTION');
  assert.equal(codeOf(() => r.submitToNetwork()), 'REAL_TRANSFER_FORBIDDEN');
  assert.equal(codeOf(() => createSimulatedStablecoinRail('SIM-ZENGIN-TRANSFER')), 'NOT_A_STABLECOIN_RAIL');
  assert.deepEqual(r.auditEvent('INSTRUCTION', {payout_id: 'PAY-000001'}), {event: 'RAIL_INSTRUCTION', rail_id: 'SIM-JPYC', simulated: true, payout_id: 'PAY-000001'});
  for (const v of Object.values(RAIL_ERROR_CLASSES)) assert.equal(typeof v.retryable, 'boolean');
});

test('payout attempt outcomes: business day, pricing, injected failure, sent vs paid', () => {
  assert.equal(attemptPayout({railId: 'SIM-ZENGIN-TRANSFER', failures: 0, businessDay: false, pricingOk: true}).error_class, 'NOT_A_BUSINESS_DAY');
  assert.equal(attemptPayout({railId: 'SIM-ZENGIN-TRANSFER', failures: 0, businessDay: true, pricingOk: false}).error_class, 'PRICING_HALTED');
  const f = attemptPayout({railId: 'SIM-ZENGIN-TRANSFER', failures: 2, businessDay: true, pricingOk: true});
  assert.deepEqual([f.status, f.error_class, f.consume_failure], ['FAILED_RETRYABLE', 'SIMULATED_FAILURE_INJECTED', true]);
  assert.equal(attemptPayout({railId: 'SIM-ZENGIN-TRANSFER', failures: 0, businessDay: true, pricingOk: true}).status, 'SENT_AWAITING_ARRIVAL');
  assert.equal(attemptPayout({railId: 'SIM-JPY-LEDGER', failures: 0, businessDay: false, pricingOk: true}).status, 'PAID', 'the internal ledger runs every day');
});

test('synthetic calendar: versioned, hashed, labelled unverified; weekends and listed days are closed; out of range fails closed', () => {
  assert.equal(DEFAULT_CALENDAR.synthetic, true);
  assert.equal(DEFAULT_CALENDAR.verification, 'NOT_VERIFIED_AGAINST_OFFICIAL_SOURCE');
  assert.match(DEFAULT_CALENDAR.hash, /^[0-9a-f]{64}$/);
  assert.equal(isBusinessDay(DEFAULT_CALENDAR, '2026-11-30'), true);
  assert.equal(isBusinessDay(DEFAULT_CALENDAR, '2026-12-05'), false, 'Saturday');
  assert.equal(isBusinessDay(DEFAULT_CALENDAR, '2026-11-23'), false, 'listed day');
  assert.equal(nextBusinessDay(DEFAULT_CALENDAR, '2026-12-30'), '2027-01-04');
  assert.equal(codeOf(() => isBusinessDay(DEFAULT_CALENDAR, '2028-01-04')), 'CALENDAR_OUT_OF_RANGE');
  assert.deepEqual(localParts(DEFAULT_CALENDAR, jst('2026-12-01', '23:30')), {date: '2026-12-01', minutes: 23 * 60 + 30});
  assert.equal(localParts(DEFAULT_CALENDAR, Date.parse('2026-12-01T15:30:00Z')).date, '2026-12-02', 'UTC afternoon is the next JST day');
  const raw = JSON.parse(readFileSync(new URL('../../config/calendars/jp-business-days.synthetic.v1.json', import.meta.url), 'utf8'));
  assert.equal(codeOf(() => loadCalendar(Object.assign({}, raw, {non_business_days: raw.non_business_days.concat([raw.non_business_days[0]])}))), 'INVALID_CALENDAR_DATE');
  assert.notEqual(loadCalendar(Object.assign({}, raw, {version: '2'})).hash, DEFAULT_CALENDAR.hash, 'a new version has a new hash');
  assert.equal(calendarView(DEFAULT_CALENDAR, {from: '2026-12-28', days: 10}).days.filter(d => d.business_day).map(d => d.date).join(), '2026-12-28,2026-12-29,2026-12-30,2027-01-04,2027-01-05,2027-01-06');
});

test('value dates: T+0 / T+1 around the assumed 15:00 JST cutoff, weekends, listed days and the year end', () => {
  const vd = (date, hhmm, rule) => valueDate(DEFAULT_CALENDAR, {nowMs: jst(date, hhmm), rule, cutoff: '15:00'});
  assert.equal(vd('2026-12-01', '14:59', 'T0'), '2026-12-01');
  assert.equal(vd('2026-12-01', '15:00', 'T0'), '2026-12-02', 'at the cutoff counts as after it');
  assert.equal(vd('2026-12-01', '14:59', 'T1'), '2026-12-02');
  assert.equal(vd('2026-12-04', '16:00', 'T0'), '2026-12-07', 'Friday after the cutoff -> Monday');
  assert.equal(vd('2026-12-05', '10:00', 'T0'), '2026-12-07', 'Saturday -> Monday');
  assert.equal(vd('2026-11-20', '16:00', 'T1'), '2026-11-25', 'Fri after cutoff -> Mon 11-23 is listed -> Tue 11-24, T+1 Wed');
  assert.equal(vd('2026-12-30', '10:00', 'T1'), '2027-01-04');
  assert.equal(vd('2026-12-31', '10:00', 'IMMEDIATE'), '2026-12-31', 'the internal ledger has no business days');
  assert.equal(codeOf(() => vd('2026-12-01', '10:00', 'T2')), 'INVALID_VALUE_DATE_RULE');
});

test('static boundary: the P82 modules read no environment variable, open no network, and hold no key material', () => {
  const files = ['adapters/settlement-rails/rails.mjs', 'packages/distribution-engine/distribution.mjs', 'packages/market-core/distribution-service.mjs', 'packages/settlement-engine/business-calendar.mjs'];
  for (const f of files) {
    const src = readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
    for (const banned of [/process\.env/, /\bfetch\s*\(/, /node:(http|https|net|dgram|tls|child_process)/, /privateKey|mnemonic|seed phrase|secretKey/i, /0x[0-9a-fA-F]{40}/]) assert.doesNotMatch(src, banned, f + ' ' + banned);
  }
  assert.deepEqual(readdirSync(new URL('../../adapters/settlement-rails/', import.meta.url)).sort(), ['rails.mjs']);
});
