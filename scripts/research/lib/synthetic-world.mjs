/**
 * Market-only synthetic evidence world for the scaling experiment (P84). Research tooling only.
 *
 * Nothing here comes from NaFT Core; it is a separate, declared model, so results from it are
 * reported apart from the Core-derived experiment. The semantics are written out in
 * docs/SCALABILITY_REPORT.md and re-implemented independently in tests/oracle/continuum_oracle.py.
 *
 * Semantics (integers only):
 *   leaf      value v (0..999), content, uri, revoked; a revoked leaf reads as 0 and marks "missing"
 *   derived   x = sum of inputs; sum: x, scale: floor(x*k/100), floor10: floor(x/10)*10, clamp: min(max(x,0),k)
 *   claim     x = sum of inputs; q = floor(x*factor/100); status = MISSING_EVIDENCE if any input is
 *             missing, else PASS if q >= threshold, else FAIL; quantity = PASS ? min(q, cap) : 0
 *   decision projection = (status, quantity); provenance = SHA-256 over every transitive leaf
 *   (id, value, content, uri, revoked), every transitive derived node (id, op, k, inputs) and the rule
 *   (id, version, params).
 * Labels: SEMANTIC when the projection differs, PROVENANCE when only provenance differs, NONE otherwise.
 *
 * The ground truth below evaluates every Claim recursively from the world description. It does not
 * use the engine, its reverse index or its fingerprints.
 */
import {createHash} from 'node:crypto';
import {prng} from './naft-core.mjs';

export const STRUCTURES = Object.freeze(['independent', 'shared', 'high_degree', 'deep', 'multi_asset', 'multi_producer']);
const pad = i => String(i).padStart(6, '0');
const DEEP_OPS = [['scale', 110], ['floor10', 0], ['clamp', 5000], ['scale', 95]];

export function generateWorld({structure, n, seed = 1, depth = 6, humanRate = 0.05}) {
  if (!STRUCTURES.includes(structure)) throw new Error('UNKNOWN_STRUCTURE:' + structure);
  const rnd = prng((seed * 7919 + n * 31 + STRUCTURES.indexOf(structure)) >>> 0);
  const leaves = [], derived = [], claims = [], assets = [];
  const rules = [{id: 'rule:M1', version: 1, params: {factor: 73, threshold: 40, cap: 100000, unused: 0}}, {id: 'rule:M2', version: 1, params: {factor: 100, threshold: 40, cap: 100000, unused: 0}}];
  const leaf = id => { leaves.push({id, value: Math.floor(rnd() * 1000), content: 'c:' + id + ':1', uri: 'urn:syn:' + id, revoked: false}); return id; };
  const pool = [];
  if (structure === 'shared') for (let j = 0, size = Math.max(2, Math.ceil(n / 2)); j < size; j++) pool.push(leaf('sh:' + pad(j)));
  if (structure === 'high_degree') { leaf('hub:0'); derived.push({id: 'hubf:0', op: 'floor10', k: 0, inputs: ['hub:0']}); }
  const assetsPer = structure === 'multi_asset' ? 3 : 1, producersPer = structure === 'multi_producer' ? 5 : 1;
  for (let i = 0; i < n; i++) {
    const cid = 'claim:' + pad(i), rule = i % 2 ? 'rule:M2' : 'rule:M1';
    const own = [leaf('ev:' + pad(i) + ':0'), leaf('ev:' + pad(i) + ':1')];
    let inputs = own.slice(), declared = own.slice();
    if (structure === 'shared') {
      const a = pool[(i * 7 + 1) % pool.length]; let b = pool[(i * 13 + 5) % pool.length]; if (b === a) b = pool[(i * 13 + 6) % pool.length];
      inputs = own.concat([a, b]); declared = own.concat([a, b]);
    } else if (structure === 'high_degree') { inputs = own.concat(['hubf:0']); declared = own.concat(['hub:0']); }
    else if (structure === 'deep') {
      let prev = own[0];
      for (let d = 1; d <= depth; d++) { const [op, k] = DEEP_OPS[(d - 1) % DEEP_OPS.length], id = 'd:' + pad(i) + ':' + d; derived.push({id, op, k, inputs: [prev]}); prev = id; }
      inputs = [prev, own[1]];
    }
    claims.push({id: cid, rule, inputs, declared: declared.concat([rule]), human: rnd() < humanRate});
    for (let a = 0; a < assetsPer; a++) {
      const qty = 10 + Math.floor(rnd() * 51), price = 1000 + 100 * Math.floor(rnd() * 21);
      assets.push({id: 'asset:' + pad(i) + ':' + a, claim: cid, notional_jpy: qty * price, open_settlements: rnd() < 0.3 ? 1 : 0,
        unpaid_payouts_jpy: Array.from({length: producersPer}, () => 1000 + Math.floor(rnd() * 9000))});
    }
  }
  return {structure, n, seed, depth, spec: {leaves, rules, derived, claims}, assets};
}

