// PROJECT VERITAS Gate C: trust domains, anchors, key certificates, key history, time assurance, checkpoints.
// Keys are generated at run time and never written anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {TRUST_DOMAINS, DOMAIN_IDS, domainOfPurpose, makeAnchor, checkAnchors, anchorIndependence, issueCertificate, possessionProof, verifyCertificate,
  publicKeyOf, keyIdOf} from '../../packages/trust-infrastructure/trust-domains.mjs';
import {buildHistory, verifyHistory, historyHead, acceptsSignature} from '../../packages/trust-infrastructure/key-history.mjs';
import {assessTime, issueSimulatedTimestamp, messageHashOf} from '../../packages/trust-infrastructure/time-assurance.mjs';
import {signCheckpoint, verifyCheckpoints, checkpointHash, admitSequenced, CHECKPOINT_SCHEMA, CHECKPOINT_GENESIS} from '../../packages/trust-infrastructure/signed-checkpoints.mjs';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const newKey = () => generateKeyPairSync('ed25519').privateKey;
const anchorFor = (domain, priv, channel = 'OPERATOR_PINNED_FILE') => makeAnchor({domain, publicKey: publicKeyOf(priv), channel, pinnedAtMs: T0});
function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; }; }

test('domains: every purpose has exactly one domain; an anchor key may not serve two domains', () => {
  const purposes = DOMAIN_IDS.flatMap(d => TRUST_DOMAINS[d].purposes);
  assert.equal(new Set(purposes).size, purposes.length);
  for (const d of DOMAIN_IDS) for (const p of TRUST_DOMAINS[d].purposes) assert.equal(domainOfPurpose(p), d);
  assert.equal(domainOfPurpose('something-else'), null);
  const a = newKey();
  assert.deepEqual(checkAnchors([anchorFor('NAFT_EVIDENCE', a)]), []);
  assert.ok(checkAnchors([anchorFor('NAFT_EVIDENCE', a), anchorFor('MARKET_CHECKPOINT', a)]).some(p => p.startsWith('ANCHOR_KEY_IN_TWO_DOMAINS')));
  assert.ok(checkAnchors([{...anchorFor('NAFT_EVIDENCE', a), anchor_key_id: keyIdOf(publicKeyOf(newKey()))}]).some(p => p.startsWith('ANCHOR_KEY_INVALID')));
  assert.ok(checkAnchors([anchorFor('NOT_A_DOMAIN', a)]).some(p => p.startsWith('ANCHOR_DOMAIN_UNKNOWN')));
});

test('independence: an anchor from the artifact channel, or from an undeclared one, is never independent', () => {
  const a = newKey();
  const cases = [['BUNDLED_WITH_ARTIFACT', 'HTTPS_MARKET_API', false, 'SAME_CHANNEL_AS_ARTIFACT'], ['SAME_RESPONSE', 'HTTPS_MARKET_API', false, 'SAME_CHANNEL_AS_ARTIFACT'],
    [undefined, 'HTTPS_MARKET_API', false, 'CHANNEL_UNDECLARED'], ['HTTPS_MARKET_API', 'HTTPS_MARKET_API', false, 'SAME_CHANNEL_AS_ARTIFACT'],
    ['OPERATOR_PINNED_FILE', undefined, false, 'ARTIFACT_CHANNEL_UNDECLARED'], ['OPERATOR_PINNED_FILE', 'HTTPS_MARKET_API', true, 'PINNED_THROUGH_OTHER_CHANNEL']];
  for (const [channel, artifact, independent, status] of cases) {
    const anchor = channel === undefined ? {...anchorFor('MARKET_PACKAGE', a), obtained_via: undefined} : anchorFor('MARKET_PACKAGE', a, channel);
    assert.deepEqual([anchorIndependence(anchor, artifact).independent, anchorIndependence(anchor, artifact).status], [independent, status], String(channel));
  }
});

