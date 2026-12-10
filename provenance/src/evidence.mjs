import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {METHODOLOGY, sha, verify as verifyBuyer} from '../../buyer/src/verify.mjs';
import {VERSION} from '../../valuation/src/engine.mjs';
import {buildPack} from '../../ingestion/src/ingest.mjs';
import {mappedRows, readInput} from '../../ingestion/src/intake-input.mjs';
import {readObject} from '../../ingestion/src/storage.mjs';
import {reverifyIntake} from '../../ingestion/src/intake.mjs';
import {ARTIFACTS, authenticate, bytesOf, ensure, exact, HEX, SCHEMA, signManifest} from './manifest.mjs';

export const methodDescriptor = (revision = 'synthetic-research-1') => ({
  schema: 'naft-methodology-descriptor/1', methodology: METHODOLOGY, formula_version: VERSION,
  revision, input_kind: 'SYNTHETIC_INPUT', output_kind: 'HYPOTHETICAL_ESTIMATE'
});
export function validateMethod(method) {
  ensure(exact(method, Object.keys(methodDescriptor())) && typeof method.revision === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(method.revision)
    && isDeepStrictEqual(method, methodDescriptor(method.revision)), 'METHODOLOGY_UNSUPPORTED');
}
const parse = bytes => JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
export const packBytes = normalized => Buffer.from(JSON.stringify(buildPack(normalized), null, 2) + '\n');

export function draftEvidence(inputs, {row, lotId, version, predecessor = null, issuerId, issuedOn, method = methodDescriptor()}) {
  const input = readInput(inputs);
  ensure(input.canDistribute, 'SOURCE_RIGHTS_UNCONFIRMED');
  const mapped = mappedRows(input, true).find(item => item.line === row);
  ensure(mapped?.normalized && mapped.lot_id === lotId, 'INTAKE_ROW_UNVERIFIABLE');
  const pack = packBytes(mapped.normalized);
  const values = {raw_csv: inputs.raw, source: inputs.source, mapping: inputs.mapping, repairs: inputs.repairs ?? null,
    normalized: bytesOf(mapped.normalized), methodology: bytesOf(method), buyer_pack: pack,
    valuation: bytesOf(parse(pack).valuation_receipt.result)};
  const objects = new Map();
  const artifacts = Object.fromEntries(ARTIFACTS.map(kind => {
    const bytes = values[kind];
    if (!bytes) return [kind, null];
    const hash = sha(bytes);
    objects.set(hash, bytes);
    return [kind, hash];
  }));
  const manifest = {schema: SCHEMA, issuer_id: issuerId, issued_on: issuedOn, lot_id: lotId, version,
    previous_manifest_sha256: predecessor, row, source_kind: 'SYNTHETIC_INPUT', price_kind: 'RESEARCH_ASSUMPTION',
    result_kind: 'HYPOTHETICAL_ESTIMATE', artifacts};
  return {manifest, objects};
}

export function issueFromIntake({dir, lotId, version, issuerId, issuedOn, previousManifest, privateKey}) {
  const report = reverifyIntake({dir, lotId, version});
  const fromStore = hash => hash ? readObject(join(dir, 'objects'), hash) : null;
  const draft = draftEvidence({raw: fromStore(report.input.raw_sha256), source: fromStore(report.input.source_sha256),
    mapping: fromStore(report.input.mapping_sha256), repairs: fromStore(report.input.repairs_sha256)},
  {row: report.line, lotId, version, predecessor: previousManifest, issuerId, issuedOn});
  ensure(draft.manifest.artifacts.buyer_pack === report.pack_sha256, 'INTAKE_PACK_MISMATCH');
  return {envelope: signManifest(draft.manifest, privateKey), objects: draft.objects};
}

export function verifyEvidence(envelope, {anchor, read, python = true}) {
  const m = authenticate(envelope, anchor);
  const objects = Object.fromEntries(ARTIFACTS.map(kind => {
    const hash = m.artifacts[kind];
    if (hash === null) return [kind, null];
    const bytes = read(hash);
    ensure(Buffer.isBuffer(bytes) && sha(bytes) === hash, 'OBJECT_MISMATCH:' + kind);
    return [kind, bytes];
  }));
  validateMethod(parse(objects.methodology));
  const input = readInput({raw: objects.raw_csv, source: objects.source, mapping: objects.mapping, repairs: objects.repairs});
  ensure(input.canDistribute, 'SOURCE_RIGHTS_UNCONFIRMED');
  const row = mappedRows(input, true).find(item => item.line === m.row);
  ensure(row?.normalized && row.lot_id === m.lot_id && bytesOf(row.normalized).equals(objects.normalized), 'NORMALIZATION_MISMATCH');
  ensure(packBytes(row.normalized).equals(objects.buyer_pack), 'BUYER_PACK_BINDING_MISMATCH');
  const pack = parse(objects.buyer_pack);
  ensure(bytesOf(pack.valuation_receipt.result).equals(objects.valuation), 'VALUATION_BINDING_MISMATCH');
  const buyer = verifyBuyer(pack, {python});
  if (python) ensure(buyer.review_status === 'REPRODUCED_NOT_PURCHASE_APPROVAL', 'BUYER_REPLAY_FAILED');
  else ensure(Object.entries(buyer.checks).every(([kind, check]) => ['original', 'python'].includes(kind) || check.status === 'MATCH'), 'BUYER_REPLAY_FAILED');
  return {status: 'REPRODUCED', manifest_sha256: anchor.manifest_sha256, lot_id: m.lot_id, version: m.version,
    result: buyer.result, python: buyer.checks.python.code, formal_certification: false, market_quote: false};
}

export function readBundleObject(dir, hash) {
  ensure(HEX.test(hash), 'BAD_OBJECT_HASH');
  try { return readFileSync(join(dir, 'objects', hash)); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('OBJECT_MISSING:' + hash); throw error; }
}
