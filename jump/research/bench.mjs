import {cpus,release,platform} from 'node:os';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {hashValue} from '../../provenance/src/manifest.mjs';
import {ClaimIndex,modes,dependencies} from '../src/delta.mjs';
import {inspect,defaults} from '../src/agriculture.mjs';
import {sensitivity} from '../src/economics.mjs';

const quick=process.argv.includes('--quick');
const seed=20261216, runs=quick?1:3, sizes=quick?[1000]:[1000,10000,100000];
const claim=inspect(defaults()),base=dependencies(claim,null,false);
const output={seed,runs,sizes,node:process.version,platform:platform(),release:release(),cpu:cpus()[0].model,
  measure:'Independent baseline snapshots. Plan + recompute compact claim projection (no signature, IO or Python). RSS sampled after run.',
  sensitivity:sensitivity(claim),builds:[],rows:[]};

// Independent reference uses all post-change inputs and integer arithmetic, no index or planner.
function oracle(row,event) {
  const d={...row.deps};
  if(d[event.key]===event.from)d[event.key]=event.to;
  const pass=row.days-d.threshold>=0;
  const q=pass?BigInt(row.area)*BigInt(d.factor===base.factor?750:650)/10n:0n;
  return [d.evidence,d.field,d.formula,d.factor,d.method,d.approval,d.eligibility,pass,q].join('|');
}
function replay(row,event) {
  const get=k=>event?.key===k && event.from===row.deps[k]?event.to:row.deps[k];
  const ok=row.days>=get('threshold');
  const micro=ok?Math.floor(row.area*(get('factor')===base.factor?750:650)*1000/10000):0;
  return ['evidence','field','formula','factor','method','approval','eligibility'].map(get).concat(ok,micro).join('|');
}
for(const n of sizes) {
  let state=seed;
  const rand=()=>((state=Math.imul(state,1664525)+1013904223>>>0)/4294967296);
  const rows=Array.from({length:n},(_,i)=>({id:String(i),days:5+Math.floor(rand()*12),area:10000+Math.floor(rand()*40000),
    deps:{...base,evidence:hashValue(['raw',i]),field:hashValue(['plot',Math.floor(i/10)])}}));
  const start=performance.now(),index=new ClaimIndex(rows);
  output.builds.push({n,indexMs:performance.now()-start,rss:process.memoryUsage().rss});
  const before=rows.map(r=>replay(r));
  const focal=rows[Math.floor(rand()*n)];
  const local={key:'evidence',from:focal.deps.evidence,to:hashValue('replacement')};
  const events=[local,{key:'field',from:focal.deps.field,to:hashValue('plot update')},
    {key:'threshold',from:7,to:9},{key:'factor',from:base.factor,to:hashValue('650')}];
  for(const event of events) {
    const after=rows.map(r=>oracle(r,event));
    const truth=new Set(rows.filter((r,i)=>before[i]!==after[i]).map(r=>r.id));
    assert(truth.size>0);
    for(let trial=0;trial<runs;trial++)for(let j=0;j<4;j++){
      const mode=modes[(j+trial)%4];
      const t=performance.now();
      const {recheck,invalidate}=index.plan(event,mode);
      const selected=performance.now();
      const result=recheck.map(id=>replay(rows[id],event));
      const end=performance.now();
      const rss=process.memoryUsage().rss;
      let tp=0;
      recheck.forEach((id,i)=>{assert.equal(result[i],after[id]);if(truth.has(id))tp++;});
      const fn=truth.size-tp,fp=recheck.length-tp;
      assert.equal(fn,0);
      if(mode==='semantic')assert.equal(fp,0);
      output.rows.push({n,trial,event:event.key,mode,planMs:selected-t,replayMs:end-selected,totalMs:end-t,rss,
        selected:recheck.length,invalidated:invalidate.length,tp,fp,fn,precision:tp/recheck.length,
        recall:tp/truth.size,fpRate:n===truth.size?null:fp/(n-truth.size)});
    }
  }
  // Execute mixed traces against independent baseline snapshots, not cumulative mutations.
  for(const every of [1,5,10]) for(const mode of modes) {
    const start=performance.now();
    let visits=0,checksum=0;
    for(let i=1;i<=10;i++){
      const event=i%every===0?events[2]:local;
      for(const id of index.plan(event,mode).recheck){
        checksum+=replay(rows[id],event).length;
        visits++;
      }
    }
    (output.mixed??=[]).push({n,mode,methodEvents:10/every,totalEvents:10,ms:performance.now()-start,visits,checksum});
  }
}
console.log(JSON.stringify(output,null,2));