// ------------------------------------------------------------------------------- changes
const own0 = i => 'ev:' + pad(i) + ':0';
/** Per-claim batch: `ratio` of the Claims, one change each, family drawn per Claim. */
export function changeBatch(world, {ratio, seed, mix = 'mixed'}) {
  const n = world.n, rnd = prng((seed * 104729 + Math.round(ratio * 1e6)) >>> 0), k = Math.max(1, Math.round(n * ratio));
  const idx = Array.from({length: n}, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  const leafById = new Map(world.spec.leaves.map(l => [l.id, l])), claimById = new Map(world.spec.claims.map(c => [c.id, c]));
  const out = [], used = new Set();
  for (const i of idx.slice(0, k).sort((a, b) => a - b)) {
    let target = own0(i);
    if (world.structure === 'shared' && rnd() < 0.5) { const c = claimById.get('claim:' + pad(i)); target = c.inputs[2 + Math.floor(rnd() * 2)]; }
    if (used.has(target)) target = own0(i);
    used.add(target);
    const l = leafById.get(target), r = rnd();
    const family = mix !== 'mixed' ? mix : r < 0.3 ? 'META' : r < 0.55 ? 'VALUE_SMALL' : r < 0.75 ? 'VALUE_LARGE' : r < 0.85 ? 'REVOKE' : 'NOOP';
    out.push(leafChange(l, family, rnd));
  }
  return out;
}
export function leafChange(l, family, rnd = () => 0.5) {
  switch (family) {
    case 'META': return {type: 'evidence_meta', id: l.id, uri: l.uri + '#relocated'};
    case 'VALUE_SMALL': return {type: 'evidence_value', id: l.id, value: l.value + 1 + Math.floor(rnd() * 3), content: l.content + ':rev'};
    case 'VALUE_LARGE': return {type: 'evidence_value', id: l.id, value: l.value + 300, content: l.content + ':rev'};
    case 'REVOKE': return {type: 'evidence_revoke', id: l.id};
    case 'NOOP': return {type: 'evidence_meta', id: l.id, uri: l.uri};
    default: throw new Error('UNKNOWN_FAMILY:' + family);
  }
}
/** The inverse of a batch on the original world (for the revert scenario). */
export function revertBatch(world, batch) {
  const leafById = new Map(world.spec.leaves.map(l => [l.id, l]));
  return batch.filter(c => c.type !== 'evidence_revoke').map(c => { const l = leafById.get(c.id); return c.type === 'evidence_meta' ? {type: 'evidence_meta', id: l.id, uri: l.uri} : {type: 'evidence_value', id: l.id, value: l.value, content: l.content}; });
}
export function globalChange(world, family) {
  const hub = world.spec.leaves.find(l => l.id === 'hub:0');
  switch (family) {
    case 'RULE_UNUSED': return [{type: 'rule_param', id: 'rule:M1', param: 'unused', value: 5}];
    case 'RULE_FACTOR': return [{type: 'rule_param', id: 'rule:M1', param: 'factor', value: 74}];
    case 'HUB_SMALL': return [{type: 'evidence_value', id: 'hub:0', value: Math.floor(hub.value / 10) * 10 + (hub.value + 1) % 10, content: hub.content + ':rev'}];
    case 'HUB_LARGE': return [{type: 'evidence_value', id: 'hub:0', value: hub.value + 500, content: hub.content + ':rev'}];
    // An event type the engine does not know. The world still changes (the ground truth applies it as a value change).
    case 'UNKNOWN_TYPE': return [{type: 'x_vendor_patch', id: own0(0), value: 999, content: 'c:vendor'}];
    // An event about a node the market has never seen: the world does not change; a safe engine still cannot rule anything out.
    case 'UNKNOWN_TARGET': return [{type: 'evidence_value', id: 'ev:not-in-graph', value: 1, content: 'c:x'}];
    default: throw new Error('UNKNOWN_FAMILY:' + family);
  }
}

// ------------------------------------------------------------------------------- ground truth
/** Copy-on-write application to the world description (independent of the engine). */
export function applyToWorld(spec, changes) {
  const leaves = new Map(spec.leaves.map(l => [l.id, l])), rules = new Map(spec.rules.map(r => [r.id, r]));
  for (const ch of changes) {
    if (ch.type === 'rule_param') {
      const r = rules.get(ch.id); if (!r) continue;
      if (Object.prototype.hasOwnProperty.call(r.params, ch.param) && r.params[ch.param] === ch.value) continue;
      rules.set(ch.id, {id: r.id, version: r.version + 1, params: Object.assign({}, r.params, {[ch.param]: ch.value})});
      continue;
    }
    const l = leaves.get(ch.id); if (!l) continue;       // unknown node: nothing in the world changes
    if (ch.type === 'evidence_meta') leaves.set(l.id, Object.assign({}, l, {uri: ch.uri}));
    else if (ch.type === 'evidence_value' || ch.type === 'x_vendor_patch') leaves.set(l.id, Object.assign({}, l, {value: ch.value, content: ch.content}));
    else if (ch.type === 'evidence_revoke') leaves.set(l.id, Object.assign({}, l, {revoked: true}));
  }
  return {leaves: [...leaves.values()], rules: [...rules.values()], derived: spec.derived, claims: spec.claims};
}
/** Evaluate every Claim from scratch: {claim_id -> {status, quantity, provenance}}. */
export function evaluateWorld(spec) {
  const leaves = new Map(spec.leaves.map(l => [l.id, l])), derived = new Map(spec.derived.map(d => [d.id, d])), rules = new Map(spec.rules.map(r => [r.id, r]));
  const memo = new Map();
  const value = id => {
    const l = leaves.get(id);
    if (l) return l.revoked ? [0, true] : [l.value, false];
    if (memo.has(id)) return memo.get(id);
    const d = derived.get(id); let x = 0, m = false;
    for (const i of d.inputs) { const [v, mm] = value(i); x += v; m = m || mm; }
    const v = d.op === 'sum' ? x : d.op === 'scale' ? Math.floor(x * d.k / 100) : d.op === 'floor10' ? Math.floor(x / 10) * 10 : Math.min(Math.max(x, 0), d.k);
    const r = [v, m]; memo.set(id, r); return r;
  };
  const collect = (id, outL, outD) => {
    if (leaves.has(id)) { outL.add(id); return; }
    const d = derived.get(id); outD.add(id); for (const i of d.inputs) collect(i, outL, outD);
  };
  const out = new Map();
  for (const c of spec.claims) {
    let x = 0, m = false;
    for (const i of c.inputs) { const [v, mm] = value(i); x += v; m = m || mm; }
    const rule = rules.get(c.rule), q = Math.floor(x * rule.params.factor / 100);
    const status = m ? 'MISSING_EVIDENCE' : q >= rule.params.threshold ? 'PASS' : 'FAIL', quantity = status === 'PASS' ? Math.min(q, rule.params.cap) : 0;
    const L = new Set(), D = new Set(); for (const i of c.inputs) collect(i, L, D);
    const prov = JSON.stringify({leaves: [...L].sort().map(id => { const l = leaves.get(id); return [l.id, l.value, l.content, l.uri, l.revoked]; }),
      derived: [...D].sort().map(id => { const d = derived.get(id); return [d.id, d.op, d.k, d.inputs]; }), rule: [rule.id, rule.version, Object.entries(rule.params).sort()]});
    out.set(c.id, {status, quantity, provenance: createHash('sha256').update(prov).digest('hex')});
  }
  return out;
}
export function labelWorld(before, after) {
  const labels = new Map();
  for (const [id, b] of before) { const a = after.get(id); labels.set(id, a.status !== b.status || a.quantity !== b.quantity ? 'SEMANTIC' : a.provenance !== b.provenance ? 'PROVENANCE' : 'NONE'); }
  return labels;
}
