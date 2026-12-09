import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {evaluate,evaluateBatch,priceSweep,fromMRVPreview,VERSION} from '../src/engine.mjs';
const load = p=>JSON.parse(readFileSync(new URL(p,import.meta.url)));
const dataset=load('../data/scenarios.v1.json'), cases=dataset.cases;
const base=cases[0].input;
test('versioned golden cases',()=>{
  assert.equal(VERSION,dataset.formula_version);
  for(const c of cases) assert.deepEqual(evaluate(c.input),c.expected,c.id);
});
test('reject invalid numeric, range, missing and extra fields',()=>{
  for(const patch of [{quantity_micro:'-1'},{quantity_micro:1},{price_jpy_per_t:'1e3'},{fee_bps:10001},{probability_bps:NaN},{cost_jpy:'01'},{extra:true}])
    assert.throws(()=>evaluate({...base,...patch}));
  const {cost_jpy,...missing}=base;assert.throws(()=>evaluate(missing));
});
test('optimized batch and sweep preserve exact outputs',()=>{
  const rows=cases.map(c=>c.input);
  assert.deepEqual(evaluateBatch([...rows,...rows]),[...rows,...rows].map(evaluate));
  const prices=['0','1','4999','5000','999999999999999999'];
  assert.deepEqual(priceSweep(base,prices),prices.map(p=>evaluate({...base,price_jpy_per_t:p})));
  assert.throws(()=>priceSweep(base,['-1']));
  assert.throws(()=>evaluateBatch([base,{...base,fee_bps:10001}]));
});
test('independent Python Fraction oracle, golden + generated cases',()=>{
  let seed=17;const next=()=>seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  const rows=[...cases.map(c=>c.input),...Array.from({length:500},()=>({quantity_micro:String(next()*1000),price_jpy_per_t:String(next()%30001),probability_bps:next()%10001,fee_bps:next()%10001,cost_jpy:String(next())}))];
  const run=spawnSync('python3',[fileURLToPath(new URL('../oracle.py',import.meta.url))],{input:JSON.stringify(rows),encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);assert.deepEqual(rows.map(evaluate),JSON.parse(run.stdout));
});
test('existing MRV preview, blocked lot exclusion and deterministic receipt',()=>{
  const fixture=load('../../ieee/fixtures/ieee-tokenization-synthetic-v1.json');
  const {quantity_micro,...assumptions}=base;
  const a=fromMRVPreview(fixture,assumptions);
  assert.equal(a.scenario.quantity_micro,'2500000');
  assert.equal(a.source_package_hash,fixture.source_package_hash);
  assert.equal(a.production_mint_authorized,false);
  assert.deepEqual(a,fromMRVPreview(fixture,assumptions));
  assert.throws(()=>fromMRVPreview({...fixture,formal_certification:true},assumptions));
  assert.throws(()=>fromMRVPreview(fixture,{...assumptions,quantity_micro:'9'}));
  const research={schema:fixture.schema,mode:'RESEARCH_ESTIMATE',source_package_hash:fixture.source_package_hash,formal_certification:false,certified_tco2e:null,research_estimate_tco2e:'0.125'};
  assert.equal(fromMRVPreview(research,assumptions).scenario.quantity_micro,'125000');
});
test('result immutable and no cache across changing assumptions',()=>{
  const [a,b]=evaluateBatch([base,{...base,price_jpy_per_t:'6000'}]);
  assert.notDeepEqual(a,b);assert.ok(Object.isFrozen(a));
  assert.deepEqual(evaluateBatch([base])[0],evaluate(base));
});
