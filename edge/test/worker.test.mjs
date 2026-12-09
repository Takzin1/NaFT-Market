import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import worker from '../src/worker.mjs';
const token='a'.repeat(32), snapshot='1'.repeat(40), path='valuation/data/scenarios.v1.json';
const bytes=new TextEncoder().encode('{"test":true}');
const hash=createHash('sha256').update(bytes).digest('hex');
const row={sha256:hash,byte_count:bytes.length,object_key:'sha256/'+hash,rights:'SYNTHETIC_RESEARCH_ONLY'};
const env={API_TOKEN:token,DB:{prepare(sql){return{bind(...args){assert.equal(args[0],snapshot);if(args.length>1)assert.equal(args[1],path);return {first:async()=>row,all:async()=>({results:[row]})};}};}},DATA:{get:async()=>({size:bytes.length,arrayBuffer:async()=>bytes.buffer})}};
const req=(url,opts={},auth=true)=>new Request('https://naft.invalid'+url,{...opts,headers:{...(auth?{authorization:'Bearer '+token}:{}),...opts.headers}});
const url='/v1/dataset?snapshot='+snapshot+'&path='+encodeURIComponent(path);
test('health and fail-closed bearer gate',async()=>{
  assert.equal((await worker.fetch(req('/health',{},false),{})).status,200);
  assert.equal((await worker.fetch(req(url,{},false),env)).status,401);
  assert.equal((await worker.fetch(req(url),{})).status,401);
});
test('valuation parity and explicit non-certification',async()=>{
  const r=await worker.fetch(req('/v1/valuation',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({quantity_micro:'100000000',price_jpy_per_t:'5000',probability_bps:9000,fee_bps:500,cost_jpy:'150000'})}),env);
  assert.equal(r.status,200);const j=await r.json();assert.equal(j.result.expected_net_jpy,'277500');assert.equal(j.production_mint_authorized,false);
});
test('oversized and malformed bodies rejected',async()=>{
  for(const [body,status] of [['x'.repeat(5000),413],['{}',400]]){
    assert.equal((await worker.fetch(req('/v1/valuation',{method:'POST',headers:{'content-type':'application/json'},body}),env)).status,status);
  }
});
test('versioned manifest and content read-back hash',async()=>{
  const l=await worker.fetch(req('/v1/datasets?snapshot='+snapshot),env);assert.equal(l.status,200);
  const r=await worker.fetch(req(url),env);assert.equal(r.status,200);assert.equal(r.headers.get('x-naft-sha256'),hash);assert.equal(await r.text(),'{"test":true}');
});
test('corruption or storage errors fail closed',async()=>{
  const bad={...env,DATA:{get:async()=>({size:bytes.length,arrayBuffer:async()=>new Uint8Array(bytes.length).buffer})}};
  assert.equal((await worker.fetch(req(url),bad)).status,502);
  assert.equal((await worker.fetch(req(url),{...env,DB:{prepare(){throw Error('sensitive');}}})).status,503);
});
