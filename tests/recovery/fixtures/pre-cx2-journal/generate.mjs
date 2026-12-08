// How this fixture was produced (kept for the record; it is not run by the test suite).
// It ran from the repository root of commit 324482b, the version before the Carbon Exchange Phase II
// state parts existed:  node generate.mjs <out-dir>
// journal.jsonl and the newest snapshot were then copied here unchanged. The lock file was not kept.
import {rmSync, mkdirSync} from 'node:fs';
import {MarketService} from './packages/market-core/market-service.mjs';
import {FileJournal} from './packages/market-core/journal.mjs';
import {FileSnapshotStore} from './packages/market-core/snapshot.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, actorOf, RELAY_ACTOR} from './apps/market-api/sandbox-config.mjs';
import {toNodeDeltaEvent} from './adapters/naft-core/node-delta.mjs';
const out = process.argv[2];
rmSync(out, {recursive: true, force: true}); mkdirSync(out, {recursive: true});
const fixtures = loadNaftFixtures(), clock = {now: Date.parse('2026-12-01T01:00:00Z')};
let n = 0; const key = p => p + '-' + String(++n).padStart(8, '0');
const m = new MarketService({tenants: TENANTS, journal: new FileJournal(out), clock: () => clock.now, snapshots: new FileSnapshotStore(out + '/snapshots')});
seedSandbox(m, {level: 'demo', fixtures, keyPrefix: 'oldseed'});
const ex = (u, type, payload) => m.execute(actorOf(u), {type, payload, idempotency_key: key(type.toLowerCase())});
clock.now += 1000;
ex('u-buyer-food', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'BUY', currency: 'SIM-USDC', price: '14.2', quantity: '10'});
m.checkpoint();
clock.now += 1000;
m.execute(RELAY_ACTOR, {type: 'INGEST_NODE_DELTA_EVENT', payload: {body: toNodeDeltaEvent(fixtures.nodeDelta.scenarios.find(s => s.scenario_id === 'S02-metadata'), {sequence: 1})}, idempotency_key: key('relay')});
ex('u-buyer-trade', 'PLACE_ORDER', {asset_id: 'AST-000003', side: 'BUY', currency: 'SIM-JPYC', price: '2800', quantity: '1.5'});
ex('u-buyer-food', 'RETIRE', {asset_id: 'AST-000001', quantity: '2', beneficiary_note: 'Synthetic beneficiary'});
m.checkpoint();
clock.now += 1000;
ex('u-seller-farm', 'PLACE_ORDER', {asset_id: 'AST-000001', side: 'SELL', currency: 'SIM-USDC', price: '15', quantity: '5'});
console.log(JSON.stringify({records: m.journal.count, inv: m.invariants().ok}));
