// PROJECT VERITAS Gate C: the self-contained trust verifier against the market library, end to end and on
// mutated inputs. Keys are generated at run time; only public keys are written, to a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {MarketService} from '../../packages/market-core/market-service.mjs';
import {MemoryJournal} from '../../packages/market-core/journal.mjs';
import {registrationProof} from '../../packages/evidence-gateway/signed-transport.mjs';
import {makeAnchor, issueCertificate, possessionProof, publicKeyOf, keyIdOf} from '../../packages/trust-infrastructure/trust-domains.mjs';
import {buildHistory, verifyHistory} from '../../packages/trust-infrastructure/key-history.mjs';
import {signCheckpoint, verifyCheckpoints, checkpointHash, CHECKPOINT_SCHEMA, CHECKPOINT_GENESIS} from '../../packages/trust-infrastructure/signed-checkpoints.mjs';
import {verifyTrustBundle, checkHistory, checkCheckpoints} from '../../tools/trust-verifier/verify-trust.mjs';
import {TENANTS, actorOf} from '../../apps/market-api/sandbox-config.mjs';

const T0 = Date.parse('2026-12-01T01:00:00Z');
const CLI = new URL('../../tools/trust-verifier/verify-trust.mjs', import.meta.url).pathname;
const newKey = () => generateKeyPairSync('ed25519').privateKey;
function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; }; }
let n = 0;
const key = p => p + '-' + String(++n).padStart(8, '0');

function scene() {
  const evidenceAnchor = newKey(), checkpointAnchor = newKey(), clock = {now: T0};
  const anchors = [makeAnchor({domain: 'NAFT_EVIDENCE', publicKey: publicKeyOf(evidenceAnchor), channel: 'OPERATOR_PINNED_FILE', pinnedAtMs: T0}),
    makeAnchor({domain: 'MARKET_CHECKPOINT', publicKey: publicKeyOf(checkpointAnchor), channel: 'OPERATOR_PINNED_FILE', pinnedAtMs: T0})];
  const m = new MarketService({tenants: TENANTS, journal: new MemoryJournal(), clock: () => clock.now, config: {trust_anchors: anchors}});
  const run = (type, payload, user = 'u-admin') => m.execute(actorOf(user), {type, payload, idempotency_key: key(type.toLowerCase())});
  const cert = (by, domain, purpose, subject, over = {}) => issueCertificate({anchorPrivateKey: by, domain, purpose, subjectPublicKey: publicKeyOf(subject), validFromMs: T0 - 1000,
    issuedAtMs: clock.now, notAfterMs: clock.now + 3600e3, ...over});
  const register = c => ({certificate: c});
  const e1 = newKey(), e2 = newKey(), signer = newKey();
  let c = cert(evidenceAnchor, 'NAFT_EVIDENCE', 'naft-node-delta', e1);
  run('REGISTER_CERTIFIED_SIGNING_KEY', {...register(c), possession_proof: possessionProof(e1, c)});
  c = cert(checkpointAnchor, 'MARKET_CHECKPOINT', 'market-checkpoint', signer);
  run('REGISTER_CERTIFIED_SIGNING_KEY', {...register(c), possession_proof: possessionProof(signer, c)});
  run('REGISTER_SIGNING_KEY', registrationProof({privateKey: newKey(), validFromMs: T0 - 1000}));
  for (let i = 0; i < 3; i++) { clock.now += 1000; m.checkpoint(); }
  clock.now += 1000;
  c = cert(evidenceAnchor, 'NAFT_EVIDENCE', 'naft-node-delta', e2, {action: 'ROTATE', replacesKeyId: keyIdOf(publicKeyOf(e1))});
  run('ROTATE_SIGNING_KEY', {...register(c), possession_proof: possessionProof(e2, c), reason: 'scheduled rotation in the research sandbox'});
  clock.now += 1000; m.checkpoint();
  const sign = () => m.checkpointStatements().statements.map(s => signCheckpoint(s, {privateKey: signer, signedAtMs: clock.now}));
  return {m, clock, anchors, sign, run, cert, evidenceAnchor, checkpointAnchor};
}
function cli(bundle, anchors, pins, now) {
  const dir = mkdtempSync(join(tmpdir(), 'veritas-trust-'));
  try {
    const f = (name, v) => { const p = join(dir, name); writeFileSync(p, JSON.stringify(v)); return p; };
    const args = [CLI, '--bundle', f('bundle.json', bundle), '--anchors', f('anchors.json', anchors), '--now', String(now)];
    if (pins) args.push('--pins', f('pins.json', pins));
    const r = spawnSync(process.execPath, args, {encoding: 'utf8'});
    return {code: r.status, report: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr};
  } finally { rmSync(dir, {recursive: true, force: true}); }
}

