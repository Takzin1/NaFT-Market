import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {insert,normalize,SOURCE} from '../src/ingest.mjs';
import {verify} from '../../buyer/src/verify.mjs';
const raw=readFileSync(new URL('../fixtures/lot.json',import.meta.url));
const csv=readFileSync(new URL('../fixtures/lot.csv',import.meta.url));
const patch=p=>Buffer.from(JSON.stringify({...JSON.parse(raw),...p}));
const run=fn=>{const dir=mkdtempSync(join(tmpdir(),'naft-ingestion-'));try{fn(dir,(b,format='json',source=SOURCE)=>insert(b,{source,format,dir}))}finally{rmSync(dir,{recursive:true,force:true})}};
test('insert to persisted pack and offline verifier',()=>run((dir,add)=>{
 const a=add(raw);assert.equal(a.status,'ACCEPTED');const r=verify(JSON.parse(readFileSync(a.pack_path)));
 assert.equal(r.review_status,'REPRODUCED_NOT_PURCHASE_APPROVAL');assert.equal(r.result.expected_net_jpy,'4388');
 const db=new DatabaseSync(join(dir,'index.sqlite'));try{assert.equal(db.prepare('SELECT count(*) n FROM receipts').get().n,1)}finally{db.close()}
}));
test('restart exact replay and CSV semantic deduplication',()=>run((_,add)=>{
 const a=add(raw),b=add(raw),c=add(csv,'csv');assert.equal(b.status,'DUPLICATE_RAW');assert.equal(c.status,'DUPLICATE_NORMALIZED');assert.equal(c.pack_hash,a.pack_hash);assert.notEqual(c.raw_hash,a.raw_hash)
}));
test('unknown source no raw or database retained',()=>run((dir,add)=>{
 assert.equal(add(raw,'json','unreviewed').status,'REJECTED');assert.equal(existsSync(join(dir,'index.sqlite')),false)
}));
test('invalid units/number/date/missing/duplicate keys quarantined',()=>run((_,add)=>{
 for(const b of [patch({quantity_tco2e:1.5}),patch({quantity_tco2e:'1500 kg'}),patch({as_of:'2026-02-30'}),patch({fee_bps:10001}),Buffer.from('{}'),Buffer.from(raw.toString().replace('"lot_id":','"lot_id":"SYN-X","lot_id":'))]){
  const a=add(b);assert.equal(a.status,'QUARANTINED');assert.equal(a.retained,false)
 }
}));
test('same lot with changed values quarantined, original stays',()=>run((_,add)=>{
 const a=add(raw);assert.equal(add(patch({price_jpy_per_t:'4000'})).reason,'LOT_CONFLICT_REVIEW_REQUIRED');assert.equal(add(raw).pack_hash,a.pack_hash)
}));
test('corrupted stored pack fails closed',()=>run((_,add)=>{
 const a=add(raw);writeFileSync(a.pack_path,'bad');assert.throws(()=>add(raw),/PACK_INTEGRITY/)
}));
test('format equivalence and size limit',()=>run((_,add)=>{
 assert.deepEqual(normalize(raw,'json'),normalize(csv,'csv'));assert.equal(add(Buffer.alloc(65537)).status,'REJECTED')
}));