test('certificates: registration and rotation need an anchor of the key domain, a fresh authorization and a bound possession proof', () => {
  const anchorKey = newKey(), otherAnchor = newKey(), subject = newKey(), stranger = newKey();
  const anchors = [anchorFor('NAFT_EVIDENCE', anchorKey), anchorFor('REGISTRY_STATEMENT', otherAnchor)];
  const cert = (over = {}, by = anchorKey) => issueCertificate({anchorPrivateKey: by, domain: 'NAFT_EVIDENCE', purpose: 'naft-node-delta', subjectPublicKey: publicKeyOf(subject),
    validFromMs: T0, issuedAtMs: T0, notAfterMs: T0 + 3600e3, authorizationId: 'a'.repeat(32), ...over});
  const check = (c, proof = possessionProof(subject, c), opts = {}) => verifyCertificate(c, proof, anchors, {now: T0 + 1000, action: 'REGISTER', ...opts});
  const ok = check(cert());
  assert.equal(ok.ok, true);
  assert.equal(ok.anchor_key_id, anchors[0].anchor_key_id);
  const code = (...a) => check(...a).code;
  const c0 = cert();
  assert.equal(code({...c0, valid_from_ms: T0 - 1}), 'KEY_CERTIFICATE_SIGNATURE_INVALID', 'every field is signed');
  assert.equal(code(cert({}, otherAnchor)), 'KEY_CERTIFICATE_DOMAIN_MISMATCH', 'an anchor of another domain cannot authorize this domain');
  assert.equal(code(cert({}, stranger)), 'KEY_CERTIFICATE_UNKNOWN_ANCHOR');
  assert.equal(code(cert({domain: 'REGISTRY_STATEMENT'})), 'KEY_CERTIFICATE_DOMAIN_MISMATCH', 'purpose and domain must agree');
  assert.equal(code(cert(), undefined, {now: T0 + 3600e3 + 1}), 'KEY_CERTIFICATE_EXPIRED');
  assert.equal(code(cert({issuedAtMs: T0 + 3600e3}), undefined, {now: T0}), 'KEY_CERTIFICATE_FROM_FUTURE');
  assert.equal(code(c0, undefined, {usedAuthorizations: new Set(['a'.repeat(32)])}), 'KEY_AUTHORIZATION_REUSED');
  assert.equal(code(c0, possessionProof(subject, cert({authorizationId: 'b'.repeat(32)}))), 'KEY_POSSESSION_PROOF_INVALID', 'a proof made for another certificate does not count');
  assert.equal(code(c0, possessionProof(stranger, c0)), 'KEY_POSSESSION_PROOF_INVALID', 'only the subject key can prove possession');
  assert.equal(code(cert({subjectPublicKey: publicKeyOf(anchorKey)}), possessionProof(anchorKey, cert({subjectPublicKey: publicKeyOf(anchorKey)}))), 'KEY_CERTIFICATE_SUBJECT_IS_ANCHOR');
  assert.equal(code(c0, undefined, {action: 'ROTATE'}), 'KEY_CERTIFICATE_ACTION_MISMATCH');
  assert.equal(code(cert({action: 'ROTATE'}), undefined, {action: 'ROTATE'}), 'KEY_CERTIFICATE_ACTION_MISMATCH', 'a rotation names the key it replaces');
  assert.equal(check(cert({action: 'ROTATE', replacesKeyId: 'ed25519-' + '0'.repeat(24)}), undefined, {action: 'ROTATE'}).ok, true);
  assert.equal(code(cert({validUntilMs: T0})), 'KEY_CERTIFICATE_WINDOW_INVALID');
  assert.equal(code({...c0, extra: 1}), 'KEY_CERTIFICATE_SCHEMA', 'unknown fields are refused');
});

function history() {
  const k1 = publicKeyOf(newKey()), k2 = publicKeyOf(newKey());
  const reg = (pub, at, over = {}) => ({event: 'KEY_REGISTERED', key_id: keyIdOf(pub), public_key: pub, domain: 'MARKET_CHECKPOINT', purpose: 'market-checkpoint', at_ms: at,
    valid_from_ms: at, valid_until_ms: null, authorization: {kind: 'ANCHOR_CERTIFIED'}, ...over});
  const events = [reg(k1, T0), reg(k2, T0 + 100, {replaces_key_id: keyIdOf(k1)}), {event: 'KEY_RETIRED', key_id: keyIdOf(k1), domain: 'MARKET_CHECKPOINT', at_ms: T0 + 100}];
  return {k1: keyIdOf(k1), k2: keyIdOf(k2), events, entries: buildHistory(events)};
}

