/**
 * Evidence dependency graph (P83-A) — pure data structure, no clock, no I/O.
 *
 * Edges point from a dependency to its dependent (the same direction as NaFT's
 * naft-provenance-1 and naft-evidence-graph-1): `evidence -> package -> claim -> asset -> order`.
 * A reverse dependency index (dependency -> dependents) is kept up to date on every change, so
 * the dependents of a changed node are found by walking outgoing edges without a full scan.
 *
 * The graph never decides alone that something is unaffected: `validate()` reports cycles,
 * dangling references, unknown node or edge types and inconsistent successor links, and
 * callers treat an invalid or incomplete graph as "scope unknown" (fail safe).
 */
import {hashObject} from '../shared/canonical.mjs';

export const NODE_TYPES = Object.freeze([
  'METHODOLOGY', 'METHODOLOGY_CLAUSE', 'EMISSION_FACTOR', 'PARAMETER', 'EVIDENCE', 'EVIDENCE_PACKAGE', 'FIELD_REFERENCE', 'ACTIVITY', 'DERIVED',
  'CLAIM', 'ENVIRONMENTAL_ASSET', 'ORDER', 'TRADE', 'SETTLEMENT', 'DISTRIBUTION', 'PAYOUT_INSTRUCTION', 'RETIREMENT', 'HUMAN_ATTESTATION'
]);
export const EDGE_TYPES = Object.freeze(['derives_from', 'depends_on', 'verifies', 'references', 'supersedes', 'allocated_to', 'settled_by', 'governed_by']);
const NODE_SET = new Set(NODE_TYPES), EDGE_SET = new Set(EDGE_TYPES);

export class DependencyGraph {
  constructor() {
    this.nodes = new Map();          // id -> {id, type, version, hash, status, tenant, updated_at, source, reason}
    this.out = new Map();            // dependency id -> Map(dependent id -> edge type)   (reverse dependency index)
    this.in = new Map();             // dependent id -> Map(dependency id -> edge type)
    this.edgeCount = 0;
    this.revision = 0;               // bumped on every change; used as a cache key
  }
  addNode(node) {
    if (!node || typeof node.id !== 'string' || !node.id) throw new Error('GRAPH_NODE_ID_REQUIRED');
    const prev = this.nodes.get(node.id);
    this.nodes.set(node.id, Object.freeze(Object.assign({version: null, hash: null, status: null, tenant: null, updated_at: null, source: null, reason: null}, prev || {}, node)));
    if (!this.out.has(node.id)) this.out.set(node.id, new Map());
    if (!this.in.has(node.id)) this.in.set(node.id, new Map());
    this.revision++;
    return this.nodes.get(node.id);
  }
  updateNode(id, patch) {
    const prev = this.nodes.get(id);
    if (!prev) throw new Error('GRAPH_UNKNOWN_NODE:' + id);
    this.nodes.set(id, Object.freeze(Object.assign({}, prev, patch)));
    this.revision++;
    return this.nodes.get(id);
  }
  /** Edge from `from` (dependency) to `to` (dependent). Endpoints may be added later; validate() reports them if never added. */
  addEdge(from, to, type) {
    if (!this.out.has(from)) this.out.set(from, new Map());
    if (!this.in.has(to)) this.in.set(to, new Map());
    if (!this.out.get(from).has(to)) this.edgeCount++;
    this.out.get(from).set(to, type);
    this.in.get(to).set(from, type);
    this.revision++;
  }
  removeEdge(from, to) {
    if (this.out.has(from) && this.out.get(from).delete(to)) { this.in.get(to).delete(from); this.edgeCount--; this.revision++; }
  }
  removeNode(id) {
    for (const to of [...(this.out.get(id) || new Map()).keys()]) this.removeEdge(id, to);
    for (const from of [...(this.in.get(id) || new Map()).keys()]) this.removeEdge(from, id);
    this.out.delete(id); this.in.delete(id); this.nodes.delete(id); this.revision++;
  }
  dependents(id) { return [...(this.out.get(id) || new Map()).keys()]; }
  dependencies(id) { return [...(this.in.get(id) || new Map()).keys()]; }
  get size() { return this.nodes.size; }