test('end to end: a market bundle, signed checkpoints and anchors pinned elsewhere check; anchors from the same channel do not', () => {
  const s = scene(), bundle = s.m.trustBundle({checkpoints: s.sign()});
  assert.equal(bundle.key_history.length, 5, 'three registrations, one rotation (registration and retirement)');
  const ok = cli(bundle, s.anchors, null, s.clock.now);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(['anchors', 'key_history', 'certificates', 'checkpoints'].map(k => ok.report[k].status), ['PASS', 'PASS', 'PASS', 'PASS']);
  assert.equal(ok.report.time.status, 'UNVERIFIED');
  assert.equal(ok.report.checkpoints.head.seq, 4);
  // The same anchors, but taken from the market's own response: the check runs, the trust is not independent.
  const same = s.anchors.map(a => ({...a, obtained_via: {channel: 'MARKET_API', reference: '/api/v1/trust/status'}}));
  const r = cli(bundle, same, null, s.clock.now);
  assert.deepEqual([r.code, r.report.anchors.status, r.report.key_history.status], [1, 'NOT_INDEPENDENT', 'PASS']);
  const bundled = cli(bundle, s.anchors.map(a => ({...a, obtained_via: {channel: 'BUNDLED_WITH_ARTIFACT'}})), null, s.clock.now);
  assert.equal(bundled.report.anchors.status, 'NOT_INDEPENDENT');
  // An anchor the verifier never pinned: the certified keys it vouched for do not check.
  const onlyCheckpoint = cli(bundle, [s.anchors[1]], null, s.clock.now);
  assert.equal(onlyCheckpoint.report.certificates.status, 'FAIL');
  assert.ok(onlyCheckpoint.report.certificates.detail.some(c => c.problems.includes('ISSUER_NOT_A_PINNED_ANCHOR')));
  // A history entry edited after export, and a checkpoint list cut back below the pinned head.
  const pins = {history_head: s.m.keyHistory().head, checkpoint: {seq: 4, checkpoint_hash: checkpointHash(bundle.checkpoints[3])}};
  const edited = {...bundle, key_history: bundle.key_history.map((e, i) => i === 1 ? {...e, valid_until_ms: T0 + 1} : e)};
  assert.equal(cli(edited, s.anchors, pins, s.clock.now).report.key_history.status, 'FAIL');
  const cut = cli({...bundle, checkpoints: bundle.checkpoints.slice(0, 2)}, s.anchors, pins, s.clock.now);
  assert.deepEqual([cut.code, cut.report.checkpoints.problems], [1, ['CHECKPOINT_ROLLBACK_BELOW_PINNED']]);
  // A later export extends both pins.
  s.clock.now += 1000; s.m.checkpoint();
  const later = cli(s.m.trustBundle({checkpoints: s.sign()}), s.anchors, pins, s.clock.now);
  assert.deepEqual([later.code, later.report.key_history.extends_pinned, later.report.checkpoints.head.seq], [0, true, 5]);
  assert.equal(cli({}, 'not a list', null, s.clock.now).code, 2, 'a malformed anchor file is an input error');
});