test('key history: the chain shows rewrites, removals, rollbacks and events after a revocation', () => {
  const {k1, k2, events, entries} = history();
  assert.equal(verifyHistory(entries).status, 'VALID');
  const pinned = historyHead(entries);
  const longer = buildHistory([...events, {event: 'KEY_REVOKED', key_id: k2, domain: 'MARKET_CHECKPOINT', at_ms: T0 + 500, reason: 'suspected compromise in the test'}]);
  assert.equal(verifyHistory(longer, {pinned}).extends_pinned, true, 'a later copy extends the pinned head');
  const codes = (e, opts) => verifyHistory(e, opts).problems.map(p => p.code);
  assert.ok(codes(entries.map((e, i) => i === 1 ? {...e, valid_from_ms: T0 - 5} : e)).includes('HISTORY_ENTRY_HASH_MISMATCH'), 'a changed entry');
  assert.ok(codes([entries[0], entries[2]]).includes('HISTORY_SEQUENCE_BROKEN'), 'a removed entry');
  assert.ok(codes(entries.slice(0, 2), {pinned}).includes('HISTORY_SHORTER_THAN_PINNED'), 'a rollback below the pinned head');
  const rewritten = buildHistory([events[0], {...events[1], valid_until_ms: T0 + 9e6}, events[2]]);
  assert.equal(verifyHistory(rewritten).status, 'VALID', 'a consistent rewrite is a valid chain on its own');
  assert.ok(codes(rewritten, {pinned}).includes('HISTORY_DIFFERS_FROM_PINNED'), 'only the pinned head reveals it');
  const afterRevoke = buildHistory([...longer.map(({seq, previous_hash, entry_hash, ...e}) => e), {event: 'KEY_RETIRED', key_id: k2, domain: 'MARKET_CHECKPOINT', at_ms: T0 + 600}]);
  assert.ok(codes(afterRevoke).includes('HISTORY_EVENT_AFTER_REVOCATION'));
  assert.ok(codes(buildHistory([events[0], events[0]])).includes('HISTORY_KEY_REGISTERED_TWICE'));
  assert.ok(codes(buildHistory([{...events[1], replaces_key_id: 'ed25519-' + 'f'.repeat(24)}])).includes('HISTORY_ROTATION_ACROSS_DOMAINS_OR_UNKNOWN'));
  // Acceptance: revoked refuses everything; retired accepts only what it claims to have signed before retirement.
  const acc = (h, id, signedAtMs, nowMs = T0 + 1000, domain = 'MARKET_CHECKPOINT') => acceptsSignature(h, id, {signedAtMs, nowMs, domain}).code;
  assert.equal(acc(entries, k1, T0 + 50), 'ACCEPTED_RETIRED_KEY_ON_CLAIMED_TIME');
  assert.equal(acc(entries, k1, T0 + 100), 'SIGNED_AFTER_KEY_RETIRED');
  assert.equal(acc(entries, k2, T0 + 200), 'ACCEPTED');
  assert.equal(acc(longer, k2, T0 + 200), 'KEY_REVOKED', 'a revocation also refuses signatures claimed to be older');
  assert.equal(acc(longer, k2, T0 + 200, T0 + 400), 'ACCEPTED', 'judged before the revocation was recorded');
  assert.equal(acc(entries, k2, T0 + 50), 'SIGNED_BEFORE_KEY_VALID');
  assert.equal(acc(entries, k2, T0 + 200, T0 + 1000, 'NAFT_EVIDENCE'), 'KEY_DOMAIN_MISMATCH');
  assert.equal(acc(entries, k2, T0 + 200, T0 + 50), 'KEY_NOT_IN_HISTORY', 'not yet registered at the time of judgment');
  assert.equal(acceptsSignature(entries, k2, {signedAtMs: T0 + 200, nowMs: T0 + 1000}).time_basis, 'CLAIMED_SIGNING_TIME');
});

