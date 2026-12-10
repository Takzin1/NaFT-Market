import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {verify,summary,sha} from '../src/verify.mjs';
const fixture=new URL('../../valuation/data/buyer-pack.v1.json',import.meta.url);
const raw=readFileSync(fixture);
const fresh=()=>JSON.parse(raw);
const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
const run=(path,...args)=>spawnSync(process.execPath,[cli,path,...args],{encoding:'utf8'});
test('committed pack exactly matches generator',()=>{
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('../build-pack.mjs',import.meta.url))],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);assert.equal(r.stdout,raw.toString());
});
test('normal: exact JS and independent Fraction, never approves purchase',()=>{
  const r=verify(fresh());
  assert.equal(r.review_status,'REPRODUCED_NOT_PURCHASE_APPROVAL');
  assert.equal(r.checks.evidence.status,'MATCH');assert.equal(r.checks.python.status,'MATCH');
  assert.equal(r.checks.original.status,'NOT_CHECKED');
  assert.deepEqual(r.result,{gross_jpy:'4500',expected_net_jpy:'4388',break_even_price_jpy_per_t:'0'});
  assert.equal(r.purchase_approval,'NOT_ASSESSED');assert.match(summary(r),/購入適否: 未評価/);
});
const cases=[
 ['missing evidence',p=>p.evidence.pop(),'completeness','MISSING',/再提出.*manifest/],
 ['changed bytes',p=>p.evidence[0].content+=' ','evidence','MISMATCH',/元データ/],
 ['version mismatch',p=>p.formula_version='2.0.0','version','MISMATCH',/対応する検証器/],
 ['wrong unit',p=>p.units.quantity_micro='tCO2e','units','MISMATCH',/micro_tCO2e/],
 ['changed result',p=>p.valuation_receipt.result.gross_jpy='9999','calculation','MISMATCH',/換算結果/],
 ['broken link',p=>p.preview_input.items[0].evidence_digest='a'.repeat(64),'evidence','MISMATCH',/参照/],
 ['unmarked price',p=>p.price_assumption.synthetic=false,'price','MISMATCH',/合成価格/]
];
for(const [name,change,key,expected,hint] of cases)test(name,()=>{
  const p=fresh();change(p);const r=verify(p);
  assert.equal(r.review_status,'REVIEW_REQUIRED');assert.equal(r.checks[key].status,expected);
  assert.match(r.checks[key].next,hint);assert.equal(r.purchase_approval,'NOT_ASSESSED');
  const dir=mkdtempSync(join(tmpdir(),'naft-buyer-'));
  try{const path=join(dir,'pack.json');writeFileSync(path,JSON.stringify(p));const c=run(path);
    assert.equal(c.status,1,c.stderr);assert.deepEqual(JSON.parse(c.stdout),r);
    const h=run(path,'--summary');assert.equal(h.status,1,h.stderr);assert.match(h.stdout,hint);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('CLI original hash match and mismatch, offline summary',()=>{
  const path=fileURLToPath(fixture), good=run(path,'--expected-sha256',sha(raw));
  assert.equal(good.status,0,good.stderr);assert.equal(JSON.parse(good.stdout).checks.original.status,'MATCH');
  const bad=run(path,'--expected-sha256','a'.repeat(64));assert.equal(bad.status,1);assert.equal(JSON.parse(bad.stdout).checks.original.status,'MISMATCH');
  const human=run(path,'--summary');assert.equal(human.status,0,human.stderr);assert.match(human.stdout,/4[35][08][08] 円/);
});
test('missing Python is not falsely reported as verified',()=>{
  const r=verify(fresh(),{python:false});assert.equal(r.checks.python.status,'NOT_CHECKED');assert.equal(r.review_status,'REVIEW_REQUIRED');
});