test('differential: the verifier and the library agree on mutated histories and checkpoint lists (200 seeds)', () => {
  const signer = newKey(), pub = publicKeyOf(signer);
  const hist = buildHistory([{event: 'KEY_REGISTERED', key_id: keyIdOf(pub), public_key: pub, domain: 'MARKET_CHECKPOINT', purpose: 'market-checkpoint', at_ms: T0, valid_from_ms: T0, valid_until_ms: null}]);
  const norm = codes => [...new Set(codes.map(c => c.replace(/@\d+$/, '')))].sort();
  const map = {VALID: 'PASS', INVALID: 'FAIL', INCOMPLETE: 'INCOMPLETE', BROKEN: 'FAIL'};
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed), len = 2 + Math.floor(r() * 6);
    let prev = CHECKPOINT_GENESIS;
    const list = [];
    for (let i = 1; i <= len; i++) {
      const cp = signCheckpoint({schema: CHECKPOINT_SCHEMA, market_id: 'M', seq: i, journal_seq: i * 3, journal_line_hash: 'a'.repeat(64), state_hash: String(i % 10).repeat(64),
        previous_checkpoint_hash: prev, issued_at_ms: T0 + i}, {privateKey: signer, signedAtMs: T0 + i});
      list.push(cp); prev = checkpointHash(cp);
    }
    // Apply one to three random edits: drop, duplicate, swap, tamper, re-sign a different body.
    let m = list.slice();
    for (let e = 0, edits = 1 + Math.floor(r() * 3); e < edits; e++) {
      const i = Math.floor(r() * m.length), op = Math.floor(r() * 5);
      if (!m.length) break;
      if (op === 0) m.splice(i, 1);
      if (op === 1) m.splice(i, 0, m[i]);
      if (op === 2 && m.length > 1) { const j = (i + 1) % m.length; [m[i], m[j]] = [m[j], m[i]]; }
      if (op === 3) m[i] = {...m[i], journal_seq: m[i].journal_seq + 1};
      if (op === 4) m[i] = signCheckpoint({...m[i], state_hash: 'f'.repeat(64)}, {privateKey: signer, signedAtMs: T0 + 9});
    }
    const pinned = r() < 0.5 ? {seq: 1 + Math.floor(r() * len), checkpoint_hash: null} : null;
    if (pinned) pinned.checkpoint_hash = checkpointHash(list[pinned.seq - 1]);
    const lib = verifyCheckpoints(m, {history: hist, nowMs: T0 + 1e6, marketId: 'M', pinned});
    const ind = checkCheckpoints(m, {history: hist, now: T0 + 1e6, marketId: 'M', pinned});
    assert.equal(ind.status, map[lib.status], 'seed ' + seed);
    assert.deepEqual(norm(ind.problems), norm(lib.problems.map(p => p.code)), 'seed ' + seed);
    assert.deepEqual(ind.head, lib.head, 'seed ' + seed);
    assert.deepEqual(norm(ind.notes), norm(lib.notes.map(p => p.code)), 'seed ' + seed);
    // Histories: drop or edit one entry.
    const h = buildHistory([...hist.map(({seq, previous_hash, entry_hash, ...x}) => x), {event: 'KEY_RETIRED', key_id: keyIdOf(pub), domain: 'MARKET_CHECKPOINT', at_ms: T0 + 5}]);
    const hm = r() < 0.5 ? h.slice(1) : h.map((x, i) => i === 0 ? {...x, at_ms: x.at_ms + 1} : x);
    assert.equal(checkHistory(hm).status, map[verifyHistory(hm).status], 'seed ' + seed + ' history');
  }
});

test('the report keeps the boundary: no overall PASS, no purchase or certification wording', () => {
  const s = scene(), report = verifyTrustBundle(s.m.trustBundle({checkpoints: s.sign()}), s.anchors, {now: s.clock.now});
  assert.equal('status' in report, false, 'each check has its own status; there is no overall verdict');
  assert.match(report.boundary, /does not show that any statement is true/);
  assert.doesNotMatch(JSON.stringify(report), /PURCHASABLE|CERTIFIED_CREDIT|ELIGIBLE/);
});
