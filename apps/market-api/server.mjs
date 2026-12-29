/**
 * NaFT Market HTTP API and static web host (node:http, no dependencies).
 *
 * Controls: loopback bind and Host check, sandbox session tokens (memory only), RBAC in the
 * service, tenant scoping in every query, Idempotency-Key on every mutation, same-origin
 * check on mutations (no cookies are used, so there is no ambient credential for CSRF),
 * token-bucket rate limiting, body size limit, strict CSP and security headers, generic 500s.
 * The internal impact-event endpoint accepts only HMAC-signed calls from loopback and
 * never a user token.
 */
import http from 'node:http';
import {createHmac, randomBytes, generateKeyPairSync} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import {join, extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ROUTES, buildOpenApi} from './routes.mjs';
import {USERS, RELAY_ACTOR, loadCarbonActivities} from './sandbox-config.mjs';
import {simulate, evidenceQualityExperiment, SIMULATION_BOUNDARY} from '../../packages/market-simulation/simulation.mjs';
import {buildScenarios} from '../../packages/buyer-decision/scenarios.mjs';
import {RIGHTS_STATES, TERMINAL_STATES, REGISTRY_STATES, TRANSITIONS, CONDITIONS, DISPUTE_CODES, RIGHTS_BOUNDARY} from '../../packages/rights-engine/rights-model.mjs';
import {MarketError, fail, ensure} from '../../packages/shared/errors.mjs';
import {sha256Hex, hashObject} from '../../packages/shared/canonical.mjs';
import {createMockProviders, MOCK_PROVIDER_ID, verifyWithDeadline} from '../../adapters/verification/mock-providers.mjs';
import {BASE_POLICY} from '../../packages/participant-trust-engine/policy.mjs';
import {commandSchema} from '../../packages/market-core/market-service.mjs';
import {validate} from '../../packages/shared/schema.mjs';
import {signBody, SIGNATURE_BOUNDARY} from '../../packages/evidence-gateway/signed-transport.mjs';
import {verifyEventSignature, signEvent} from '../../packages/risk-engine/risk.mjs';
import {toImpactEvent} from '../../adapters/naft-core/evidence-bundle.mjs';
import {toNodeDeltaEvent} from '../../adapters/naft-core/node-delta.mjs';
import {mockRetirementDecision} from '../../adapters/registry/synthetic-registry.mjs';
import {RAILS, DEFAULT_RAIL, RAIL_ERROR_CLASSES} from '../../adapters/settlement-rails/rails.mjs';
import {DEFAULT_CALENDAR, calendarView, localParts} from '../../packages/settlement-engine/business-calendar.mjs';
import {SETTLEMENT_NOTICE_SOURCE, DVP_BOUNDARY} from '../../packages/market-core/settlement-service.mjs';
import {signSettlementBundle, keyIdOf, publicKeyOf, BUNDLE_BOUNDARY} from '../../packages/settlement-engine/evidence-bundle.mjs';
import {signCreditPackage, CREDIT_PACKAGE_BOUNDARY} from '../../packages/buyer-verification/credit-package.mjs';
import {createMockProviderSet, createMockWalletProvider, createRefusingCustodyProvider, createMockFiatProvider, SETTLEMENT_UNIT_CANDIDATES} from '../../adapters/settlement-providers/mock-providers.mjs';
import {PROVIDER_INTERFACES, INTEGRATION_STATES} from '../../adapters/settlement-providers/interfaces.mjs';
import {createSettlementRelay} from '../../adapters/settlement-providers/relay.mjs';
import {createMockCreditRegistry, createManualRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';

const WEB_DIR = fileURLToPath(new URL('../market-web/', import.meta.url));
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml'};
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
};
const SANDBOX_HEADER = {'x-nftm-sandbox': 'research-sandbox; synthetic-assets; simulated-settlement; no-real-value'};

export const verificationSigningKey = secret => createHmac('sha256', secret).update('naft:mock-verification:v1').digest('hex');
/** Phase IV: settlement provider notices use their own HMAC key, derived like the verification key, so neither can sign for the other. */
export const settlementNoticeKey = secret => createHmac('sha256', secret).update('naft:settlement-notice:v1').digest('hex');
const SETTLEMENT_SOURCE_ACTOR = Object.freeze({user_id: SETTLEMENT_NOTICE_SOURCE, tenant_id: 'INTERNAL', roles: Object.freeze(['INTERNAL_EVENT_SOURCE'])});

