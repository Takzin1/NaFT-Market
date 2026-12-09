/**
 * Minimal ABI coder for the research contracts: unsigned integers, bool, address, bytes32, string/bytes and tuples of
 * static types. Enough for these contracts and nothing more; it rejects what it does not support instead of guessing.
 */
import {keccak_256} from '@noble/hashes/sha3.js';

const enc = new TextEncoder(), dec = new TextDecoder();
export const toHex = bytes => '0x' + Buffer.from(bytes).toString('hex');
export const fromHex = hex => Uint8Array.from(Buffer.from(String(hex).replace(/^0x/, ''), 'hex'));
export const keccakHex = input => toHex(keccak_256(typeof input === 'string' ? enc.encode(input) : input));
const word = n => { if (n < 0n || n >= 1n << 256n) throw new Error('ABI_INTEGER_OUT_OF_RANGE'); return n.toString(16).padStart(64, '0'); };
const isDynamic = t => t.type === 'string' || t.type === 'bytes';
const typeString = t => t.type === 'tuple' ? '(' + t.components.map(typeString).join(',') + ')' : t.type;
export const signatureOf = item => item.name + '(' + item.inputs.map(typeString).join(',') + ')';

function encodeStatic(t, v) {
  if (/^uint(8|16|32|64|128|256)?$/.test(t.type)) {
    const bits = BigInt(t.type.slice(4) || 256), n = BigInt(v);
    if (n < 0n || n >= 1n << bits) throw new Error('ABI_INTEGER_OUT_OF_RANGE:' + t.type);
    return word(n);
  }
  if (t.type === 'bool') return word(v ? 1n : 0n);
  if (t.type === 'address') { const h = String(v).toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(h)) throw new Error('ABI_ADDRESS_INVALID'); return h.slice(2).padStart(64, '0'); }
  if (t.type === 'bytes32') { const h = String(v).toLowerCase(); if (!/^0x[0-9a-f]{64}$/.test(h)) throw new Error('ABI_BYTES32_INVALID'); return h.slice(2); }
  if (t.type === 'tuple' && !t.components.some(isDynamic)) return t.components.map((c, i) => encodeStatic(c, Array.isArray(v) ? v[i] : v[c.name])).join('');
  throw new Error('ABI_TYPE_UNSUPPORTED:' + t.type);
}
function encodeDynamic(t, v) {
  const bytes = t.type === 'string' ? enc.encode(v) : fromHex(v);
  return word(BigInt(bytes.length)) + Buffer.from(bytes).toString('hex').padEnd(Math.ceil(bytes.length / 32) * 64, '0');
}
export function encode(types, values) {
  if (types.length !== values.length) throw new Error('ABI_ARITY');
  const headSize = types.reduce((n, t) => n + (isDynamic(t) ? 32 : t.type === 'tuple' ? 32 * t.components.length : 32), 0);
  let head = '', tail = '';
  types.forEach((t, i) => {
    if (isDynamic(t)) { head += word(BigInt(headSize + tail.length / 2)); tail += encodeDynamic(t, values[i]); }
    else head += encodeStatic(t, values[i]);
  });
  return head + tail;
}
function decodeStatic(t, hex, at) {
  const w = hex.slice(at * 2, at * 2 + 64);
  if (/^uint/.test(t.type)) return [BigInt('0x' + w), 32];
  if (t.type === 'bool') return [BigInt('0x' + w) === 1n, 32];
  if (t.type === 'address') return ['0x' + w.slice(24), 32];
  if (t.type === 'bytes32') return ['0x' + w, 32];
  if (t.type === 'tuple' && !t.components.some(isDynamic)) {
    const out = {}; let used = 0;
    for (const c of t.components) { const [v, n] = decodeStatic(c, hex, at + used); out[c.name] = v; used += n; }
    return [out, used];
  }
  throw new Error('ABI_TYPE_UNSUPPORTED:' + t.type);
}
export function decode(types, data) {
  const hex = typeof data === 'string' ? data.replace(/^0x/, '') : Buffer.from(data).toString('hex');
  const out = []; let at = 0;
  for (const t of types) {
    if (isDynamic(t)) {
      const offset = Number(BigInt('0x' + hex.slice(at * 2, at * 2 + 64))), length = Number(BigInt('0x' + hex.slice(offset * 2, offset * 2 + 64)));
      const bytes = fromHex(hex.slice(offset * 2 + 64, offset * 2 + 64 + length * 2));
      out.push(t.type === 'string' ? dec.decode(bytes) : toHex(bytes)); at += 32;
    } else { const [v, n] = decodeStatic(t, hex, at); out.push(v); at += n; }
  }
  return out;
}
/** Revert data: custom errors by selector against the given ABIs, Error(string), or the raw hex. */
export function decodeRevert(returnValue, abis) {
  const hex = toHex(returnValue);
  if (hex.length < 10) return {name: 'EMPTY_REVERT'};
  const selector = hex.slice(0, 10);
  if (selector === '0x08c379a0') return {name: 'Error', args: decode([{type: 'string'}], hex.slice(10))};
  for (const abi of abis) for (const e of abi.filter(x => x.type === 'error')) if (keccakHex(signatureOf(e)).slice(0, 10) === selector) return {name: e.name, args: decode(e.inputs, hex.slice(10))};
  return {name: 'UNKNOWN_REVERT', data: hex};
}
export function decodeLog(abis, log) {
  const [address, topics, data] = log, topic0 = toHex(topics[0] || new Uint8Array());
  for (const abi of abis) for (const e of abi.filter(x => x.type === 'event')) {
    if (keccakHex(signatureOf(e)) !== topic0) continue;
    const indexed = e.inputs.filter(i => i.indexed), plain = e.inputs.filter(i => !i.indexed);
    const values = decode(plain, toHex(data)), args = {};
    indexed.forEach((inp, i) => { args[inp.name] = decodeStatic(inp, toHex(topics[i + 1]).slice(2), 0)[0]; });
    plain.forEach((inp, i) => { args[inp.name] = values[i]; });
    return {address: toHex(address), event: e.name, args};
  }
  return {address: toHex(address), event: null, topics: topics.map(toHex), data: toHex(data)};
}
/** A label such as DVP-000001 as bytes32 (ASCII, right-padded). Reversible, so the listener needs no lookup table for it. */
export const labelToBytes32 = label => { if (!/^[A-Za-z0-9-]{1,32}$/.test(label)) throw new Error('LABEL_INVALID'); return '0x' + Buffer.from(label, 'ascii').toString('hex').padEnd(64, '0'); };
export const bytes32ToLabel = b => Buffer.from(b.replace(/^0x/, '').replace(/(00)+$/, ''), 'hex').toString('ascii');
