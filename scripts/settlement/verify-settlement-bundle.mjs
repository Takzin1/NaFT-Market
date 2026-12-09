#!/usr/bin/env node
/**
 * Independent verifier for a signed settlement evidence bundle.
 *
 *   node scripts/settlement/verify-settlement-bundle.mjs <bundle.json> --trusted-keys <keys.json> [--journal <journal.jsonl>] [--out <report.json>]
 *
 * keys.json is the verifier's own list: {"<key_id>": "<base64url Ed25519 public key>", ...}. The public key inside the bundle is
 * never trusted on its own. The journal file is optional; with it, the referenced journal lines and the chain are checked too.
 * Prints the machine-readable report. Exit code 0 = PASS, 1 = FAIL, 2 = usage or input error.
 *
 * A PASS shows byte integrity, a signature by a key you trust and internal consistency. It does not show that observations are
 * true, that a right exists on any registry, that a real payment happened, or that anything is certified.
 */
import {readFileSync, writeFileSync} from 'node:fs';
import {verifySettlementBundle} from '../../packages/settlement-engine/evidence-bundle.mjs';

function usage(message) {
  process.stderr.write((message ? message + '\n' : '') + 'usage: verify-settlement-bundle.mjs <bundle.json> --trusted-keys <keys.json> [--journal <journal.jsonl>] [--out <report.json>]\n');
  process.exit(2);
}
const args = process.argv.slice(2), opts = {};
let bundlePath = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--trusted-keys' || a === '--journal' || a === '--out') { if (!args[i + 1]) usage('missing value for ' + a); opts[a.slice(2)] = args[++i]; }
  else if (a.startsWith('--')) usage('unknown option ' + a);
  else if (bundlePath) usage('only one bundle file');
  else bundlePath = a;
}
if (!bundlePath || !opts['trusted-keys']) usage();
let bundle, trustedKeys, journal = null;
try { bundle = JSON.parse(readFileSync(bundlePath, 'utf8')); } catch (e) { usage('cannot read bundle: ' + e.message); }
try { trustedKeys = JSON.parse(readFileSync(opts['trusted-keys'], 'utf8')); } catch (e) { usage('cannot read trusted keys: ' + e.message); }
if (!trustedKeys || typeof trustedKeys !== 'object' || Array.isArray(trustedKeys)) usage('trusted keys must be an object of key_id -> public key');
if (opts.journal) {
  try {
    const text = readFileSync(opts.journal, 'utf8');
    journal = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n').filter(l => l.length).map(l => JSON.parse(l));
  } catch (e) { usage('cannot read journal: ' + e.message); }
}
const report = verifySettlementBundle(bundle, {trustedKeys, journal});
const text = JSON.stringify(report, null, 2) + '\n';
if (opts.out) writeFileSync(opts.out, text);
process.stdout.write(text);
process.exit(report.verdict === 'PASS' ? 0 : 1);
