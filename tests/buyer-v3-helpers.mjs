// Worlds for the Buyer Verification v3 tests (PROJECT VERITAS, Gate D). Everything is synthetic: the registry is the
// mock registry, the verification statement is a made-up text, and every channel name is a label the test chooses.
import {readFileSync} from 'node:fs';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {MarketService} from '../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../packages/market-core/journal.mjs';
import {createMockCreditRegistry, createCreditRegistryRelay} from '../adapters/credit-registry/mock-registries.mjs';
import {TENANTS, RELAY_ACTOR, seedInstitutionalSandbox, seedSandbox} from '../apps/market-api/sandbox-config.mjs';
import {signCreditPackage} from '../packages/buyer-verification/credit-package.mjs';
import {makeAnchor, issueCertificate, possessionProof, publicKeyOf, keyIdOf} from '../packages/trust-infrastructure/trust-domains.mjs';
import {A, T0, fixtures, REASON} from './helpers.mjs';

const ACTIVITIES = JSON.parse(readFileSync(new URL('../fixtures/carbon/activities.synthetic.json', import.meta.url))).activities;
export const DOCS = JSON.parse(readFileSync(new URL('../fixtures/carbon/evidence.synthetic.json', import.meta.url))).evidence;
export const MOCK = 'NFTM-MOCK-CREDIT-REGISTRY', ASSET = 'AST-000004';
export const STATEMENT_BYTES = Buffer.from('Synthetic verification statement for a research sandbox record. Not a real verification body, not a certification.\n');
export const newKey = () => generateKeyPairSync('ed25519').privateKey;

/**
 * A market whose package-signing key is certified by a pinned MARKET_PACKAGE anchor, and helpers to move one credit.
 * anchorChannel is how the buyer obtained the anchor; a channel equal to the package's own (MARKET_API) is not independent.
 */
export async function v3World({anchorChannel = 'OPERATOR_PINNED_FILE', seedTag = 'v3'} = {}) {
  const clock = {now: T0};
  const anchorKey = newKey(), packageKey = newKey();
  const anchor = makeAnchor({domain: 'MARKET_PACKAGE', publicKey: publicKeyOf(anchorKey), channel: anchorChannel, pinnedAtMs: T0});
  const market = new MarketService({tenants: TENANTS, config: {institutional: true, trust_anchors: [anchor]}, journal: new MemoryJournal(), clock: () => clock.now});
  await seedInstitutionalSandbox(market);
  seedSandbox(market, {fixtures});
  let n = 0;
  const ex = (actor, type, payload) => market.execute(actor, {type, payload, idempotency_key: seedTag + '-' + String(++n).padStart(6, '0')});
  const mock = createMockCreditRegistry();
  const relay = createCreditRegistryRelay({market, adapters: [mock], ingest: body => ex(RELAY_ACTOR, 'INGEST_CREDIT_REGISTRY_EVENT', {body})});
  const certify = (subject, over = {}) => issueCertificate({anchorPrivateKey: anchorKey, domain: 'MARKET_PACKAGE', purpose: 'credit-verification-package',
    subjectPublicKey: publicKeyOf(subject), validFromMs: clock.now - 1000, issuedAtMs: clock.now, notAfterMs: clock.now + 3600e3, ...over});
  const cert = certify(packageKey);
  ex(A.admin, 'REGISTER_CERTIFIED_SIGNING_KEY', {certificate: cert, possession_proof: possessionProof(packageKey, cert)});
  const submit = id => { const a = ACTIVITIES.find(x => x.activity_id === id);
    return ex(A.seller, 'SUBMIT_CREDIT_EVIDENCE', {activity: {activity_id: a.activity_id, methodology: a.methodology, inputs: a.inputs, monitoring: a.monitoring}, documents: DOCS.filter(d => d.activity_id === id)}).subject; };
  const party = (cid, transition, evidence, actor = A.seller) => ex(actor, 'REQUEST_CREDIT_TRANSITION', {credit_id: cid, transition, ...(evidence ? {evidence} : {})});
  const staff = (cid, transition, evidence) => ex(A.risk, 'DECIDE_CREDIT_TRANSITION', {credit_id: cid, transition, reason: REASON, ...(evidence ? {evidence} : {})});
  const statementSha = createHash('sha256').update(STATEMENT_BYTES).digest('hex');
  const toVerified = cid => { party(cid, 'QUANTIFY'); party(cid, 'REQUEST_VERIFICATION');
    return staff(cid, 'VERIFY', {statement_sha256: statementSha, attested_result_hash: market.s.credits.get(cid).quantification.result_hash}); };
  const reconcile = () => { const asOf = clock.now; ex(A.risk, 'RECONCILE_CREDIT_REGISTRY', {registry_id: MOCK, statement: mock.statement(asOf)}); return asOf; };
  const issue = (cid, quantity) => { party(cid, 'REQUEST_ISSUANCE', {registry_id: MOCK, requested_quantity: quantity}); relay.step(); return reconcile(); };
  const pkg = (cid, {key = packageKey, actor = A.risk} = {}) => signCreditPackage(market.creditVerificationPackage(cid, actor), {privateKey: key, signedAtMs: clock.now});
  const state = {reconciledAt: null};
  /** What a buyer gathered for a credit, each piece through a channel other than the market API unless overridden. */
  const context = (cid, over = {}) => {
    const r = market.s.credits.get(cid);
    return {
      trust: {schema: 'nftm-buyer-trust/1', package_keys: [], anchors: [anchor]},
      bundle: market.trustBundle(),
      registryStatement: {obtained_via: {channel: 'REGISTRY_PORTAL'}, statement: mock.statement(state.reconciledAt ?? clock.now)},
      originals: Object.fromEntries(DOCS.filter(d => d.activity_id === r.activity_id).map(d => [d.evidence_id, structuredClone(d)])), originalsChannel: 'REGISTRANT_DIRECT',
      verificationStatement: STATEMENT_BYTES, statementChannel: 'VERIFIER_DIRECT',
      nowMs: clock.now + 60000, ...over};
  };
  /** A forest credit: verified, issued at 60, reconciled, listed on AST-000004, 5 units traded. */
  const tradedForest = () => {
    const cid = submit('ACT-FOREST-F1');
    toVerified(cid);
    state.reconciledAt = issue(cid, '60');
    party(cid, 'LIST', {asset_id: ASSET});
    ex(A.buyer, 'PLACE_ORDER', {asset_id: ASSET, side: 'BUY', currency: 'SIM-USDC', price: '11.40', quantity: '5'});
    return cid;
  };
  return {market, clock, ex, mock, relay, anchor, anchorKey, packageKey, packageKeyId: keyIdOf(publicKeyOf(packageKey)), cert, certify, submit, party, staff,
    toVerified, reconcile, issue, pkg, context, tradedForest, state};
}
