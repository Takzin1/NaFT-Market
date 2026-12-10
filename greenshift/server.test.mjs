import test from 'node:test';
import assert from 'node:assert/strict';
import {createDemoServer} from './server.mjs';
test('real local HTTP demo scenarios and assets',async t=>{
 const server=createDemoServer();
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base='http://127.0.0.1:'+server.address().port;
 for(const path of ['/','/app.js','/style.css']){const r=await fetch(base+path);assert.equal(r.status,200);assert.ok(r.headers.get('content-security-policy'));await r.text();}
 const good=await (await fetch(base+'/api/normal')).json();
 assert.equal(good.report.review_status,'REPRODUCED_NOT_PURCHASE_APPROVAL');
 assert.equal(good.report.result.expected_net_jpy,'4388');
 assert.equal(good.report.checks.python.status,'MATCH');
 assert.equal(good.report.purchase_approval,'NOT_ASSESSED');
 for(const [scenario,key,status] of [['missing','completeness','MISSING'],['modified','evidence','MISMATCH'],['version','version','MISMATCH'],['unit','units','MISMATCH']]){
  const r=await (await fetch(base+'/api/'+scenario)).json();
  assert.equal(r.report.review_status,'REVIEW_REQUIRED');assert.equal(r.report.checks[key].status,status);
  assert.equal(r.report.purchase_approval,'NOT_ASSESSED');
 }
 assert.equal((await fetch(base+'/api/unknown')).status,404);
 assert.equal((await fetch(base+'/api/normal',{method:'POST'})).status,405);
 assert.equal((await fetch(base+'/api/normal?override=1')).status,404);
 const again=await (await fetch(base+'/api/normal')).json();assert.deepEqual(again,good);
});