test('time: signed time is claimed, received time is the receiver clock, a simulated timestamp is never reported as verified', () => {
  const tsa = newKey(), other = newKey();
  const keys = [{key_id: keyIdOf(publicKeyOf(tsa)), public_key: publicKeyOf(tsa)}];
  const msg = {statement: 'synthetic', n: 1}, h = messageHashOf(msg);
  const none = assessTime({signedAtMs: T0, receivedAtMs: T0 + 1000, messageHash: h});
  assert.deepEqual([none.status, none.signed_time, none.received_time, none.external_timestamp, none.verified_by_trusted_external_timestamp], ['UNVERIFIED', 'CLAIMED_BY_SIGNER', 'RECEIVER_CLOCK', 'NONE', false]);
  const sim = assessTime({signedAtMs: T0, receivedAtMs: T0 + 1000, messageHash: h, token: issueSimulatedTimestamp({privateKey: tsa, messageHash: h, timeMs: T0 + 10})}, {timestampKeys: keys});
  assert.deepEqual([sim.status, sim.external_timestamp, sim.timestamp_time_ms, sim.verified_by_trusted_external_timestamp], ['SIMULATED_ONLY', 'SIMULATED_TIMESTAMP', T0 + 10, false]);
  const tok = issueSimulatedTimestamp({privateKey: tsa, messageHash: h, timeMs: T0 + 10});
  const real = assessTime({signedAtMs: T0, receivedAtMs: T0, messageHash: h, token: {...tok, simulated: false, authority: 'SOME-REAL-TSA'}}, {timestampKeys: keys});
  assert.deepEqual([real.status, real.external_timestamp], ['UNVERIFIED', 'UNSUPPORTED_EXTERNAL_TIMESTAMP'], 'a token claiming a real authority is not verified here');
  const st = (token, keysUsed = keys) => assessTime({signedAtMs: T0, receivedAtMs: T0, messageHash: h, token}, {timestampKeys: keysUsed}).external_timestamp;
  assert.equal(st(issueSimulatedTimestamp({privateKey: tsa, messageHash: messageHashOf({other: true}), timeMs: T0})), 'TIMESTAMP_FOR_OTHER_MESSAGE');
  assert.equal(st({...tok, time_ms: T0 + 11}), 'TIMESTAMP_SIGNATURE_INVALID');
  assert.equal(st(issueSimulatedTimestamp({privateKey: other, messageHash: h, timeMs: T0})), 'TIMESTAMP_KEY_UNKNOWN');
  assert.ok(assessTime({signedAtMs: T0 + 3600e3, receivedAtMs: T0, messageHash: h}).notes.includes('SIGNED_TIME_AFTER_RECEIVED_TIME'));
  assert.ok(assessTime({signedAtMs: T0, receivedAtMs: T0 + 2 * 86400e3, messageHash: h}).notes.includes('DELIVERED_LONG_AFTER_SIGNED_TIME'));
  assert.ok(assessTime({signedAtMs: T0 + 3600e3, receivedAtMs: T0 + 3600e3, messageHash: h, token: tok}, {timestampKeys: keys}).notes.includes('SIGNED_TIME_AFTER_TIMESTAMP'));
});

function chain(n, signer) {
  const out = [];
  let prev = CHECKPOINT_GENESIS;
  for (let i = 1; i <= n; i++) {
    const body = {schema: CHECKPOINT_SCHEMA, market_id: 'M', seq: i, journal_seq: i * 10, journal_line_hash: String(i % 10).repeat(64), state_hash: String((i + 3) % 10).repeat(64),
      previous_checkpoint_hash: prev, issued_at_ms: T0 + i};
    const cp = signCheckpoint(body, {privateKey: signer, signedAtMs: T0 + i});
    out.push(cp); prev = checkpointHash(cp);
  }
  return out;
}

