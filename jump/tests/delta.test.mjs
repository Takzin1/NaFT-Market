import test from 'node:test';
import assert from 'node:assert/strict';
import {ClaimIndex,modes,dependencies} from '../src/delta.mjs';
import {inspect,defaults} from '../src/agriculture.mjs';
import {hashValue} from '../../provenance/src/manifest.mjs';
test('all roles: full projection oracle vs indexed plan, approval invalidated even on silent threshold change',()=>{
  const deps=dependencies(inspect(defaults()),null,false);
  const nodes=Array.from({length:41},(_,i)=>({id:String(i),days:i%15,deps:{...deps,field:hashValue(i%4)}}));
  const index=new ClaimIndex(nodes);
  function oracle(n,patch) {
    const {threshold,...rest}={...n.deps,...patch};
    return JSON.stringify([rest,n.days-threshold>=0]);
  }
  for(const key of Object.keys(deps)) for(let i=0;i<24;i++){
    const from=nodes[i].deps[key],to=key==='threshold'?i:hashValue(i);
    const expected=nodes.filter(n=>oracle(n)!==oracle(n,n.deps[key]===from?{[key]:to}:{})).map(n=>n.id);
    for(const mode of modes) {
      const {recheck,invalidate}=index.plan({key,from,to},mode);
      assert(expected.every(id=>recheck.includes(id)));
      if(mode==='semantic') assert.deepEqual(recheck.sort(),expected.sort());
      assert.deepEqual(invalidate.sort(),nodes.filter(n=>n.deps[key]===from && from!==to).map(n=>n.id).sort());
    }
  }
  assert.throws(()=>index.plan({key:'approval',from:hashValue('unknown'),to:deps.approval}),/REFERENCE/);
  assert.throws(()=>new ClaimIndex([nodes[0],nodes[0]]),/BAD_CLAIM/);
});
