/**
 * Incremental impact engine (P83-C): node-level re-evaluation over an integer-valued dependency graph.
 *
 * Research engine for the market-only synthetic experiments (scripts/research/scale-experiment.mjs).
 * It is pure (no I/O, no clock) and is not on the MarketService command path: in the market, node-level
 * analysis arrives from NaFT Core as `naft-node-delta-event/1` and is decided by
 * packages/evidence-control-engine. This engine lets the same method be measured at 100–100k Claims
 * without NaFT, against an independent ground truth (scripts/research/lib/synthetic-world.mjs).
 *
 * Techniques (docs/INCREMENTAL_IMPACT_ANALYSIS.md):
 *   reverse index        CSR arrays from each node to the nodes that read it;
 *   dirty propagation    reachable nodes are processed once each, in topological rank order;
 *   semantic fingerprint a node is re-evaluated only when an input's value changed; if its own value
 *                        is unchanged the change stops there (cutoff) and only provenance moves on;
 *   provenance           two 32-bit lanes folded from evidence content (id, value, content, URI,
 *                        revocation) and rule versions (non-cryptographic, about 2^-64 per
 *                        comparison; the market's own records use SHA-256);
 *   content-addressed    optional cache keyed by node + provenance fingerprint, which covers evidence
 *   cache                versions, rule version and parameters and the whole dependency state;
 *   version-aware        a rule change bumps its version, so every dependent fingerprint and cache key
 *   invalidation         changes even when the value does not;
 *   declared inputs      each Claim declares its leaves and rule (its manifest); a changed leaf whose
 *                        declared Claims were not reached through the graph is reported as
 *                        GRAPH_INCOMPLETE (fail-safe), so a missing edge cannot narrow the impact;
 *   unknown changes      an unrecognised change type stops every Claim that declares its target, or
 *                        every Claim when the target is unknown.
 */
const KIND = Object.freeze({LEAF: 0, RULE: 1, DERIVED: 2, CLAIM: 3});
const OPS = Object.freeze({sum: 0, scale: 1, floor10: 2, clamp: 3});
export const CLAIM_STATUS = Object.freeze(['NONE', 'PASS', 'FAIL', 'MISSING_EVIDENCE']);
export const USED_RULE_PARAMS = Object.freeze(['factor', 'threshold', 'cap']);
export const KNOWN_CHANGES = Object.freeze(['evidence_meta', 'evidence_value', 'evidence_revoke', 'rule_param']);

const fmix = h => { h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; return h >>> 0; };
const mix = (h, x) => fmix((Math.imul(h ^ x, 0x9e3779b1) + 0x7f4a7c15) >>> 0);
const strHash = (s, seed) => { let h = seed >>> 0; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0; return fmix(h); };

