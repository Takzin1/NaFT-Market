import {ArtifactDependents} from '../../provenance/src/graph.mjs';
import {ensure,hashValue} from '../../provenance/src/manifest.mjs';

// Dependencies of the single-activity projection. Every change also fences the old approval.
// Only the threshold predicate, never an absolute identity or content binding, can be elided.
const keys=['evidence','field','formula','factor','method','approval','eligibility','threshold'];
export function dependencies(c,approval,eligibility) {
  const m=c.method;
  return {
    evidence:hashValue([c.source,c.format,c.evidence.map(r=>r.rawHash)]),field:hashValue([c.source.field,c.inputs.area]),
    formula:hashValue(m.formula),factor:hashValue(m.factors),method:c.methodHash,
    approval:hashValue(approval),eligibility:hashValue(eligibility),threshold:m.factors.extension
  };
}
export const modes=['full','naive','incremental','semantic'];
function check(key,value) {
  ensure(keys.includes(key) && (key==='threshold' ? Number.isSafeInteger(value)&&value>=0 :
    typeof value==='string' && /^[a-f0-9]{64}$/.test(value)), 'INVALID_NODE');
}
export class ClaimIndex {
  #claims=new Map();
  #index=new ArtifactDependents();
  constructor(claims) {
    for (const {id,days,deps} of claims) {
      ensure(typeof id==='string' && id && !this.#claims.has(id) && Number.isSafeInteger(days)
        && Object.keys(deps).length===keys.length,'BAD_CLAIM');
      for(const key of keys) check(key,deps[key]);
      const node={id,days,deps:{...deps}};
      this.#claims.set(id,node);
      this.#index.update({lot_id:id,artifacts:Object.fromEntries(keys.map(k=>[k,hashValue([k,deps[k]])]))},true);
    }
  }
  // Pure plan for an immutable baseline. Never apply a decision to a successor snapshot.
  plan({key,from,to},mode='semantic') {
    check(key,from); check(key,to);
    ensure(modes.includes(mode),'UNKNOWN_MODE');
    const indexed=mode==='incremental'||mode==='semantic';
    const ids=indexed?this.#index.get(hashValue([key,from])):this.#claims.keys();
    const recheck=[],invalidate=[];
    let found=false;
    for (const id of ids) {
      const node=this.#claims.get(id);
      const hit=node.deps[key]===from;
      found ||= hit;
      if(hit && from!==to) invalidate.push(id);
      if(mode==='full' || (hit && (mode==='naive' || (from!==to &&
        (mode!=='semantic' || key!=='threshold' || (node.days>=from)!==(node.days>=to)))))) recheck.push(id);
    }
    ensure(found,'UNKNOWN_REFERENCE');
    return {recheck,invalidate};
  }
}