  /**
   * Every node reachable from `seeds` along dependency -> dependent edges, with one shortest path
   * per node (for explanations). `follow(edgeType, fromNode, toNode)` can stop the walk on an edge.
   */
  traceDependents(seeds, {follow = null, maxNodes = Infinity} = {}) {
    const parent = new Map(), queue = [], unknownSeeds = [];
    for (const s of seeds) {
      if (!this.nodes.has(s) && !this.out.has(s)) { unknownSeeds.push(s); continue; }
      if (!parent.has(s)) { parent.set(s, null); queue.push(s); }
    }
    for (let i = 0; i < queue.length && parent.size <= maxNodes; i++) {
      const id = queue[i];
      for (const [to, type] of this.out.get(id) || new Map()) {
        if (parent.has(to)) continue;
        if (follow && !follow(type, this.nodes.get(id), this.nodes.get(to))) continue;
        parent.set(to, {from: id, type});
        queue.push(to);
      }
    }
    const pathTo = id => { const p = []; for (let c = id; c !== undefined && c !== null;) { const e = parent.get(c); p.unshift(e ? {node: c, via: e.type} : {node: c, via: null}); c = e ? e.from : null; } return p; };
    return {reached: queue, unknown_seeds: unknownSeeds, truncated: parent.size > maxNodes, pathTo};
  }
  /** Structural checks. A non-empty result means the graph must not be used to narrow a stop. */
  validate() {
    const problems = [];
    for (const [id, n] of this.nodes) if (!NODE_SET.has(n.type)) problems.push({code: 'UNKNOWN_NODE_TYPE', node: id, type: n.type});
    for (const [from, outs] of this.out) for (const [to, type] of outs) {
      if (!this.nodes.has(from)) problems.push({code: 'DANGLING_DEPENDENCY', node: from, dependent: to});
      if (!this.nodes.has(to)) problems.push({code: 'DANGLING_DEPENDENT', node: to, dependency: from});
      if (!EDGE_SET.has(type)) problems.push({code: 'UNKNOWN_EDGE_TYPE', from, to, type});
    }
    for (const [id] of this.nodes) if (!(this.out.get(id) || new Map()).size && !(this.in.get(id) || new Map()).size) problems.push({code: 'ORPHAN_NODE', node: id});
    // Successor links: a node may be superseded by at most one successor, and never by itself through a chain.
    for (const [id] of this.nodes) {
      const succ = [...(this.out.get(id) || new Map())].filter(([, t]) => t === 'supersedes').map(([to]) => to);
      if (succ.length > 1) problems.push({code: 'MULTIPLE_SUCCESSORS', node: id, successors: succ});
    }
    // Cycles (iterative three-colour DFS).
    const colour = new Map();
    for (const start of this.nodes.keys()) {
      if (colour.get(start)) continue;
      const stack = [[start, [...(this.out.get(start) || new Map()).keys()], 0]];
      colour.set(start, 1);
      while (stack.length) {
        const top = stack[stack.length - 1];
        if (top[2] >= top[1].length) { colour.set(top[0], 2); stack.pop(); continue; }
        const next = top[1][top[2]++];
        const c = colour.get(next);
        if (c === 1) { problems.push({code: 'CYCLE', node: next, via: top[0]}); continue; }
        if (!c && this.nodes.has(next)) { colour.set(next, 1); stack.push([next, [...(this.out.get(next) || new Map()).keys()], 0]); }
      }
    }
    return {ok: problems.length === 0, problems, nodes: this.nodes.size, edges: this.edgeCount};
  }
  /** Content-addressed digest of the whole graph (sorted), for audit records and cache keys. */
  digest() {
    const nodes = [...this.nodes.values()].map(n => [n.id, n.type, n.version, n.hash, n.status]).sort((a, b) => a[0] < b[0] ? -1 : 1);
    const edges = [];
    for (const [from, outs] of this.out) for (const [to, type] of outs) edges.push([from, to, type]);
    edges.sort((a, b) => (a[0] + '\u0000' + a[1]) < (b[0] + '\u0000' + b[1]) ? -1 : 1);
    return hashObject({nodes, edges});
  }
}