test('checkpoints: forks, rollbacks, rewrites, gaps and duplicates are told apart (property test, 300 seeds)', () => {
  const signer = newKey(), pub = publicKeyOf(signer);
  const hist = buildHistory([{event: 'KEY_REGISTERED', key_id: keyIdOf(pub), public_key: pub, domain: 'MARKET_CHECKPOINT', purpose: 'market-checkpoint', at_ms: T0, valid_from_ms: T0, valid_until_ms: null}]);
  const v = (list, pinned = null) => verifyCheckpoints(list, {history: hist, nowMs: T0 + 1e6, marketId: 'M', pinned});
  const base = chain(8, signer);
  assert.equal(v(base).status, 'VALID');
  assert.equal(v(base).head.seq, 8);
  for (let seed = 1; seed <= 300; seed++) {
    const r = rng(seed), n = 3 + Math.floor(r() * 6), list = chain(n, signer), k = 1 + Math.floor(r() * (n - 1));
    const pinned = {seq: k, checkpoint_hash: checkpointHash(list[k - 1])};
    const kind = ['DUPLICATE', 'FORK', 'ROLLBACK', 'TAMPER', 'GAP', 'REWRITE', 'OTHER_KEY'][seed % 7];
    let mutated = list, expect;
    if (kind === 'DUPLICATE') { mutated = [...list, list[k - 1]]; expect = ['VALID', 'DUPLICATE_CHECKPOINT_IGNORED']; }
    if (kind === 'FORK') {
      const alt = signCheckpoint({...list[k - 1], state_hash: 'e'.repeat(64)}, {privateKey: signer, signedAtMs: T0 + 99});
      mutated = [...list, alt]; expect = ['INVALID', 'CHECKPOINT_FORK'];
    }
    if (kind === 'ROLLBACK') { mutated = list.slice(0, k - 1); expect = ['INVALID', 'CHECKPOINT_ROLLBACK_BELOW_PINNED']; }
    if (kind === 'TAMPER') { mutated = list.map((c, i) => i === k - 1 ? {...c, state_hash: 'd'.repeat(64)} : c); expect = ['INVALID', 'CHECKPOINT_BODY_CHANGED']; }
    if (kind === 'GAP') { const drop = k; mutated = list.filter((_, i) => i !== drop); expect = drop < n - 1 ? ['INCOMPLETE', 'CHECKPOINT_SEQUENCE_GAP'] : ['VALID', null]; } // dropping the last one only shortens the copy
    if (kind === 'REWRITE') {
      // A complete chain re-signed from checkpoint k on: valid on its own, refused against the pinned head.
      let prev = k > 1 ? checkpointHash(list[k - 2]) : CHECKPOINT_GENESIS;
      mutated = list.map((c, i) => {
        if (i < k - 1) return c;
        const re = signCheckpoint({...c, state_hash: 'c'.repeat(64), previous_checkpoint_hash: prev}, {privateKey: signer, signedAtMs: T0 + 50});
        prev = checkpointHash(re); return re;
      });
      assert.equal(v(mutated).status, 'VALID', 'seed ' + seed + ': a consistent rewrite checks on its own');
      expect = ['INVALID', 'CHECKPOINT_DIFFERS_FROM_PINNED'];
    }
    if (kind === 'OTHER_KEY') { const other = newKey(); mutated = list.map((c, i) => i === k - 1 ? signCheckpoint(c, {privateKey: other, signedAtMs: T0}) : c); expect = ['INVALID', 'CHECKPOINT_KEY_NOT_IN_HISTORY']; }
    const res = v(mutated, pinned), codes = [...res.problems, ...res.notes].map(p => p.code);
    assert.equal(res.status, expect[0], 'seed ' + seed + ' ' + kind + ' ' + JSON.stringify(res.problems));
    if (expect[1]) assert.ok(codes.includes(expect[1]), 'seed ' + seed + ' ' + kind + ' ' + codes);
    // Never VALID when the pinned checkpoint is not confirmed with the same hash.
    if (res.status === 'VALID') assert.ok(!res.problems.length);
  }
  const revoked = buildHistory([...hist.map(({seq, previous_hash, entry_hash, ...e}) => e), {event: 'KEY_REVOKED', key_id: keyIdOf(pub), domain: 'MARKET_CHECKPOINT', at_ms: T0 + 10, reason: 'suspected compromise in the test'}]);
  const rv = verifyCheckpoints(base, {history: revoked, nowMs: T0 + 1e6, marketId: 'M'});
  assert.equal(rv.status, 'INVALID');
  assert.ok(rv.problems.every(p => p.code === 'CHECKPOINT_KEY_REVOKED'), 'after a revocation no checkpoint of that key is accepted');
  assert.equal(verifyCheckpoints(base, {history: hist, nowMs: T0 + 1e6, marketId: 'OTHER'}).problems[0].code, 'CHECKPOINT_FOR_OTHER_MARKET');
  const swapped = [base[1], base[0], ...base.slice(2)], sv = v(swapped);
  assert.deepEqual([sv.status, sv.head.seq, sv.notes.map(x => x.code)], ['VALID', 8, ['CHECKPOINTS_REORDERED_BY_SEQUENCE']], 'arrival order does not matter, sequence order does');
});

test('admission: duplicate, conflict, stale and gap are separate decisions', () => {
  let c = null;
  const step = (seq, hash) => { const r = admitSequenced(c, {seq, hash}); c = r.cursor; return r.decision; };
  assert.deepEqual([step(1, 'a'), step(2, 'b'), step(2, 'b'), step(2, 'x'), step(4, 'd'), step(3, 'c')], ['ACCEPT', 'ACCEPT', 'DUPLICATE', 'CONFLICT', 'GAP', 'ACCEPT']);
  c = {last_seq: 5, seen: {5: 'e'}};
  assert.equal(admitSequenced(c, {seq: 4, hash: 'z'}).decision, 'STALE');
});
