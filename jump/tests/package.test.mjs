import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {inspect,defaults,fixture} from '../src/agriculture.mjs';
import {issue,verifyPackage} from '../src/package.mjs';
import {openStorage} from '../../ingestion/src/storage.mjs';
const decision=JSON.parse(fixture('review.json')).decision;
test('approval pin, immutable corrections, idempotence and JS/Python reproduction',t=>{
  const dir=mkdtempSync('/tmp/jump-test-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const input=defaults(),first=issue(dir,input,decision);
  const retry=issue(dir,input,decision);
  assert.equal(JSON.stringify(retry),JSON.stringify(first));
  const renamed={...input,source:{...input.source,activity:'SYN-OTHER'},
    raw:Buffer.from(String(input.raw).replaceAll('SYN-A1','SYN-OTHER'))};
  assert.throws(()=>issue(dir,renamed,{...decision,scope:inspect(renamed).scope}),/PLOT_OVERLAP/);
  const changed={...input,raw:Buffer.from(String(input.raw).replace('20000','10000'))};
  assert.throws(()=>issue(dir,changed,decision),/REINSPECT/);
  const next={...decision,scope:inspect(changed).scope};
  assert.throws(()=>issue(dir,changed,next),/CORRECTION/);
  const second=issue(dir,changed,next,decision.scope);
  const {db}=openStorage(dir,{readOnly:true});
  assert.equal(db.prepare('select count(*) n from jump').get().n,2);db.close();
  assert.equal(second.envelope.manifest.history.length,2);
  assert.throws(()=>verifyPackage(second.envelope,first.anchor),/PIN/);
  for(const {envelope,anchor} of [first,retry,second]){
    const py=()=>JSON.parse(execFileSync('python3',['jump/verify.py',dir+'/p',dir+'/a'],{stdio:['ignore','pipe','pipe']}));
    writeFileSync(dir+'/p',JSON.stringify(envelope));
    writeFileSync(dir+'/a',JSON.stringify(anchor));
    const result=verifyPackage(envelope,anchor);
    assert.equal(result.grossJPY,envelope===second.envelope?'2250':'4500');
    assert.deepEqual(py(),result);
    const altered=structuredClone(envelope);
    altered.manifest.market.eligible=true;
    writeFileSync(dir+'/p',JSON.stringify(altered));
    assert.throws(py,/PIN_MISMATCH/);
    assert.throws(()=>verifyPackage(altered,anchor),/PIN/);
    altered.manifest.market.eligible=false;
    altered.signature.value='AA==';
    assert.throws(()=>verifyPackage(altered,anchor),/SIGNATURE/);
  }
});
