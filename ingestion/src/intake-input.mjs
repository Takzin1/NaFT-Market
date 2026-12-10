import {sha} from '../../buyer/src/verify.mjs';
import {FIELDS, MAX_BYTES, normalize, SOURCE} from './ingest.mjs';
import {parseCsv} from './csv.mjs';

const UNIT = Object.freeze({quantity_tco2e: 'tCO2e', price_jpy_per_t: 'JPY/tCO2e', probability_bps: 'bps', fee_bps: 'bps', cost_jpy: 'JPY'});
const termsStates = ['ALLOWED', 'UNKNOWN', 'DENIED'];
export const HEX = /^[0-9a-f]{64}$/;
export const ensure = (condition, code) => { if (!condition) throw new Error(code); };
export const digest = value => sha(JSON.stringify(value));
const exact = (obj, keys, optional = []) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
  && keys.every(key => Object.hasOwn(obj, key)) && Object.keys(obj).every(key => keys.includes(key) || optional.includes(key));
export const text = value => typeof value === 'string' && value.trim().length > 0;
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export function bounded(bytes) {
  ensure(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_BYTES, 'SIZE_LIMIT');
  return bytes;
}
export function readJson(bytes) {
  bounded(bytes);
  try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new Error('JSON_INVALID'); }
}

export function readInput({raw, source, mapping, repairs = null}) {
  const metadata = readJson(source), config = readJson(mapping);
  ensure(exact(metadata, ['source_id', 'origin', 'acquired_on', 'provider', 'rights', 'data_version']) && metadata.source_id === SOURCE,
    'SOURCE_NOT_APPROVED');
  ensure([metadata.origin, metadata.provider, metadata.data_version].every(text) && date(metadata.acquired_on), 'SOURCE_METADATA');
  ensure(exact(metadata.rights, ['use', 'redistribution', 'terms']) &&
    [metadata.rights.use, metadata.rights.redistribution].every(value => termsStates.includes(value)) &&
    (metadata.rights.terms === null || text(metadata.rights.terms)), 'SOURCE_RIGHTS');
  const canDistribute = metadata.rights.use === 'ALLOWED' && metadata.rights.redistribution === 'ALLOWED' && text(metadata.rights.terms);
  ensure(exact(config, ['version', 'columns', 'units'], ['rights_column']) && text(config.version) && exact(config.columns, FIELDS) &&
    Object.values(config.columns).every(text) && new Set(Object.values(config.columns)).size === FIELDS.length, 'MAPPING_CONFIG');
  ensure(exact(config.units, ['version', 'fields']) && text(config.units.version) && exact(config.units.fields, Object.keys(UNIT)), 'UNIT_CONFIG');
  for (const [name, expected] of Object.entries(UNIT)) {
    const rule = config.units.fields[name];
    ensure(exact(rule, ['value'], ['column']) && rule.value === expected && (!Object.hasOwn(rule, 'column') || text(rule.column)), 'UNIT_CONFIG_' + name);
  }
  const {headers, rows} = parseCsv(bounded(raw));
  ensure(rows.length > 0, 'CSV_NO_ROWS');
  const unitColumns = Object.values(config.units.fields).flatMap(rule => rule.column ? [rule.column] : []);
  const reserved = [...unitColumns, ...(Object.hasOwn(config, 'rights_column') ? [config.rights_column] : [])];
  ensure(reserved.every(column => text(column) && !Object.values(config.columns).includes(column)), 'MAPPING_AUXILIARY_COLUMNS');
  ensure([...Object.values(config.columns), ...reserved].every(column => headers.includes(column)), 'CSV_MAPPED_HEADER_MISSING');
  const manifest = {raw_sha256: sha(raw), source_sha256: sha(source), mapping_sha256: sha(mapping),
    repairs_sha256: repairs ? sha(repairs) : null, source: metadata, mapping_version: config.version, unit_version: config.units.version};
  const replacements = new Map();
  if (repairs) {
    const patch = readJson(repairs);
    ensure(exact(patch, ['raw_sha256', 'mapping_sha256', 'rows']) && patch.raw_sha256 === manifest.raw_sha256 &&
      patch.mapping_sha256 === manifest.mapping_sha256 && Array.isArray(patch.rows) && patch.rows.length > 0, 'REPAIRS_INPUT_CHANGED');
    const validLines = new Set(rows.map(row => row.line));
    for (const item of patch.rows) {
      ensure(exact(item, ['line', 'cells']) && validLines.has(item.line) && !replacements.has(item.line) &&
        item.cells && typeof item.cells === 'object' && !Array.isArray(item.cells) && Object.keys(item.cells).length > 0 &&
        Object.entries(item.cells).every(([column, value]) => headers.includes(column) && column !== config.rights_column && typeof value === 'string'),
      'REPAIR_ROW_INVALID');
      replacements.set(item.line, item.cells);
    }
  }
  return {manifest, canDistribute, replacements, config, headers, rows};
}

export function mappedRows(input, applyRepairs) {
  const {rows, headers, config, replacements} = input;
  return rows.map(({line, cells}) => {
    const repair = applyRepairs ? replacements.get(line) : undefined;
    const values = Object.assign(Object.create(null), Object.fromEntries(headers.map((header, i) => [header, cells[i]])), repair);
    const incomplete = (reason, fields = []) => ({line, classification: 'INCOMPLETE', reason, fields});
    if (config.rights_column && values[config.rights_column] !== 'ALLOWED') {
      return incomplete(values[config.rights_column] === 'DENIED' ? 'ROW_RIGHTS_DENIED' : 'ROW_RIGHTS_UNKNOWN');
    }
    if (cells.length !== headers.length && !repair) return incomplete('CSV_FIELD_COUNT');
    if (cells.length > headers.length && !headers.every(header => Object.hasOwn(repair, header))) return incomplete('CSV_FIELD_COUNT');
    const fields = Object.entries(config.columns).filter(([, column]) => !text(values[column])).map(([name]) => name);
    if (fields.length) return incomplete('REQUIRED_FIELDS', fields);
    const mismatches = Object.entries(config.units.fields).filter(([, rule]) => rule.column && values[rule.column] !== rule.value).map(([name]) => name);
    if (mismatches.length) return incomplete('UNIT_MISMATCH', mismatches);
    const mapped = Object.fromEntries(FIELDS.map(name => [name, values[config.columns[name]]]));
    for (const name of ['probability_bps', 'fee_bps']) {
      if (!/^(0|[1-9][0-9]{0,4})$/.test(mapped[name])) return incomplete('INVALID_BPS', [name]);
      mapped[name] = Number(mapped[name]);
    }
    try {
      const normalized = normalize(Buffer.from(JSON.stringify(mapped)), 'json');
      return {line, lot_id: normalized.lot_id, normalized, normalized_sha256: digest(normalized), repaired: Boolean(repair)};
    } catch (error) {
      return incomplete(error.message);
    }
  });
}
