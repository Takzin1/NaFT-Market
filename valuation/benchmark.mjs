import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {evaluate,evaluateBatch,priceSweep} from './src/engine.mjs';
const base={quantity_micro:'100000000',price_jpy_per_t:'5000',probability_bps:9000,fee_bps:500,cost_jpy:'150000'};
const n=20000, repeats=11;
const prices=Array.from({length:n},(_,i)=>String(1000+i));
const rows=prices.map(price_jpy_per_t=>({...base,price_jpy_per_t}));
const repeated=Array.from({length:n},(_,i)=>rows[i%50]);
function compare(name,baseline,optimized) {
  assert.deepEqual(baseline(),optimized());
  for(let i=0;i<3;i++){baseline();optimized();}
  const a=[],b=[];const time=fn=>{const s=performance.now();fn();return performance.now()-s;};
  for(let i=0;i<repeats;i++){if(i%2){b.push(time(optimized));a.push(time(baseline));}else{a.push(time(baseline));b.push(time(optimized));}}
  const stats=x=>{const v=[...x].sort((a,b)=>a-b);return {median_ms:v[Math.floor(v.length/2)],p95_ms:v[Math.ceil(v.length*.95)-1],samples_ms:x};};
  const x=stats(a),y=stats(b);
  return {name,rows:n,baseline:x,optimized:y,median_speedup:x.median_ms/y.median_ms,exact_parity:true};
}
console.log(JSON.stringify({schema:'naft-valuation-benchmark/1',node:process.version,platform:process.platform,arch:process.arch,repeats,workload:'SYNTHETIC; valuation only, not MRV compiler or RPC',results:[
  compare('price_sweep_unique',()=>rows.map(evaluate),()=>priceSweep(base,prices)),
  compare('batch_50_unique',()=>repeated.map(evaluate),()=>evaluateBatch(repeated)),
  compare('batch_all_unique',()=>rows.map(evaluate),()=>evaluateBatch(rows))
]},null,2));
