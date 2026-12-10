import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {insert,SOURCE} from '../ingestion/src/ingest.mjs';
import {verify} from '../buyer/src/verify.mjs';
import assert from 'node:assert/strict';
const dir=mkdtempSync(join(tmpdir(),'naft-green-shift-'));
try {
 const raw=readFileSync(new URL('../ingestion/fixtures/lot.json',import.meta.url));
 const added=insert(raw,{source:SOURCE,format:'json',dir});
 assert.equal(added.status,'ACCEPTED');
 const pack=JSON.parse(readFileSync(added.pack_path));
 console.log(JSON.stringify({step:'INGEST',status:added.status,lot_id:added.lot_id,quantity:pack.valuation_receipt.scenario.quantity_micro,price_assumption:pack.price_assumption,raw_hash:added.raw_hash,pack_hash:added.pack_hash}));
 const cases=[['NORMAL',p=>{}],['MISSING_EVIDENCE',p=>p.evidence.pop()],['MODIFIED_EVIDENCE',p=>p.evidence[0].content+=' '],['WRONG_FORMULA_VERSION',p=>p.formula_version='2.0.0']];
 for (const [name,change] of cases){
  const input=structuredClone(pack);change(input);
  const result=verify(input);
  assert.equal(result.review_status,name==='NORMAL'?'REPRODUCED_NOT_PURCHASE_APPROVAL':'REVIEW_REQUIRED');
  console.log(JSON.stringify({step:name,status:result.review_status,result:result.result,checks:Object.fromEntries(Object.entries(result.checks).map(([k,v])=>[k,{status:v.status,code:v.code}])),purchase_approval:result.purchase_approval}));
 }
}finally{rmSync(dir,{recursive:true,force:true})}