export class IncrementalEngine {
  /**
   * spec: {leaves: [{id, value, content, uri, revoked}], rules: [{id, version, params}],
   *        derived: [{id, op, k, inputs}], claims: [{id, rule, inputs, declared, human}]}
   * options: cache (content-addressed cache on/off), cacheLimit, verifyDeclared, nodeWork (synthetic
   *          per-evaluation work units, to emulate expensive node evaluations; 0 = none)
   */
  constructor(spec, {cache = false, cacheLimit = 1 << 20, verifyDeclared = true, nodeWork = 0} = {}) {
    this.options = {cache, cacheLimit, verifyDeclared, nodeWork};
    const ids = [], kind = [], index = new Map();
    const add = (id, k) => { if (index.has(id)) throw new Error('DUPLICATE_NODE:' + id); index.set(id, ids.length); ids.push(id); kind.push(k); };
    for (const l of spec.leaves) add(l.id, KIND.LEAF);
    for (const r of spec.rules) add(r.id, KIND.RULE);
    for (const d of spec.derived) add(d.id, KIND.DERIVED);
    for (const c of spec.claims) add(c.id, KIND.CLAIM);
    const n = ids.length;
    this.n = n; this.ids = ids; this.index = index; this.kind = Uint8Array.from(kind);
    this.op = new Uint8Array(n); this.k = new Float64Array(n); this.ruleOf = new Int32Array(n).fill(-1); this.human = new Uint8Array(n);
    // Forward inputs (what a node reads) and leaf/rule data.
    const inputs = new Array(n);
    for (const d of spec.derived) { const i = index.get(d.id); if (!(d.op in OPS)) throw new Error('UNKNOWN_OP:' + d.op); this.op[i] = OPS[d.op]; this.k[i] = d.k || 0; inputs[i] = d.inputs.map(x => this.#idx(x)); }
    for (const c of spec.claims) { const i = index.get(c.id); this.ruleOf[i] = this.#idx(c.rule); this.human[i] = c.human ? 1 : 0; inputs[i] = c.inputs.map(x => this.#idx(x)); }
    this.inOff = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) this.inOff[i + 1] = this.inOff[i] + (inputs[i] ? inputs[i].length : 0);
    this.inIdx = new Int32Array(this.inOff[n]);
    for (let i = 0; i < n; i++) if (inputs[i]) this.inIdx.set(inputs[i], this.inOff[i]);
    // Reverse index: input -> readers, plus rule -> Claims.
    const outCount = new Int32Array(n);
    for (let e = 0; e < this.inIdx.length; e++) outCount[this.inIdx[e]]++;
    for (let i = 0; i < n; i++) if (this.ruleOf[i] >= 0) outCount[this.ruleOf[i]]++;
    this.outOff = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) this.outOff[i + 1] = this.outOff[i] + outCount[i];
    this.outIdx = new Int32Array(this.outOff[n]);
    const fill = this.outOff.slice(0, n);
    for (let i = 0; i < n; i++) {
      for (let e = this.inOff[i]; e < this.inOff[i + 1]; e++) this.outIdx[fill[this.inIdx[e]]++] = i;
      if (this.ruleOf[i] >= 0) this.outIdx[fill[this.ruleOf[i]]++] = i;
    }
    // Topological rank (Kahn). A cycle is refused.
    const indeg = new Int32Array(n);
    for (let i = 0; i < n; i++) indeg[i] = this.inOff[i + 1] - this.inOff[i] + (this.ruleOf[i] >= 0 ? 1 : 0);
    const order = new Int32Array(n); let head = 0, tail = 0;
    for (let i = 0; i < n; i++) if (indeg[i] === 0) order[tail++] = i;
    while (head < tail) { const u = order[head++]; for (let e = this.outOff[u]; e < this.outOff[u + 1]; e++) if (--indeg[this.outIdx[e]] === 0) order[tail++] = this.outIdx[e]; }
    if (tail !== n) throw new Error('DEPENDENCY_CYCLE');
    this.order = order; this.rank = new Int32Array(n);
    for (let r = 0; r < n; r++) this.rank[order[r]] = r;
    // Leaf and rule state.
    this.leafValue = new Float64Array(n); this.revoked = new Uint8Array(n); this.content = new Array(n); this.uri = new Array(n); this.version = new Uint32Array(n);
    for (const l of spec.leaves) { const i = index.get(l.id); this.leafValue[i] = l.value; this.revoked[i] = l.revoked ? 1 : 0; this.content[i] = l.content; this.uri[i] = l.uri; this.version[i] = 1; }
    this.params = new Array(n);
    for (const r of spec.rules) { const i = index.get(r.id); this.params[i] = Object.assign({}, r.params); this.version[i] = r.version; }
    // Declared inputs (Claim manifests), as a second, independent reverse index.
    const decl = new Map();
    for (const c of spec.claims) for (const x of c.declared) { const t = this.#idx(x); if (!decl.has(t)) decl.set(t, []); decl.get(t).push(index.get(c.id)); }
    this.declOff = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) this.declOff[i + 1] = this.declOff[i] + (decl.has(i) ? decl.get(i).length : 0);
    this.declIdx = new Int32Array(this.declOff[n]);
    for (const [t, list] of decl) this.declIdx.set(list, this.declOff[t]);
    this.claims = Int32Array.from(spec.claims.map(c => index.get(c.id)));
    // Derived state.
    this.value = new Float64Array(n); this.miss = new Uint8Array(n); this.status = new Uint8Array(n); this.fpA = new Uint32Array(n); this.fpB = new Uint32Array(n);
    this.reach = new Int32Array(n); this.sem = new Int32Array(n); this.epoch = 0;
    this.cache = cache ? new Map() : null; this.cacheStats = {hits: 0, misses: 0, evictions: 0};
    if (spec.leaves.some(l => !Number.isSafeInteger(l.value) || Math.abs(l.value) > 2 ** 31)) throw new Error('LEAF_VALUE_RANGE');
    this.sink = 0;
    this.recomputeAll();
  }
  #idx(id) { const i = this.index.get(id); if (i === undefined) throw new Error('UNKNOWN_NODE:' + id); return i; }

  /** Drop a fraction of reverse edges (fault injection: an incomplete dependency index). Forward inputs stay complete. */
  dropReverseEdges(fraction, rnd) {
    const keep = [], off = new Int32Array(this.n + 1); let dropped = 0;
    for (let u = 0; u < this.n; u++) {
      for (let e = this.outOff[u]; e < this.outOff[u + 1]; e++) { if (rnd() < fraction) { dropped++; continue; } keep.push(this.outIdx[e]); }
      off[u + 1] = keep.length;
    }
    this.outOff = off; this.outIdx = Int32Array.from(keep);
    return dropped;
  }

  #fp(u) {
    const kd = this.kind[u];
    let a, b;
    if (kd === KIND.LEAF) {
      // Content address of the evidence record: a revert to earlier content gives the earlier fingerprint.
      const v = this.leafValue[u], r = this.revoked[u];
      a = mix(mix(mix(mix(0x811c9dc5, u), strHash(this.content[u], 0x9747b28c)), strHash(this.uri[u], 0x5bd1e995)), mix(v, r));
      b = mix(mix(mix(mix(0x01000193, r), strHash(this.uri[u], 0x27d4eb2f)), strHash(this.content[u], 0x165667b1)), mix(u, v));
    } else if (kd === KIND.RULE) { a = mix(mix(0x811c9dc5, u), this.version[u]); b = mix(mix(0x01000193, this.version[u]), u); }
    else {
      a = mix(0x2545f491, u); a = mix(a, this.op[u]); a = mix(a, this.k[u]); b = mix(0x6b43a9b5, this.op[u]); b = mix(b, u);
      for (let e = this.inOff[u]; e < this.inOff[u + 1]; e++) { const x = this.inIdx[e]; a = mix(a, this.fpA[x]); b = mix(b, this.fpB[x]); }
      const r = this.ruleOf[u]; if (r >= 0) { a = mix(a, this.fpA[r]); b = mix(b, this.fpB[r]); }
    }
    this.fpA[u] = a; this.fpB[u] = b;
  }
  /** Evaluate one node from its inputs; returns true when its semantic value changed. */
  #evaluate(u) {
    const kd = this.kind[u];
    if (kd === KIND.RULE) return false;
    if (kd === KIND.LEAF) { const v = this.revoked[u] ? 0 : this.leafValue[u], m = this.revoked[u]; const ch = v !== this.value[u] || m !== this.miss[u]; this.value[u] = v; this.miss[u] = m; return ch; }
    let key = null;
    if (this.cache) {
      key = u + ':' + this.fpA[u] + ':' + this.fpB[u];
      const hit = this.cache.get(key);
      if (hit !== undefined) { this.cacheStats.hits++; return this.#store(u, hit[0], hit[1], hit[2]); }
      this.cacheStats.misses++;
    }
    let x = 0, m = 0;
    for (let e = this.inOff[u]; e < this.inOff[u + 1]; e++) { const i = this.inIdx[e]; x += this.value[i]; m |= this.miss[i]; }
    if (this.options.nodeWork) { let h = u; for (let w = 0; w < this.options.nodeWork; w++) h = mix(h, w); this.sink ^= h; }
    let v, s = 0;
    if (kd === KIND.DERIVED) {
      const k = this.k[u];
      switch (this.op[u]) { case 0: v = x; break; case 1: v = Math.floor(x * k / 100); break; case 2: v = Math.floor(x / 10) * 10; break; default: v = Math.min(Math.max(x, 0), k); }
    } else {
      const p = this.params[this.ruleOf[u]], q = Math.floor(x * p.factor / 100);
      s = m ? 3 : q >= p.threshold ? 1 : 2; v = s === 1 ? Math.min(q, p.cap) : 0;
    }
    if (key !== null) {
      if (this.cache.size >= this.options.cacheLimit) { this.cache.clear(); this.cacheStats.evictions++; }
      this.cache.set(key, [v, m, s]);
    }
    return this.#store(u, v, m, s);
  }
  #store(u, v, m, s) { const ch = v !== this.value[u] || m !== this.miss[u] || s !== this.status[u]; this.value[u] = v; this.miss[u] = m; this.status[u] = s; return ch; }

