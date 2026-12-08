/**
 * Minimal JSON-schema subset used for request validation and for generating OpenAPI.
 * Supported: type object/string/integer/boolean/array, properties, required,
 * additionalProperties:false (always), enum, pattern, maxLength, minLength, minimum,
 * maximum, items, maxItems, minItems. Unknown keywords are a programming error.
 */
import {fail} from './errors.mjs';

const KEYWORDS = new Set(['type', 'properties', 'required', 'enum', 'pattern', 'maxLength', 'minLength', 'minimum', 'maximum', 'items', 'maxItems', 'minItems', 'description', 'format', 'nullable', 'additionalProperties']);

export function validate(schema, value, path = 'body') {
  for (const k of Object.keys(schema)) if (!KEYWORDS.has(k)) fail('INTERNAL_SCHEMA_KEYWORD:' + k, 500);
  if (value === null && schema.nullable) return;
  if (value === undefined) fail('INVALID_INPUT:' + path + ':REQUIRED', 400);
  const t = schema.type;
  if (t === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT:' + path + ':OBJECT', 400);
    const props = schema.properties || {};
    for (const k of Object.keys(value)) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) {
        if (schema.additionalProperties === true) continue;
        fail('INVALID_INPUT:' + path + '.' + k + ':UNKNOWN_FIELD', 400);
      }
    }
    for (const k of schema.required || []) if (value[k] === undefined) fail('INVALID_INPUT:' + path + '.' + k + ':REQUIRED', 400);
    for (const [k, s] of Object.entries(props)) if (value[k] !== undefined) validate(s, value[k], path + '.' + k);
    return;
  }
  if (t === 'array') {
    if (!Array.isArray(value)) fail('INVALID_INPUT:' + path + ':ARRAY', 400);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail('INVALID_INPUT:' + path + ':MAX_ITEMS', 400);
    if (schema.minItems !== undefined && value.length < schema.minItems) fail('INVALID_INPUT:' + path + ':MIN_ITEMS', 400);
    value.forEach((v, i) => validate(schema.items, v, path + '[' + i + ']'));
    return;
  }
  if (t === 'string') {
    if (typeof value !== 'string') fail('INVALID_INPUT:' + path + ':STRING', 400);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail('INVALID_INPUT:' + path + ':MAX_LENGTH', 400);
    if (schema.minLength !== undefined && value.length < schema.minLength) fail('INVALID_INPUT:' + path + ':MIN_LENGTH', 400);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail('INVALID_INPUT:' + path + ':PATTERN', 400);
  } else if (t === 'integer') {
    if (!Number.isSafeInteger(value)) fail('INVALID_INPUT:' + path + ':INTEGER', 400);
    if (schema.minimum !== undefined && value < schema.minimum) fail('INVALID_INPUT:' + path + ':MINIMUM', 400);
    if (schema.maximum !== undefined && value > schema.maximum) fail('INVALID_INPUT:' + path + ':MAXIMUM', 400);
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') fail('INVALID_INPUT:' + path + ':BOOLEAN', 400);
  } else fail('INTERNAL_SCHEMA_TYPE', 500);
  if (schema.enum && !schema.enum.includes(value)) fail('INVALID_INPUT:' + path + ':ENUM', 400);
}

// Reusable fragments
export const S = Object.freeze({
  decimal: (maxDecimals = 18) => ({type: 'string', pattern: '^(0|[1-9][0-9]{0,30})(\\.[0-9]{1,' + maxDecimals + '})?$', maxLength: 60}),
  hex64: {type: 'string', pattern: '^[0-9a-f]{64}$'},
  id: prefix => ({type: 'string', pattern: '^' + prefix + '-[0-9]{6,}$', maxLength: 40}),
  text: (max = 200) => ({type: 'string', minLength: 1, maxLength: max}),
  key: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'}
});
