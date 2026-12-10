import {generateKeyPairSync} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {approveIntake, checkIntake, commitIntake} from '../ingestion/src/intake.mjs';
import {issueFromIntake, readBundleObject, verifyEvidence} from './src/evidence.mjs';
import {provenanceGraph} from './src/graph.mjs';
import {EvidenceObjects, ReverificationEngine} from './src/reverify.mjs';
import {authenticate, bytesOf, HEX, hashValue, issuerKey, trustAnchor} from './src/manifest.mjs';

const readJson = path => {
  const raw = readFileSync(path);
  const parsed = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw));
  // Portable signed documents use one canonical JSON representation. This also rejects
  // duplicate JSON keys, which JSON.parse would otherwise collapse.
  if (!bytesOf(parsed).equals(raw)) throw new Error('CANONICAL_DOCUMENT_REQUIRED');
  return parsed;
};
const fixture = name => readFileSync(new URL('../ingestion/fixtures/' + name, import.meta.url));
function writeBundle(dir, {envelope, objects}) {
  mkdirSync(dir, {mode: 0o700});
  const store = join(dir, 'objects');
  mkdirSync(store, {mode: 0o700});
  for (const [hash, bytes] of objects) writeFileSync(join(store, hash), bytes, {flag: 'wx', mode: 0o600});
  writeFileSync(join(dir, 'manifest.json'), bytesOf(envelope), {flag: 'wx', mode: 0o600});
}
function issue(args) {
  const [dir, lotId, version, issuerId, issuedOn, pem, out, previousManifest] = args;
  const artifact = issueFromIntake({dir, lotId, version: Number(version), issuerId, issuedOn, previousManifest, privateKey: readFileSync(pem)});
  writeBundle(out, artifact);
  return {manifest: join(out, 'manifest.json'), manifest_sha256: hashValue(artifact.envelope.manifest)};
}
function demo(home) {
  mkdirSync(home, {mode: 0o700});
  const dir = join(home, 'intake');
  const inputs = {raw: fixture('rice-intake.csv'), source: fixture('rice-source.json'), mapping: fixture('rice-mapping.json'),
    repairs: fixture('rice-repairs.json')};
  const review = checkIntake(inputs, dir);
  const approval = approveIntake(inputs, {dir, reviewSha256: review.review_sha256,
    selection: {decision: 'APPROVE_SELECTED_ROWS', rows: [{line: 2}]}});
  commitIntake(inputs, {dir, approvalSha256: approval.approval_sha256});
  const {privateKey} = generateKeyPairSync('ed25519');
  const issuerId = 'SYN-NAFT-DEMO';
  const artifact = issueFromIntake({dir, lotId: 'SYN-RICE-A', version: 1, issuerId, issuedOn: '2026-12-10', privateKey});
  const bundle = join(home, 'bundle'), anchor = join(home, 'demo-anchor.json');
  writeBundle(bundle, artifact);
  writeFileSync(anchor, bytesOf(trustAnchor(artifact.envelope, issuerKey(issuerId, privateKey))), {flag: 'wx', mode: 0o600});
  return {bundle, anchor, trust_kind: 'LOCAL_SYNTHETIC_DEMO_ONLY'};
}

function reverifyPlan(path) {
  const base = dirname(resolve(path)), plan = JSON.parse(readFileSync(path, 'utf8'));
  const objects = new EvidenceObjects();
  const load = ({bundle, anchor}) => {
    const dir = resolve(base, bundle);
    const envelope = readJson(join(dir, 'manifest.json')), trusted = readJson(resolve(base, anchor));
    const m = authenticate(envelope, trusted);
    objects.add(Object.values(m.artifacts).filter(Boolean).map(hash => [hash, readBundleObject(dir, hash)]));
    return {envelope, anchor: trusted};
  };
  const engine = new ReverificationEngine(plan.baseline.map(load), objects);
  const baseline = engine.full();
  const changes = plan.events.map(item => {
    if (item.type === 'CORRECTION') {
      const {envelope, anchor} = load(item);
      return engine.apply({type: item.type, envelope}, {anchor});
    }
    if (item.type === 'METHODOLOGY_UPDATE') {
      const {descriptor, ...event} = item;
      objects.add([[event.replacement_sha256, readFileSync(resolve(base, descriptor))]]);
      return engine.apply(event);
    }
    return engine.apply(item);
  });
  return {schema: 'naft-reverification-run/1', baseline, changes, final: engine.snapshot(), graph: engine.graph()};
}

try {
  const [command, ...args] = process.argv.slice(2);
  let result;
  if (command === 'demo' && args.length === 1) result = demo(resolve(args[0]));
  else if (command === 'reverify' && args.length === 1) result = reverifyPlan(args[0]);
  else if (command === 'issue' && [7, 8].includes(args.length)) result = issue(args);
  else if (command === 'pin' && args.length === 4) {
    const [issuerId, publicPem, expected, output] = args;
    if (!HEX.test(expected)) throw new Error('EXPECTED_MANIFEST_SHA_REQUIRED');
    const anchor = {schema: 'naft-evidence-trust-anchor/1', ...issuerKey(issuerId, readFileSync(publicPem)), manifest_sha256: expected};
    writeFileSync(output, bytesOf(anchor), {mode: 0o600, flag: 'wx'});
    result = {anchor: output, key_sha256: anchor.key_sha256, manifest_sha256: expected};
  } else if (['verify', 'graph'].includes(command) && args.length === 3 && args[1] === '--anchor') {
    const [dir, , anchorFile] = args;
    const envelope = readJson(join(dir, 'manifest.json'));
    const verified = verifyEvidence(envelope, {anchor: readJson(anchorFile), read: hash => readBundleObject(dir, hash)});
    result = command === 'verify' ? verified : provenanceGraph([envelope.manifest]);
  } else throw new Error('USAGE: cli.mjs demo NEW_DIR | issue STORE LOT VERSION ISSUER DATE PRIVATE_PEM NEW_BUNDLE [PREVIOUS_SHA256] | reverify PLAN | pin ISSUER PUBLIC_PEM EXPECTED_SHA NEW_ANCHOR | verify|graph BUNDLE --anchor TRUST_JSON');
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(JSON.stringify({status: 'REVIEW_REQUIRED', reason: error.message}));
  process.exitCode = 1;
}