  /** Full evaluation from scratch in rank order (method B's computation; also the initial state). */
  recomputeAll() {
    for (let r = 0; r < this.n; r++) { const u = this.order[r]; this.#fp(u); this.#evaluate(u); }
  }

  claimSnapshot() {
    const c = this.claims, s = {status: new Uint8Array(c.length), value: new Float64Array(c.length), a: new Uint32Array(c.length), b: new Uint32Array(c.length)};
    for (let j = 0; j < c.length; j++) { const u = c[j]; s.status[j] = this.status[u]; s.value[j] = this.value[u]; s.a[j] = this.fpA[u]; s.b[j] = this.fpB[u]; }
    return s;
  }
  /** Full copy of mutable state, so that every method starts from the same base. */
  snapshot() {
    return {leafValue: this.leafValue.slice(), revoked: this.revoked.slice(), content: this.content.slice(), uri: this.uri.slice(), version: this.version.slice(), params: this.params.map(p => p && Object.assign({}, p)),
      value: this.value.slice(), miss: this.miss.slice(), status: this.status.slice(), fpA: this.fpA.slice(), fpB: this.fpB.slice()};
  }
  restore(s) {
    this.leafValue.set(s.leafValue); this.revoked.set(s.revoked); this.content = s.content.slice(); this.uri = s.uri.slice(); this.version.set(s.version); this.params = s.params.map(p => p && Object.assign({}, p));
    this.value.set(s.value); this.miss.set(s.miss); this.status.set(s.status); this.fpA.set(s.fpA); this.fpB.set(s.fpB);
  }

  /**
   * Apply changes to leaf and rule state only. Returns {seeds, semSeeds, unknown, noops}.
   * A change whose new state equals the old state is a no-op and seeds nothing.
   */
  #mutate(changes) {
    const seeds = [], semSeeds = new Set(), unknown = [];
    let noops = 0;
    for (const ch of changes) {
      const t = this.index.get(ch.id);
      if (!KNOWN_CHANGES.includes(ch.type) || t === undefined || (ch.type === 'rule_param') !== (this.kind[t] === KIND.RULE) || (ch.type !== 'rule_param' && this.kind[t] !== KIND.LEAF)) { unknown.push({change: ch, target: t === undefined ? -1 : t}); continue; }
      if (ch.type === 'rule_param') {
        const p = this.params[t];
        if (Object.prototype.hasOwnProperty.call(p, ch.param) && p[ch.param] === ch.value) { noops++; continue; }
        this.params[t] = Object.assign({}, p, {[ch.param]: ch.value}); this.version[t]++;
        seeds.push(t); if (USED_RULE_PARAMS.includes(ch.param)) semSeeds.add(t);
        continue;
      }
      let changed = false, semantic = false;
      if (ch.type === 'evidence_meta') { if (this.uri[t] !== ch.uri) { this.uri[t] = ch.uri; changed = true; } }
      else if (ch.type === 'evidence_value') {
        if (this.leafValue[t] !== ch.value) { this.leafValue[t] = ch.value; changed = semantic = true; }
        if (this.content[t] !== ch.content) { this.content[t] = ch.content; changed = true; }
      } else if (ch.type === 'evidence_revoke') { if (!this.revoked[t]) { this.revoked[t] = 1; changed = semantic = true; } }
      if (!changed) { noops++; continue; }
      this.version[t]++; seeds.push(t); if (semantic) semSeeds.add(t);
    }
    return {seeds, semSeeds, unknown, noops};
  }

