import {ARTIFACTS, HEX, ensure, validateManifest, hashValue} from './manifest.mjs';

const parents = Object.freeze({
  raw_csv: [], source: [], mapping: [], repairs: ['raw_csv', 'mapping'],
  normalized: ['raw_csv', 'source', 'mapping', 'repairs'],
  methodology: [], buyer_pack: ['normalized', 'methodology'], valuation: ['buyer_pack']
});

/** A typed content graph. A digest appearing in two roles has two typed vertices. */
export function provenanceGraph(manifests, {superseded = [], revoked = new Set()} = {}) {
  const nodes = new Map(), edges = new Map();
  const add = (kind, hash) => {
    const id = kind + ':' + hash;
    nodes.set(id, {id, kind, sha256: hash, ...(revoked.has(hash) ? {revoked: true} : {})});
    return id;
  };
  const link = (source, target) => edges.set(source + '>' + target, {source, target});
  for (const m of manifests) {
    validateManifest(m);
    const root = add('manifest', hashValue(m));
    const ids = Object.fromEntries(ARTIFACTS.filter(kind => m.artifacts[kind])
      .map(kind => [kind, add(kind, m.artifacts[kind])]));
    for (const [kind, id] of Object.entries(ids)) {
      for (const parent of parents[kind]) if (ids[parent]) link(ids[parent], id);
      link(id, root);
    }
    if (m.previous_manifest_sha256) link(add('manifest', m.previous_manifest_sha256), root);
  }
  for (const [oldHash, newHash] of superseded) {
    const source = add('methodology', oldHash), target = add('methodology', newHash);
    edges.set(source + '~' + target, {source, target, relation: 'superseded_by'});
  }
  return {schema: 'naft-provenance-graph/1', nodes: [...nodes.values()], edges: [...edges.values()]};
}

/** Active-root reachability index for the direct artifact-to-manifest edges in the graph. */
export class ArtifactDependents {
  #roots = new Map();
  update(manifest, add) {
    for (const hash of new Set(Object.values(manifest.artifacts))) {
      if (hash === null) continue;
      let roots = this.#roots.get(hash);
      if (add && !roots) { roots = new Set(); this.#roots.set(hash, roots); }
      if (add) roots.add(manifest.lot_id);
      else {
        roots.delete(manifest.lot_id);
        if (!roots.size) this.#roots.delete(hash);
      }
    }
  }
  get(hash) {
    ensure(typeof hash === 'string' && HEX.test(hash), 'EVENT_HASH_INVALID');
    return [...(this.#roots.get(hash) ?? [])].sort();
  }
}