export function createMarketApp({market, bundle, nodeDelta = null, research = null, evidenceSigner = null, internalSecret, clock = () => Date.now(), rateLimit = {capacity: 120, refill_per_sec: 40}, sessionTtlMs = 8 * 3600 * 1000, maxBodyBytes = 4 * 1024 * 1024, verificationProviders = createMockProviders(), verificationTimeoutMs = 1000, settlementProviders = createMockProviderSet(), settlementSigner = null, packageSigner = null} = {}) {
  ensure(typeof internalSecret === 'string' && internalSecret.length >= 32, 'INTERNAL_EVENT_SECRET_NOT_CONFIGURED', 500);
  const verificationSecret = verificationSigningKey(internalSecret), settlementSecret = settlementNoticeKey(internalSecret);
  // Ed25519 key for settlement evidence bundles: generated in memory for this process unless the caller passes one. Never written to disk.
  const bundleKey = settlementSigner ? settlementSigner.privateKey : generateKeyPairSync('ed25519').privateKey;
  const bundlePublicKey = publicKeyOf(bundleKey), bundleKeyId = keyIdOf(bundlePublicKey);
  // A separate Ed25519 key for credit verification packages, also generated in memory unless passed in. Never written to disk.
  const packageKey = packageSigner ? packageSigner.privateKey : generateKeyPairSync('ed25519').privateKey;
  const packagePublicKey = publicKeyOf(packageKey), packageKeyId = keyIdOf(packagePublicKey);
  let carbonFixtures = null;
  const carbonActivities = () => (carbonFixtures ??= loadCarbonActivities());
  let buyerScenarios = null;
  const supportProviders = {wallet: createMockWalletProvider(), custody: createRefusingCustodyProvider(), fiat: createMockFiatProvider()};
  const sessions = new Map(), buckets = new Map(), openapi = buildOpenApi();
  const staticFiles = new Map(readdirSync(WEB_DIR).filter(f => MIME[extname(f)]).map(f => ['/' + f, join(WEB_DIR, f)]));
  staticFiles.set('/', join(WEB_DIR, 'index.html'));
  const compiled = ROUTES.map(r => ({route: r, re: new RegExp('^' + r.path.replace(/:([a-z_]+)/g, '([A-Za-z0-9-]{1,80})') + '$')}));
  const bundleEnvelopes = new Map(bundle ? bundle.packages.concat(bundle.successors).map(p => [p.envelope.package_hash, p]) : []);
  if (nodeDelta) for (const p of nodeDelta.packages.concat(nodeDelta.successors)) if (!bundleEnvelopes.has(p.envelope.package_hash)) bundleEnvelopes.set(p.envelope.package_hash, p);

  function send(res, status, body, extra = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, Object.assign({'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store'}, SECURITY_HEADERS, SANDBOX_HEADER, extra));
    res.end(text);
  }
  function sendError(res, error) {
    if (error instanceof MarketError) return send(res, error.status || 422, {error: {code: error.code, detail: error.detail === undefined ? null : error.detail}});
    return send(res, 500, {error: {code: 'INTERNAL_ERROR', detail: null}});
  }
  let lastPrune = 0;
  function prune(now) {
    if (now - lastPrune < 1000) return;
    lastPrune = now;
    // Bounded memory: drop expired sessions and idle buckets (a full bucket carries no state).
    if (sessions.size > 5000) for (const [t, s] of sessions) if (s.expires_at < now) sessions.delete(t);
    if (buckets.size > 10000) for (const [k, b] of buckets) if (now - b.at > 60000) buckets.delete(k);
  }
  function limited(key) {
    const now = clock();
    prune(now);
    const b = buckets.get(key) || {tokens: rateLimit.capacity, at: now};
    b.tokens = Math.min(rateLimit.capacity, b.tokens + (now - b.at) / 1000 * rateLimit.refill_per_sec); b.at = now;
    if (b.tokens < 1) { buckets.set(key, b); return true; }
    b.tokens -= 1; buckets.set(key, b); return false;
  }
  function authenticate(req) {
    const h = String(req.headers.authorization || ''), m = /^Bearer ([0-9a-f]{64})$/.exec(h);
    if (!m) return null;
    const s = sessions.get(m[1]);
    if (!s || s.expires_at < clock()) { if (s) sessions.delete(m[1]); return null; }
    const u = USERS.find(x => x.user_id === s.user_id);
    return u ? {token: m[1], actor: {user_id: u.user_id, tenant_id: u.tenant_id, roles: u.roles.slice()}, user: u} : null;
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0, chunks = [], tooLarge = false;
      req.on('data', c => { size += c.length; if (size > maxBodyBytes) { tooLarge = true; chunks = []; } else if (!tooLarge) chunks.push(c); });
      req.on('end', () => {
        if (tooLarge) return reject(new MarketError('BODY_TOO_LARGE', 413));
        if (!size) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new MarketError('INVALID_JSON', 400)); }
      });
      req.on('error', reject);
    });
  }
  function isLoopback(req) { return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress); }

  /** Shared by the HTTP internal endpoint and the admin relay: same verification either way. */
  function ingestSigned({timestamp_ms, signature, body}, command = 'INGEST_IMPACT_EVENT') {
    if (command === 'INGEST_SETTLEMENT_NOTICE') {
      verifyEventSignature(settlementSecret, {timestamp_ms, signature, body}, clock());
      validate(commandSchema(command).properties.body, body, 'body');
      // The key is derived from the whole notice: an identical redelivery returns the first result, and a different notice that
      // reuses a notice_id reaches the command, which records the conflict instead of dropping it.
      return market.execute(SETTLEMENT_SOURCE_ACTOR, {type: command, payload: {body}, idempotency_key: 'stn-' + hashObject(body).slice(0, 40)});
    }
    const verification = command === 'INGEST_VERIFICATION_EVENT';
    verifyEventSignature(verification ? verificationSecret : internalSecret, {timestamp_ms, signature, body}, clock());
    ensure(body && typeof body.event_id === 'string', 'INVALID_INPUT:event.event_id:REQUIRED', 400);
    if (command === 'INGEST_CREDIT_REGISTRY_EVENT') {
      validate(commandSchema(command).properties.body, body, 'body');
      // An answer that was not applied (for a disputed credit) is evaluated again once the credit changed: the key includes its revision.
      const revision = market.s.credits.get(body.credit_id)?.revision ?? 0;
      return market.execute(RELAY_ACTOR, {type: command, payload: {body}, idempotency_key: 'crg-' + hashObject([body, revision]).slice(0, 40)});
    }
    const prefix = {INGEST_IMPACT_EVENT: 'evt-', INGEST_NODE_DELTA_EVENT: 'nde-', INGEST_REGISTRY_EVENT: 'reg-', INGEST_VERIFICATION_EVENT: 'ver-'}[command];
    ensure(prefix, 'UNKNOWN_INTERNAL_COMMAND', 500);
    if (verification) validate(commandSchema(command).properties.body, body, 'body');
    const actor = verification ? {...RELAY_ACTOR, user_id: 'internal:verification-mock'} : RELAY_ACTOR;
    return market.execute(actor, {type: command, payload: {body}, idempotency_key: prefix + sha256Hex(body.event_id).slice(0, 40)});
  }
  function nextSequence() {
    const src = market.s.sources.get('naft-core:Takzin1/NaFT');
    return src ? Math.max(src.next_expected, ...src.received.map(x => x + 1)) : 1;
  }
  /** P83: relay one node-level scenario through the same signed internal path. */
  function relayNodeDelta(scenarioId, requestedBy) {
    ensure(nodeDelta, 'NO_NODE_DELTA_BUNDLE_LOADED', 409);
    const sc = nodeDelta.scenarios.find(x => x.scenario_id === scenarioId);
    ensure(sc, 'BUNDLE_SCENARIO_NOT_FOUND', 404);
    ensure(!market.s.events.has(sc.event.event_id), 'EVENT_ALREADY_RELAYED', 409);
    const body = toNodeDeltaEvent(sc, {sequence: nextSequence()});
    body.reason = (body.reason + ' (relayed by ' + requestedBy + ')').slice(0, 300);
    const ts = clock();
    // Optional Ed25519 signature by an in-memory research key (the private key is never stored).
    if (evidenceSigner) body.evidence_signature = signBody(body, {privateKey: evidenceSigner.privateKey, signedAtMs: ts});
    return ingestSigned({timestamp_ms: ts, signature: signEvent(internalSecret, ts, body), body}, 'INGEST_NODE_DELTA_EVENT');
  }
  function relayBundleEvent(eventId, requestedBy) {
    ensure(bundle, 'NO_NAFT_BUNDLE_LOADED', 409);
    const e = bundle.impact_events.find(x => x.event_id === eventId);
    ensure(e, 'BUNDLE_EVENT_NOT_FOUND', 404);
    const body = toImpactEvent(e, {source_commit: bundle.source_commit, sequence: nextSequence()});
    ensure(!market.s.events.has(body.event_id), 'EVENT_ALREADY_RELAYED', 409);
    body.reason = (body.reason + ' (relayed by ' + requestedBy + ')').slice(0, 300);
    const ts = clock();
    return ingestSigned({timestamp_ms: ts, signature: signEvent(internalSecret, ts, body), body});
  }

  const relay = createSettlementRelay({market, providers: settlementProviders, ingest: body => {
    const ts = clock();
    return ingestSigned({timestamp_ms: ts, signature: signEvent(settlementSecret, ts, body), body}, 'INGEST_SETTLEMENT_NOTICE');
  }});
  /** Outbox delivery after an execution commits and on every maintenance tick; a delivery failure never changes the committed state. */
  function deliverInstructions() {
    try { return relay.deliverPending(); } catch (error) { console.error('Settlement instruction delivery failed:', error.code ?? error.message); return []; }
  }
  const providerView = () => ({providers: Object.entries(settlementProviders).map(([method, p]) => ({method, ...p.descriptor})),
    support: Object.values(supportProviders).map(p => p.descriptor), interfaces: PROVIDER_INTERFACES, integration_states: INTEGRATION_STATES, candidates: SETTLEMENT_UNIT_CANDIDATES,
    evidence_signing_key: {alg: 'Ed25519', key_id: bundleKeyId, public_key: bundlePublicKey, note: 'Generated in memory for this process. Pin it through a channel you trust before verifying bundles; a key read from the same response proves nothing by itself.'},
    boundary: DVP_BOUNDARY});

  // Synthetic credit registries: the mock answers through the signed internal path; the manual one only lists tasks.
  const mockCreditRegistry = createMockCreditRegistry(), manualCreditRegistry = createManualRegistry();
  const creditRelay = createCreditRegistryRelay({market, adapters: [mockCreditRegistry, manualCreditRegistry], ingest: event => {
    const ts = clock();
    return ingestSigned({timestamp_ms: ts, signature: signEvent(internalSecret, ts, event), body: event}, 'INGEST_CREDIT_REGISTRY_EVENT');
  }});
  const HANDLERS = {
    'GET /api/v1/rights/model': () => market.rightsModel(),
    'GET /api/v1/market/credits': () => ({credits: market.credits(null)}),
    'GET /api/v1/credits': ctx => ({credits: market.credits(ctx.auth.actor)}),
    'GET /api/v1/credits/:id': ctx => ({credit: market.credit(ctx.rawParam, ctx.auth.actor)}),
    'GET /api/v1/credits/:id/verification-package': ctx => ({package: signCreditPackage(market.creditVerificationPackage(ctx.rawParam, ctx.auth.actor, {createdAtMs: clock()}), {privateKey: packageKey, signedAtMs: clock()}),
      verify_with: 'node tools/credit-verifier/verify-credit-package.mjs <package.json> --trusted-keys <keys.json>', boundary: CREDIT_PACKAGE_BOUNDARY}),
    'GET /api/v1/credit-package-keys': () => ({keys: {[packageKeyId]: packagePublicKey}, generated: packageSigner ? 'PASSED_IN' : 'IN_MEMORY_AT_START',
      note: 'Put the key in your own trusted-keys file only after confirming it by a separate channel. A key served over the same connection as a package does not prove who signed it.', boundary: CREDIT_PACKAGE_BOUNDARY}),
    'GET /api/v1/credits/:id/assurance': ctx => market.creditAssurance(ctx.rawParam, ctx.auth.actor),
    'GET /api/v1/credits/:id/methodology-impact': ctx => market.creditMethodologyImpact(ctx.rawParam, ctx.auth.actor),
    'GET /api/v1/credits/:id/valuation': ctx => market.creditValuation(ctx.rawParam, ctx.auth.actor, {currency: ctx.query.get('currency') === 'USD' ? 'USD' : 'JPY'}),
    'GET /api/v1/rights-model': () => ({states: RIGHTS_STATES, terminal_states: TERMINAL_STATES, registry_states: REGISTRY_STATES, transitions: TRANSITIONS, conditions: CONDITIONS,
      dispute_codes: DISPUTE_CODES, boundary: RIGHTS_BOUNDARY}),
    'GET /api/v1/methodologies': () => ({methodologies: market.methodologyRegistry().list(),
      note: 'Research methodology packs. A pack is not an official methodology unless its provenance is PUBLIC_METHODOLOGY, and then only for SOURCE_VERIFIED parameters.'}),
    'GET /api/v1/methodologies/:id': ctx => market.methodologyVersions(ctx.rawParam),
    'GET /api/v1/sandbox/carbon-activities': () => ({activities: carbonActivities(), note: 'Synthetic engineering records. Not a real farm, field, plant, stand or measurement.'}),
    'GET /api/v1/research/market-simulation': ctx => {
      // Bounded public computation: a few small integers from the query, one lot, at most 2000 ticks (5 runs per quality when comparing).
      const int = (name, lo, hi, dflt) => { const raw = ctx.query.get(name); if (raw === null || raw === '') return dflt;
        ensure(/^[0-9]{1,7}$/.test(raw) && Number(raw) >= lo && Number(raw) <= hi, 'SIMULATION_QUERY_INVALID:' + name, 400); return Number(raw); };
      const seed = int('seed', 1, 1000000, 1), ticks = int('ticks', 10, 2000, 500), quality = int('quality', 0, 100, 90);
      const qualityRule = {discount_bps_per_point: int('discount_bps_per_point', 0, 200, 20), min_quality: (q => ({min: q, max: q}))(int('min_quality', 0, 100, 0))};
      // The comparison runs 15 simulations; it is capped at 500 ticks so one public call stays short on the event loop.
      // The cap is checked before any simulation runs, so a refused call costs no simulation.
      ensure(ctx.query.get('compare') !== '1' || ticks <= 500, 'SIMULATION_QUERY_INVALID:ticks', 400);
      const result = simulate({seed, ticks, lots: [{lot_id: 'LOT-A', evidence_quality: quality, supply_units: 2000}], quality: qualityRule});
      const compare = ctx.query.get('compare') === '1' ? evidenceQualityExperiment({base: {ticks, quality: qualityRule}, qualities: [40, 70, 95], seeds: [0, 1, 2, 3, 4].map(i => seed + i)}) : null;
      return {simulation: result, compare, boundary: SIMULATION_BOUNDARY};
    },
    'GET /api/v1/credit-registry': () => market.creditRegistryOverview(),
    'GET /api/v2/credit-registry/finding-fingerprints': ctx => market.findingFingerprints({registry_id: ctx.query.get('registry_id') || undefined}),
    'POST /api/v1/admin/credit-registry/mock-step': (ctx, body) => {
      if (body.scenario) mockCreditRegistry.setScenario(body.scenario.request_id, body.scenario.value);
      return {result: creditRelay.step(), registry: 'NFTM-MOCK-CREDIT-REGISTRY'};
    },
    'POST /api/v1/admin/credit-registry/reconcile-mock': ctx => {
      const statement = mockCreditRegistry.statement(clock());
      const payload = {registry_id: statement.registry_id, statement};
      return {result: market.execute(ctx.auth.actor, {type: 'RECONCILE_CREDIT_REGISTRY', payload, idempotency_key: 'crc-' + hashObject(payload).slice(0, 40)}), statement: 'MOCK'};
    },
    'GET /api/v1/dvp-settlements': ctx => ({settlements: market.dvpList(ctx.auth.actor), overview: market.dvpOverview(ctx.auth.actor)}),
    'GET /api/v1/dvp-wallet': ctx => ({wallet: market.dvpWallet(ctx.auth.actor)}),
    'GET /api/v1/dvp-settlements/:id': ctx => ({settlement: market.dvpView(market.dvpOr404(ctx.rawParam, ctx.auth.actor))}),
    'GET /api/v1/dvp-settlements/:id/reverification': ctx => ({reverification: market.dvpReverification(ctx.rawParam, ctx.auth.actor)}),
    'GET /api/v1/dvp-settlements/:id/evidence': ctx => ({bundle: signSettlementBundle(market.dvpEvidenceBody(ctx.rawParam, ctx.auth.actor), {privateKey: bundleKey, signedAtMs: clock()}),
      verify_with: 'node scripts/settlement/verify-settlement-bundle.mjs <bundle.json> --trusted-keys <keys.json> [--journal <journal.jsonl>]', boundary: BUNDLE_BOUNDARY}),
    'GET /api/v1/reconciliation': () => market.reconciliationView(),
    'GET /api/v1/settlement/providers': () => providerView(),
    'POST /api/v1/admin/settlement/mock-provider-step': (ctx, body) => ({result: relay.step(body.dvp_id, body.scenario), provider: 'MOCK'}),
    'POST /api/v1/admin/settlement/reconcile-mock': (ctx, body) => {
      const payload = relay.statements(body.method, clock());
      return {result: market.execute(ctx.auth.actor, {type: 'RUN_SETTLEMENT_RECONCILIATION', payload, idempotency_key: 'rcn-' + hashObject(payload).slice(0, 40)}), statements: 'MOCK'};
    },
    'GET /api/v1/sandbox/personas': () => ({personas: USERS.map(u => ({user_id: u.user_id, display_name: u.display_name, tenant_id: u.tenant_id, roles: u.roles})), note: 'Sandbox personas without passwords. Not an authentication system.'}),
    'POST /api/v1/session/demo-login': (ctx, body) => {
      const u = USERS.find(x => x.user_id === body.user_id);
      if (!u) fail('UNKNOWN_SANDBOX_PERSONA', 404);
      const token = randomBytes(32).toString('hex'), expires = clock() + sessionTtlMs;
      sessions.set(token, {user_id: u.user_id, expires_at: expires});
      return {token, expires_at: new Date(expires).toISOString(), user: {user_id: u.user_id, display_name: u.display_name, tenant_id: u.tenant_id, roles: u.roles}};
    },
    'POST /api/v1/session/logout': ctx => { sessions.delete(ctx.auth.token); return {ok: true}; },
    'GET /api/v1/session/me': ctx => ({user: {user_id: ctx.auth.user.user_id, display_name: ctx.auth.user.display_name, tenant_id: ctx.auth.user.tenant_id, roles: ctx.auth.user.roles}}),
    'GET /api/v1/market/status': () => market.marketStatus(),
    'GET /api/v1/market/assets': ctx => ({assets: market.listAssets({category: ctx.query.get('category') || undefined, status: ctx.query.get('status') || undefined, q: (ctx.query.get('q') || '').slice(0, 80) || undefined})}),
    'GET /api/v1/market/assets/:id': ctx => ({asset: market.getAsset(ctx.params[0])}),
    'GET /api/v1/market/assets/:id/profile': ctx => ({profile: market.assetProfileOf(ctx.params[0])}),
    'GET /api/v1/market/listings': ctx => ({listings: market.listListings({asset_id: ctx.query.get('asset_id') || undefined}), note: 'Sandbox listings of synthetic assets; not offers of certified credits.'}),
    'GET /api/v1/rfqs': ctx => ({rfqs: market.listRfqs(ctx.auth.actor)}),
    'GET /api/v1/retirement-requests': ctx => ({retirement_requests: market.listRetirementRequests(ctx.auth.actor)}),
    'GET /api/v1/institutional/directory': () => ({organizations: [...market.s.organizations.values()],
      participants: [...market.s.participants.values()]}),
    'GET /api/v1/institutional/me': ctx => market.institutionalView(ctx.auth.actor),
    'GET /api/v1/institutional/cases': () => ({cases: [...market.s.complianceCases.values()].reverse()}),
    'GET /api/v1/institutional/cases/:id': ctx => {
      const record = market.s.complianceCases.get(ctx.params[0]);
      ensure(record, 'CASE_NOT_FOUND', 404);
      return {case: record, risk: market.s.institutionalDecisions.get(record.risk_evaluation_ref) ?? null};
    },
    'GET /api/v1/institutional/approvals': ctx => ({approvals: market.institutionalApprovalQueue(ctx.auth.actor)}),
    'POST /api/v1/institutional/approvals/:id/execute': ctx => {
      const actor = ctx.auth.actor, command = market.institutionalApprovalCommand(actor, ctx.params[0]);
      return {result: market.execute(actor, command)};
    },
    'GET /api/v1/institutional/policies': () => ({activations: [...market.s.institutionalPolicyLog.values()], defaults: BASE_POLICY,
      active_policy_hash: market.activeInstitutionalPolicy(market.clock())?.policy_hash ?? null}),
    'POST /api/v1/institutional/participants/:id/mock-verification': async (ctx, body) => {
      const p = market.s.participants.get(ctx.params[0]);
      ensure(p && p.tenant_id !== ctx.auth.actor.tenant_id, 'PARTICIPANT_NOT_FOUND', 404);
      ensure(body.generation === p.generation, 'VERIFICATION_GENERATION_UNKNOWN', 409);
      const provider = verificationProviders[body.kind];
      ensure(provider, 'VERIFICATION_PROVIDER_NOT_CONFIGURED', 503);
      const event = await verifyWithDeadline(provider, {...body, participant_id: p.participant_id}, clock(), verificationTimeoutMs);
      ensure(event?.kind === body.kind && event.provider_id === MOCK_PROVIDER_ID && event.participant_id === p.participant_id
        && event.generation === body.generation && event.sequence === body.sequence, 'VERIFICATION_PROVIDER_RESPONSE_INVALID', 502);
      try { validate(commandSchema('INGEST_VERIFICATION_EVENT').properties.body, event, 'body'); }
      catch { fail('VERIFICATION_PROVIDER_RESPONSE_INVALID', 502); }
      ensure(sessions.get(ctx.auth.token)?.expires_at >= clock(), 'UNAUTHENTICATED', 401);
      const ts = clock();
      return {result: ingestSigned({timestamp_ms: ts, signature: signEvent(verificationSecret, ts, event), body: event}, 'INGEST_VERIFICATION_EVENT')};
    },
    'GET /api/v1/audit/export': () => market.auditExport(),
    'POST /api/v1/admin/registry/mock-retirement-decision': (ctx, body) => {
      const event = mockRetirementDecision(body.request_id, body.decision, body.reason), ts = clock();
      return {relayed: ingestSigned({timestamp_ms: ts, signature: signEvent(internalSecret, ts, event), body: event}, 'INGEST_REGISTRY_EVENT'), registry: 'SYNTHETIC_MOCK'};
    },
    'GET /api/v1/market/orderbook/:id': ctx => market.orderBook(ctx.params[0], ctx.query.get('currency') || 'SIM-USDC', ctx.auth ? ctx.auth.actor.tenant_id : null),
    'GET /api/v1/market/trades': ctx => ({trades: market.tradesList({asset_id: ctx.query.get('asset_id') || undefined, limit: Number.parseInt(ctx.query.get('limit') || '100', 10) || 100})}),
    'GET /api/v1/portfolio': ctx => market.portfolio(ctx.auth.actor),
    'GET /api/v1/wallet/balance': ctx => market.wallet(ctx.auth.actor),
    'GET /api/v1/settlements/:id': ctx => ({settlement: market.getSettlement(ctx.params[0], ctx.auth.actor)}),
    'GET /api/v1/evidence': ctx => ({evidence: market.listEvidence(ctx.auth.actor)}),
    'GET /api/v1/evidence/catalog': () => ({source_repository: bundle ? bundle.source_repository : null, source_commit: bundle ? bundle.source_commit : null,
      packages: [...bundleEnvelopes.values()].map(p => ({package_hash: p.envelope.package_hash, claim_id: p.claim_id, methodology_key: p.methodology_key, supersedes: p.supersedes || null,
        evaluation_status: p.envelope.document.evaluation.status, imported: market.s.evidence.has(p.envelope.package_hash)})),
      events: bundle ? bundle.impact_events.map(e => ({event_id: e.event_id, type: e.type, claims: e.claims.length, relayed: market.s.events.has('naft:' + bundle.source_commit.slice(0, 12) + ':' + e.event_id)})) : []}),
    'GET /api/v1/evidence/:id': ctx => { ensure(/^[0-9a-f]{64}$/.test(ctx.rawParam), 'INVALID_EVIDENCE_ID', 400); return {evidence: market.getEvidence(ctx.rawParam, ctx.auth.actor)}; },
    'GET /api/v1/risk/alerts': () => ({alerts: market.riskAlerts()}),
    'GET /api/v1/risk/reverifications': () => ({reverifications: market.reverifications()}),
    'GET /api/v1/risk/held-settlements': () => ({settlements: market.heldSettlements()}),
    'GET /api/v1/audit/events': ctx => ({verification: market.s.audit.verify(), events: market.s.audit.query({subject: ctx.query.get('subject') || undefined, action: ctx.query.get('action') || undefined,
      limit: Math.min(500, Number.parseInt(ctx.query.get('limit') || '200', 10) || 200)})}),
    'GET /api/v1/distribution/producers': ctx => ({producers: market.listProducers(ctx.auth.actor),
      coop: ctx.auth.actor.roles.includes('COOP_ADMIN') ? {tenant_id: ctx.auth.actor.tenant_id, display_name: (market.tenants.get(ctx.auth.actor.tenant_id) || {}).display_name || null} : null}),
    'GET /api/v1/distribution/producers/:id/statement': ctx => ({statement: market.statement(ctx.rawParam, ctx.auth.actor)}),
    'GET /api/v1/distribution/statements/me': ctx => ({statements: market.myStatements(ctx.auth.actor)}),
    'GET /api/v1/distribution/policies': ctx => ({policies: market.listPolicies(ctx.auth.actor)}),
    'GET /api/v1/distribution/runs': ctx => ({runs: market.listRuns(ctx.auth.actor)}),
    'GET /api/v1/distribution/runs/:id': ctx => ({run: market.getRun(ctx.rawParam, ctx.auth.actor)}),
    'GET /api/v1/distribution/adjustments': ctx => market.listAdjustments(ctx.auth.actor),
    'GET /api/v1/distribution/payouts': ctx => ({payouts: market.listPayouts(ctx.auth.actor)}),
    'GET /api/v1/distribution/schedule': ctx => market.payoutSchedule(ctx.auth.actor),
    'GET /api/v1/risk/frozen-allocations': () => ({assets: market.frozenAllocations()}),
    'GET /api/v1/risk/control-decisions': () => ({decisions: market.controlDecisions()}),
    'GET /api/v1/risk/control-decisions/:id': ctx => ({decision: market.controlDecision(ctx.rawParam)}),
    'GET /api/v1/risk/assets/:id/impact': ctx => ({impact: market.impactPreview(ctx.rawParam)}),
    'GET /api/v1/admin/naft/node-delta-scenarios': () => ({source_commit: nodeDelta ? nodeDelta.source_commit : null, ground_truth_definition: nodeDelta ? nodeDelta.ground_truth_definition : null,
      scenarios: nodeDelta ? nodeDelta.scenarios.map(s => ({scenario_id: s.scenario_id, family: s.family, description: s.description, event_type: s.event.type, relayed: market.s.events.has(s.event.event_id),
        node_level: s.event.analysis.claims.map(r => ({claim_id: r.claim_id, classification: r.classification})), claim_level: s.claim_level.rows, ground_truth: s.ground_truth.labels})) : []}),
    'POST /api/v1/admin/naft/relay-node-delta': (ctx, body) => ({result: relayNodeDelta(body.scenario_id, ctx.auth.actor.user_id)}),
    'GET /api/v1/admin/signing-keys': () => ({keys: market.signingKeys(), boundary: SIGNATURE_BOUNDARY}),
    'GET /api/v1/trust/key-history': () => market.keyHistory(),
    'GET /api/v1/trust/status': () => market.trustStatus(),
    'GET /api/v1/trust/checkpoints': () => market.checkpointStatements(),
    // Built once on first use from synthetic worlds of their own; the market of this server is not read or changed.
    'GET /api/v1/research/buyer-decision-scenarios': () => (buyerScenarios ??= buildScenarios().catch(error => { buyerScenarios = null; throw error; })),
    'GET /api/v1/research/continuum-summary': () => ({available: !!research, measured_only: true,
      boundary: 'Measured results of the P84 comparison on synthetic data. Not field efficacy, not production throughput, not used by the market.', summary: research}),
    'GET /api/v1/settlement/rails': () => ({rails: Object.values(RAILS), default_rail_by_currency: DEFAULT_RAIL, error_classes: RAIL_ERROR_CLASSES,
      note: 'All rails are simulations inside the internal ledger. No bank connection, no Zengin message, no chain, no wallet. Cutoff and value-date rules are research assumptions.'}),
    'GET /api/v1/settlement/calendar': ctx => calendarView(DEFAULT_CALENDAR, {from: /^\d{4}-\d{2}-\d{2}$/.test(ctx.query.get('from') || '') ? ctx.query.get('from') : localParts(DEFAULT_CALENDAR, clock()).date,
      days: Math.min(62, Number.parseInt(ctx.query.get('days') || '14', 10) || 14)}),
    'POST /api/v1/admin/naft/relay-event': (ctx, body) => ({result: relayBundleEvent(body.bundle_event_id, ctx.auth.actor.user_id)}),
    'GET /api/v1/admin/invariants': () => market.invariants(),
    'GET /api/v1/openapi.json': () => openapi,
    'GET /api/v1/health': () => { const j = market.journal.status(); return {status: j.writable ? 'ok' : 'degraded', writes: j.writable ? 'ACCEPTED' : 'STOPPED_JOURNAL_UNAVAILABLE', sandbox: true}; }
  };

  async function handle(req, res) {
    const port = req.socket.localPort, host = String(req.headers.host || '');
    if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) return send(res, 403, {error: {code: 'HOST_NOT_ALLOWED'}});
    const url = new URL(req.url, 'http://' + host), path = url.pathname;
    if (req.method === 'GET' && !path.startsWith('/api/')) {
      const file = staticFiles.get(path);
      if (!file) return send(res, 404, {error: {code: 'NOT_FOUND'}});
      const data = readFileSync(file);
      res.writeHead(200, Object.assign({'content-type': MIME[extname(file)], 'content-length': data.length, 'cache-control': 'no-cache'}, SECURITY_HEADERS, SANDBOX_HEADER));
      return res.end(data);
    }
    const match = compiled.find(c => c.route.method === req.method && c.re.test(path));
    if (!match) return send(res, compiled.some(c => c.re.test(path)) ? 405 : 404, {error: {code: compiled.some(c => c.re.test(path)) ? 'METHOD_NOT_ALLOWED' : 'ROUTE_NOT_FOUND'}});
    const r = match.route, params = match.re.exec(path).slice(1);
    let auth = authenticate(req);
    if (limited(auth ? 'tok:' + auth.token : 'ip:' + req.socket.remoteAddress)) return send(res, 429, {error: {code: 'RATE_LIMITED'}}, {'retry-after': '1'});
    try {
      if (r.auth === 'user' && !auth) fail('UNAUTHENTICATED', 401);
      if (r.roles && !r.roles.some(x => auth.actor.roles.includes(x))) fail('ROLE_BLOCKED', 403);
      let body = {};
      if (req.method === 'POST') {
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) fail('JSON_CONTENT_TYPE_REQUIRED', 415);
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== 'http://' + host) fail('CROSS_ORIGIN_MUTATION_REFUSED', 403);
        body = await readBody(req);
        if (r.auth === 'user') {
          auth = authenticate(req);
          if (!auth) fail('UNAUTHENTICATED', 401);
          if (r.roles && !r.roles.some(role => auth.actor.roles.includes(role))) fail('ROLE_BLOCKED', 403);
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) fail('JSON_OBJECT_BODY_REQUIRED', 400);
      }
      if (r.auth === 'internal') {
        if (req.headers.authorization) fail('USER_TOKENS_NOT_ACCEPTED_ON_INTERNAL_API', 403);
        if (!isLoopback(req)) fail('INTERNAL_API_LOOPBACK_ONLY', 403);
        const rawTs = String(req.headers['x-nftm-timestamp'] || ''), ts = /^[0-9]{1,15}$/.test(rawTs) ? Number(rawTs) : NaN;   // digits only: no '123abc' or '1e12'
        return send(res, 200, {result: ingestSigned({timestamp_ms: ts, signature: String(req.headers['x-nftm-signature'] || ''), body}, r.command)});
      }
      if (r.body) validate(r.body, body, 'body');
      const ctx = {auth, params, rawParam: params[0], query: url.searchParams};
      if (r.command) {
        const key = String(req.headers['idempotency-key'] || '');
        let payload = body;
        if (r.param) payload = Object.assign({}, body, {[r.param]: params[0]});
        if (r.command === 'IMPORT_EVIDENCE' && body.bundle_package_hash) {
          const p = bundleEnvelopes.get(body.bundle_package_hash);
          ensure(p, 'BUNDLE_PACKAGE_NOT_FOUND', 404);
          payload = {kind: 'NAFT_COMPILER_PACKAGE', envelope: p.envelope, source_repository: bundle.source_repository, source_commit: bundle.source_commit};
        }
        const result = market.execute(auth.actor, {type: r.command, payload, idempotency_key: key, approval_id: req.headers['x-naft-approval']});
        if (r.command === 'EXECUTE_DVP_SETTLEMENT') deliverInstructions();
        return send(res, 200, {result});
      }
      return send(res, 200, await HANDLERS[r.method + ' ' + r.path](ctx, body));
    } catch (error) { return sendError(res, error); }
  }
  const server = http.createServer((req, res) => { handle(req, res).catch(error => sendError(res, error)); });
  let maintenance;
  server.on('listening', () => {
    maintenance = setInterval(() => {
      if (market.journal.status().writable) {
        try { market.runMaintenance(); } catch (error) {
          console.error('Market maintenance failed:', error.code ?? error.message);
        }
        if (market.s.dvpSettlements.size) deliverInstructions();
      }
    }, 250);
    maintenance.unref();
  });
  server.on('close', () => clearInterval(maintenance));
  return {server, sessions, relayBundleEvent, relayNodeDelta, ingestSigned, settlementRelay: relay, settlementProviders, settlementSecret};
}