  /**
   * Method D. Returns rows for reached Claims plus fail-safe rows, and work counters.
   * classification: SEMANTIC | PROVENANCE | UNKNOWN (fail-safe: GRAPH_INCOMPLETE, UNKNOWN_CHANGE, UNKNOWN_TARGET)
   */
  apply(changes) {
    const {seeds, semSeeds, unknown, noops} = this.#mutate(changes);
    const ep = ++this.epoch, reached = [];
    for (const s of seeds) if (this.reach[s] !== ep) { this.reach[s] = ep; reached.push(s); }
    for (let i = 0; i < reached.length; i++) { const u = reached[i]; for (let e = this.outOff[u]; e < this.outOff[u + 1]; e++) { const v = this.outIdx[e]; if (this.reach[v] !== ep) { this.reach[v] = ep; reached.push(v); } } }
    const order = Int32Array.from(reached).sort((x, y) => this.rank[x] - this.rank[y]);
    let recomputed = 0, cutoff = 0;
    const rows = new Map();
    for (const u of order) {
      this.#fp(u);
      const kd = this.kind[u];
      let dirty = false;
      if (kd === KIND.LEAF || kd === KIND.RULE) dirty = semSeeds.has(u);
      else { for (let e = this.inOff[u]; e < this.inOff[u + 1] && !dirty; e++) if (this.sem[this.inIdx[e]] === ep) dirty = true; if (!dirty && this.ruleOf[u] >= 0 && this.sem[this.ruleOf[u]] === ep) dirty = true; }
      if (dirty) {
        recomputed++;
        if (kd === KIND.RULE || this.#evaluate(u)) this.sem[u] = ep; else cutoff++;
      }
      if (kd === KIND.CLAIM) rows.set(u, {classification: this.sem[u] === ep ? 'SEMANTIC' : 'PROVENANCE', reason: this.sem[u] === ep ? (this.miss[u] ? 'EVIDENCE_REVOKED' : 'SEMANTIC_CHANGE') : 'PROVENANCE_ONLY'});
    }
    let incomplete = 0;
    if (this.options.verifyDeclared) for (const s of seeds) for (let e = this.declOff[s]; e < this.declOff[s + 1]; e++) {
      const c = this.declIdx[e];
      if (this.reach[c] !== ep) { incomplete++; this.reach[c] = ep; rows.set(c, {classification: 'UNKNOWN', reason: 'GRAPH_INCOMPLETE'}); }
    }
    // Claims reported GRAPH_INCOMPLETE were not recomputed; bring their state in line from scratch so later batches start correct.
    if (incomplete) this.recomputeAll();
    for (const {target} of unknown) {
      if (target < 0) { for (const c of this.claims) rows.set(c, {classification: 'UNKNOWN', reason: 'UNKNOWN_TARGET'}); continue; }
      for (let e = this.declOff[target]; e < this.declOff[target + 1]; e++) rows.set(this.declIdx[e], {classification: 'UNKNOWN', reason: 'UNKNOWN_CHANGE'});
    }
    return {rows, stats: {seeds: seeds.length, noops, unknown: unknown.length, reached: reached.length, recomputed, cutoff, incomplete}};
  }
  /** Method B: apply the same changes, then re-evaluate everything from scratch and compare every Claim. */
  applyFull(changes) {
    const before = this.claimSnapshot();
    const {unknown, noops} = this.#mutate(changes);
    const cache = this.cache; this.cache = null;          // B re-evaluates from scratch: no cache
    this.recomputeAll();
    this.cache = cache;
    const rows = new Map(), c = this.claims;
    for (let j = 0; j < c.length; j++) {
      const u = c[j];
      if (this.status[u] !== before.status[j] || this.value[u] !== before.value[j]) rows.set(u, {classification: 'SEMANTIC', reason: this.miss[u] ? 'EVIDENCE_REVOKED' : 'SEMANTIC_CHANGE'});
      else if (this.fpA[u] !== before.a[j] || this.fpB[u] !== before.b[j]) rows.set(u, {classification: 'PROVENANCE', reason: 'PROVENANCE_ONLY'});
    }
    // B cannot evaluate an unknown change type either; it stops the declared Claims like D does.
    for (const {target} of unknown) {
      if (target < 0) { for (const x of c) rows.set(x, {classification: 'UNKNOWN', reason: 'UNKNOWN_TARGET'}); continue; }
      for (let e = this.declOff[target]; e < this.declOff[target + 1]; e++) rows.set(this.declIdx[e], {classification: 'UNKNOWN', reason: 'UNKNOWN_CHANGE'});
    }
    return {rows, stats: {noops, unknown: unknown.length, recomputed: this.n}};
  }

  /** Method C: claim-level, from the declared manifests only (no graph, no recomputation, no cutoff). */
  applyClaimLevel(changes) {
    const {seeds, unknown, noops} = this.#mutate(changes), rows = new Map();
    for (const s of seeds) for (let e = this.declOff[s]; e < this.declOff[s + 1]; e++) rows.set(this.declIdx[e], {classification: 'AFFECTED', reason: 'CLAIM_INPUT_CHANGED'});
    for (const {target} of unknown) {
      if (target < 0) { for (const x of this.claims) rows.set(x, {classification: 'AFFECTED', reason: 'UNKNOWN_TARGET'}); continue; }
      for (let e = this.declOff[target]; e < this.declOff[target + 1]; e++) rows.set(this.declIdx[e], {classification: 'AFFECTED', reason: 'UNKNOWN_CHANGE'});
    }
    return {rows, stats: {seeds: seeds.length, noops, unknown: unknown.length}};
  }

  /** Turn the content-addressed cache on or off (an ablation switch for experiments). */
  setCache(on) { this.cache = on ? new Map() : null; this.cacheStats = {hits: 0, misses: 0, evictions: 0}; }
  claimId(u) { return this.ids[u]; }
  claimState(id) { const u = this.#idx(id); return {status: CLAIM_STATUS[this.status[u]], quantity: this.value[u]}; }
  memoryEstimateBytes() {
    let b = 0; for (const k of ['kind', 'op', 'k', 'ruleOf', 'human', 'inOff', 'inIdx', 'outOff', 'outIdx', 'order', 'rank', 'leafValue', 'revoked', 'version', 'declOff', 'declIdx', 'claims', 'value', 'miss', 'status', 'fpA', 'fpB', 'reach', 'sem']) b += this[k].byteLength;
    return b;
  }
}
