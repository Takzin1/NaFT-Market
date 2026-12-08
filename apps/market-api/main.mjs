#!/usr/bin/env node
/**
 * Start the NaFT Market sandbox: node apps/market-api/main.mjs [--port 8790] [--data-dir .nftm-data] [--seed demo|base|institutional|none] [--memory]
 *
 * Binds to 127.0.0.1 only. State is the append-only journal in --data-dir (replayed on
 * start); --memory keeps everything in memory. The internal-event HMAC secret is generated
 * on first start and stored in the data directory with mode 0600; it is never committed.
 */
import {existsSync, readFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {FileJournal, MemoryJournal, writeSecretFile} from '../../packages/market-core/journal.mjs';
import {FileSnapshotStore} from '../../packages/market-core/snapshot.mjs';
import {createMarketApp} from './server.mjs';
import {TENANTS, seedSandbox, loadNaftFixtures, loadResearchSummary, seedInstitutionalSandbox} from './sandbox-config.mjs';

const args = process.argv.slice(2), opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const port = Number(opt('--port', '8790')), seed = opt('--seed', 'demo'), memory = args.includes('--memory'), dataDir = opt('--data-dir', '.nftm-data');
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('INVALID_PORT');
if (!['demo', 'base', 'institutional', 'none'].includes(seed)) throw new Error('INVALID_SEED_LEVEL');

let secret;
if (memory) secret = randomBytes(32).toString('hex');
else {
  mkdirSync(dataDir, {recursive: true});
  const secretPath = join(dataDir, 'internal-event-secret');
  if (!existsSync(secretPath)) writeSecretFile(secretPath, randomBytes(32).toString('hex'));
  secret = readFileSync(secretPath, 'utf8').trim();
}
let journal, market;
const fixtures = loadNaftFixtures();
try {
  journal = memory ? new MemoryJournal() : new FileJournal(dataDir);
  // Starts from the newest snapshot bound to a journaled checkpoint, else replays the whole journal.
  market = new MarketService({tenants: TENANTS, journal, config: {institutional: true}, snapshots: memory ? null : new FileSnapshotStore(join(dataDir, 'snapshots'))});
} catch (error) {
  // Fail closed: a broken chain, a corrupt line or a live lock holder stops the start; nothing is repaired silently.
  console.error('NaFT Market did not start: ' + (error.code || error.message) + (error.detail ? ' ' + JSON.stringify(error.detail) : ''));
  if (journal) journal.close();
  process.exit(1);
}
const recovery = journal.status().recovery;
if (recovery && recovery.stale_lock) console.log('Recovered a stale journal lock left by pid ' + recovery.stale_lock.pid + ' (kept as ' + recovery.stale_lock.moved_to + ').');
if (recovery && recovery.torn_tail) console.log('Quarantined a torn final journal line (' + recovery.torn_tail.bytes + ' bytes, never acknowledged) to ' + recovery.torn_tail.quarantined_to + '.');
if (market.recovery.mode !== 'EMPTY') console.log('Recovery: ' + market.recovery.mode + (market.recovery.snapshot ? ' from ' + market.recovery.snapshot : '') + ', ' + market.recovery.replayed + ' commands replayed'
  + (market.recovery.refused.length ? ', refused snapshots: ' + market.recovery.refused.map(r => r.snapshot + ' ' + r.code).join(', ') : '') + '.');
if (journal.count === 0 && seed !== 'none') {
  const approvalCounts = seed === 'institutional' ? {'T-FOOD': 1} : {};
  await seedInstitutionalSandbox(market, {approvalCounts});
  seedSandbox(market, {level: seed === 'institutional' ? 'demo' : seed, fixtures});
}
const app = createMarketApp({market, bundle: fixtures.bundle, nodeDelta: fixtures.nodeDelta, research: loadResearchSummary(), internalSecret: secret});
app.server.listen(port, '127.0.0.1', () => {
  console.log(`NaFT Market research sandbox: http://127.0.0.1:${app.server.address().port}/  (journal: ${memory ? 'memory' : join(dataDir, 'journal.jsonl')}, ${journal.count} commands)`);
  console.log('Synthetic assets and simulated SIM-USDC / SIM-JPYC only. No real value, no certified credits, no chain transactions.');
});
const stop = () => {
  app.server.close();
  // A clean stop records a checkpoint so the next start replays only what comes after it.
  if (!memory && journal.status().writable) { try { console.log('Checkpoint ' + market.checkpoint().snapshot + ' written.'); } catch (error) { console.error('Checkpoint skipped: ' + (error.code || error.message)); } }
  journal.close(); process.exit(0);
};
process.on('SIGINT', stop); process.on('SIGTERM', stop);
