// A sandbox market for the buyer decision scenarios (PROJECT VERITAS, Gate F). Everything is synthetic: the registry is
// the mock registry, the verification statement is a made-up text, and every channel name is a label chosen here.
// Every change goes through MarketService.execute. Credit commands run with fencing required (execution version 5).
//
// The signing keys are derived from public labels so that two runs give the same report. Anyone can recompute them:
// they protect nothing and must not be used outside these scenarios. No key is written to any output.
import {readFileSync} from 'node:fs';
import {createHash, createPrivateKey} from 'node:crypto';
import {MarketService} from '../market-core/market-service.mjs';
import {MemoryJournal} from '../market-core/journal.mjs';
import {createMockCreditRegistry, createCreditRegistryRelay} from '../../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, actorOf, seedInstitutionalSandbox, seedSandbox, loadNaftFixtures} from '../../apps/market-api/sandbox-config.mjs';
import {signCreditPackage} from '../buyer-verification/credit-package.mjs';
import {makeAnchor, issueCertificate, possessionProof, publicKeyOf, keyIdOf} from '../trust-infrastructure/trust-domains.mjs';

export const T0 = Date.parse('2026-11-30T00:00:00Z');
export const MOCK_REGISTRY = 'NFTM-MOCK-CREDIT-REGISTRY';
export const REASON = 'Synthetic sandbox decision recorded for a buyer decision scenario.';
export const STATEMENT_BYTES = Buffer.from('Synthetic verification statement for a research sandbox record. Not a real verification body, not a certification.\n');
export const ACTORS = Object.freeze({seller: actorOf('u-seller-farm'), buyer: actorOf('u-buyer-food'), buyer2: actorOf('u-buyer-trade'), risk: actorOf('u-risk'), admin: actorOf('u-admin')});
const ACTIVITIES = JSON.parse(readFileSync(new URL('../../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
export const DOCS = JSON.parse(readFileSync(new URL('../../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
let fixtures = null;

// PKCS#8 header of an Ed25519 private key; the 32 bytes after it are the seed.
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
/** A scenario key from a public label (see the note at the top). */
export const scenarioKey = label => createPrivateKey({key: Buffer.concat([ED25519_PKCS8, createHash('sha256').update('nftm-buyer-decision-scenario-key|' + label).digest()]), format: 'der', type: 'pkcs8'});

/**
 * A market whose package-signing key is certified by a pinned MARKET_PACKAGE anchor, and helpers that move credits
 * through MarketService.execute. The buyer obtained the anchor from a pinned file, a channel other than the market API.
 */
export async function scenarioWorld(tag) {
  fixtures ??= loadNaftFixtures();
  const clock = {now: T0};
  const anchorKey = scenarioKey(tag + '|anchor'), packageKey = scenarioKey(tag + '|package');
  const anchor = makeAnchor({domain: 'MARKET_PACKAGE', publicKey: publicKeyOf(anchorKey), channel: 'OPERATOR_PINNED_FILE', pinnedAtMs: T0});
  const market = new MarketService({tenants: TENANTS, config: {institutional: true, fencing: 'REQUIRED', trust_anchors: [anchor]}, journal: new MemoryJournal(), clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: tag + '-' + String(++n).padStart(6, '0')});
  const rev = cid => market.s.credits.get(cid).revision;
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const certify = (subject, over = {}) => issueCertificate({anchorPrivateKey: anchorKey, domain: 'MARKET_PACKAGE', purpose: 'credit-verification-package',
    subjectPublicKey: publicKeyOf(subject), validFromMs: clock.now - 1000, issuedAtMs: clock.now, notAfterMs: clock.now + 30 * 86400e3, ...over});
  const register = key => { const cert = certify(key); ex(ACTORS.admin, 'REGISTER_CERTIFIED_SIGNING_KEY', {certificate: cert, possession_proof: possessionProof(key, cert)}); return keyIdOf(publicKeyOf(key)); };
  const packageKeyId = register(packageKey);
  const submit = id => { const a = ACTIVITIES.find(x => x.activity_id === id);
    return ex(ACTORS.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}, documents: DOCS.filter(d => d.activity_id === id)}).subject; };
  const party = (cid, transition, evidence, actor = ACTORS.seller) => ex(actor, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition, expected_revision: rev(cid), ...(evidence ? {evidence} : {})});
  const staff = (cid, transition, evidence, actor = ACTORS.risk) => ex(actor, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition, expected_revision: rev(cid), reason: REASON, ...(evidence ? {evidence} : {})});
  const correct = (cid, doc) => ex(ACTORS.seller, 'UPDATE_CREDIT_EVIDENCE', {credit_id: cid, expected_revision: rev(cid), document: doc, reason: REASON});
  const statementSha = createHash('sha256').update(STATEMENT_BYTES).digest('hex');
  const resultHash = cid => market.currentQuantification(market.s.credits.get(cid)).result_hash;
  const toVerified = cid => { party(cid, 'QUANTIFY'); party(cid, 'REQUEST_VERIFICATION'); return staff(cid, 'VERIFY', {statement_sha256: statementSha, attested_result_hash: market.s.credits.get(cid).quantification.result_hash}); };
  const reconcile = () => { const asOf = clock.now; ex(ACTORS.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK_REGISTRY, statement: mock.statement(asOf)}); return asOf; };
  const state = {reconciledAt: null};
  const issue = (cid, quantity) => { party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK_REGISTRY, requested_quantity: quantity}); relay.step(); state.reconciledAt = reconcile(); return state.reconciledAt; };
  const list = (cid, assetId) => party(cid, 'LIST', {asset_id: assetId});
  const pkg = (cid, {key = packageKey} = {}) => signCreditPackage(market.creditVerificationPackage(cid, ACTORS.risk), {privateKey: key, signedAtMs: clock.now});
  /** What a buyer gathered for a credit, each piece through a channel other than the market API. */
  const context = (cid, over = {}) => {
    const r = market.s.credits.get(cid), current = Object.fromEntries(r.evidence.map(e => [e.evidence_id, structuredClone(market.s.creditEvidence.get(e.evidence_id).versions.at(-1).doc)]));
    return {
      trust: {schema: 'nftm-buyer-trust/1', package_keys: [], anchors: [anchor]},
      bundle: market.trustBundle(),
      registryStatement: {obtained_via: {channel: 'REGISTRY_PORTAL'}, statement: mock.statement(state.reconciledAt ?? clock.now)},
      originals: current, originalsChannel: 'REGISTRANT_DIRECT',
      verificationStatement: STATEMENT_BYTES, statementChannel: 'VERIFIER_DIRECT',
      nowMs: clock.now + 60000, ...over};
  };
  return {tag, market, clock, ex, rev, mock, relay, anchor, packageKey, packageKeyId, register, certify, submit, party, staff, correct, statementSha, resultHash,
    toVerified, reconcile, issue, list, pkg, context, state};
}
