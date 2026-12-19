/**
 * Merkle tree over SHA-256 with the RFC 6962 (Certificate Transparency) structure:
 * leaf = SHA-256(0x00 || data), node = SHA-256(0x01 || left || right), and the tree over n leaves
 * splits at the largest power of two smaller than n. Domain separation keeps a leaf from being
 * read as an inner node. Leaves here are the 32-byte SHA-256 digests of evidence objects, given as
 * hex, in the order the caller fixes (callers sort by a stable id first).
 */
import {createHash} from 'node:crypto';
import {fail} from './errors.mjs';
import {HEX64} from './canonical.mjs';

const h = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const LEAF = Buffer.from([0]), NODE = Buffer.from([1]);
export const EMPTY_ROOT = createHash('sha256').update(Buffer.alloc(0)).digest('hex');

function leafHash(hex) { if (!HEX64.test(hex)) fail('MERKLE_LEAF_NOT_SHA256', 400); return h(LEAF, Buffer.from(hex, 'hex')); }
const split = n => { let k = 1; while (k * 2 < n) k *= 2; return k; };
function root(leaves) {
  if (leaves.length === 1) return leaves[0];
  const k = split(leaves.length);
  return h(NODE, root(leaves.slice(0, k)), root(leaves.slice(k)));
}
export function merkleRoot(hexLeaves) {
  if (!Array.isArray(hexLeaves)) fail('MERKLE_LEAVES_INVALID', 400);
  if (!hexLeaves.length) return EMPTY_ROOT;
  return root(hexLeaves.map(leafHash)).toString('hex');
}
/** Audit path for leaf `index` (RFC 6962 §2.1.1), as hex siblings from the leaf upwards. */
export function merkleProof(hexLeaves, index) {
  if (!Number.isInteger(index) || index < 0 || index >= hexLeaves.length) fail('MERKLE_INDEX_INVALID', 400);
  const path = [];
  (function walk(leaves, m) {
    if (leaves.length <= 1) return;
    const k = split(leaves.length);
    if (m < k) { walk(leaves.slice(0, k), m); path.push(root(leaves.slice(k)).toString('hex')); }
    else { walk(leaves.slice(k), m - k); path.push(root(leaves.slice(0, k)).toString('hex')); }
  })(hexLeaves.map(leafHash), index);
  return path;
}
/** Recompute the root from one leaf, its index, the tree size and its audit path (RFC 6962 §2.1.1). */
export function verifyMerkleProof(leafHex, index, size, path, expectedRoot) {
  if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size || !Array.isArray(path)) return false;
  if (!path.every(p => typeof p === 'string' && HEX64.test(p))) return false;
  let fn = index, sn = size - 1, r;
  try { r = leafHash(leafHex); } catch { return false; }
  for (const p of path) {
    if (sn === 0) return false;
    const sib = Buffer.from(p, 'hex');
    if (fn % 2 === 1 || fn === sn) {
      r = h(NODE, sib, r);
      if (fn % 2 === 0) while (fn % 2 === 0 && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else r = h(NODE, r, sib);
    fn >>= 1; sn >>= 1;
  }
  return sn === 0 && r.toString('hex') === expectedRoot;
}
