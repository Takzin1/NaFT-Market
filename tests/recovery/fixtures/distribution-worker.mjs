// Child process for the distribution crash test: runs trades and payout commands against a
// FileJournal until the parent kills it with SIGKILL. Not a test file.
import {MarketService} from '../../../packages/market-core/market-service.mjs';
import {FileJournal} from '../../../packages/market-core/journal.mjs';
import {TENANTS, seedSandbox, actorOf, loadNaftFixtures} from '../../../apps/market-api/sandbox-config.mjs';

const dir = process.argv[2], journal = new FileJournal(dir), market = new MarketService({tenants: TENANTS, journal});
let n = 0;
const ex = (who, type, payload) => { try { return market.execute(actorOf(who), {type, payload, idempotency_key: 'w-' + process.pid + '-' + String(++n).padStart(7, '0')}); } catch (e) { if (!e.code || /^JOURNAL_/.test(e.code)) throw e; return null; } };
if (journal.count === 0) {
  seedSandbox(market, {level: 'demo', fixtures: loadNaftFixtures()});
  const refs = ['A', 'B', 'C'].map(x => ex('u-coop-admin', 'REGISTER_PRODUCER', {display_name: '合成 生産者 ' + x, account_tenant: 'T-PRD-' + x}).producer.producer_ref);
  const pol = ex('u-coop-admin', 'CREATE_DISTRIBUTION_POLICY', {asset_ids: ['AST-000001'], deductions: {mrv_cost_bps: 300, coop_fee_bps: 200, holdback_bps: 500},
    shares: [{producer_ref: refs[0], bps: 5000}, {producer_ref: refs[1], bps: 3000}, {producer_ref: refs[2], bps: 2000}], hold_period_days: 0, value_date_rule: 'T0', payout_rails: {'SIM-JPYC': 'SIM-JPYC'}}).policy;
  ex('u-coop-approver', 'APPROVE_DISTRIBUTION_POLICY', {policy_id: pol.policy_id, reason: 'Synthetic approval for the crash test.'});
  ex('u-seller-farm', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2100', quantity: '60'});
}
process.stdout.write('ready\n');
let i = 0;
(function loop() {
  i++;
  ex(i % 2 ? 'u-buyer-food' : 'u-buyer-trade', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-JPYC', price: '2100', quantity: '1'});
  if (i % 2 === 0) ex('u-coop-admin', 'PREPARE_PAYOUTS', {});
  if (i % 3 === 0) ex('u-coop-admin', 'EXECUTE_DUE_PAYOUTS', {});
  if (i % 7 === 0) ex('u-admin', 'SET_PAYOUT_FAILURE', {rail: 'SIM-JPYC', count: 1});
  if (i % 4 === 0) ex('u-seller-farm', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-JPYC', price: '2100', quantity: '1'});
  process.stdout.write('op ' + i + '\n');
  setImmediate(loop);
})();
