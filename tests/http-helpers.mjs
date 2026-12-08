// HTTP test harness: an in-process market behind the real HTTP server on an ephemeral port. Not a test file.
import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {MarketService} from '../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../packages/market-core/journal.mjs';
import {createMarketApp} from '../apps/market-api/server.mjs';
import {TENANTS, seedInstitutionalSandbox, seedSandbox, loadNaftFixtures, loadResearchSummary} from '../apps/market-api/sandbox-config.mjs';
import {signEvent} from '../packages/risk-engine/risk.mjs';

export const fixtures = loadNaftFixtures();
let keyN = 0;
export async function startApp({rateLimit = {capacity: 100000, refill_per_sec: 100000}, sessionTtlMs, clock, maxBodyBytes, evidenceSigner = null, institutional = false, approvalCounts} = {}) {
  const market = new MarketService({tenants: TENANTS, journal: new MemoryJournal(), clock, config: {institutional}});
  if (institutional) await seedInstitutionalSandbox(market, {approvalCounts});
  seedSandbox(market, {level: 'demo', fixtures});
  const secret = randomBytes(32).toString('hex');
  const app = createMarketApp({market, bundle: fixtures.bundle, nodeDelta: fixtures.nodeDelta, research: loadResearchSummary(), evidenceSigner, internalSecret: secret, rateLimit, sessionTtlMs, clock, maxBodyBytes});
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  function req(method, path, body, {token, headers = {}, key = method === 'POST' ? 'http-key-' + String(++keyN).padStart(8, '0') : undefined, raw} = {}) {
    return new Promise((resolve, reject) => {
      const text = raw !== undefined ? raw : body === undefined ? null : JSON.stringify(body);
      const h = Object.assign({host: '127.0.0.1:' + port}, text !== null ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(text)} : {},
        token ? {authorization: 'Bearer ' + token} : {}, key ? {'idempotency-key': key} : {}, headers);
      for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
      const r = http.request({host: '127.0.0.1', port, method, path, headers: h}, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => { const s = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(s); } catch {} resolve({status: res.statusCode, headers: res.headers, json, text: s}); });
      });
      r.on('error', reject);
      if (text !== null) r.write(text);
      r.end();
    });
  }
  const login = async userId => (await req('POST', '/api/v1/session/demo-login', {user_id: userId}, {key: null})).json.token;
  const signed = (body, ts = Date.now()) => ({'x-nftm-timestamp': String(ts), 'x-nftm-signature': signEvent(secret, ts, body)});
  const close = () => new Promise(r => app.server.close(r));
  return {app, market, port, req, login, signed, close, secret};
}
