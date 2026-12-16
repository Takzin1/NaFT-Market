// Run against a clean, separately checked-out Core #136. No code generation or patched oracle.
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const root=require('node:path').resolve(process.argv[2]);
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const commit=git('rev-parse','HEAD');
assert.equal(commit,'28c5edcb9b249eb37ac0351dbcaaea22a5259f0b');
assert.equal(git('status','--porcelain','--untracked-files=no'),'');
require(root+'/scripts/lib/evidence-intel-load.cjs').loadEvidenceIntel();
const {impactMatrix,semanticView}=require(root+'/tests/lib/impact-matrix.cjs');
const causes={},rows=[];
for(const c of impactMatrix()){
  const oracle=canonicalize(semanticView(c.before,c.oldPack))!==canonicalize(semanticView(c.after,c.newPack));
  const legacy=analyzeImpact([c.before],c.change,c.registry).claims[0].requires_reverification;
  const ctx={packs:c.registry,factors:EI_FACTOR_REGISTRY};
  const {classification}=eiApplyChange(eiBuild([c.before],ctx),c.change,ctx).delta.claims[0];
  assert.equal(classification==='SEMANTIC_CHANGE',oracle,c.label);
  if(oracle) assert(legacy);
  if(legacy && !oracle){
    const key=c.group+'/'+c.label.split('/')[0];
    causes[key]=(causes[key]||0)+1;
  }
  rows.push([c.group,c.label,oracle,legacy,classification]);
}
assert.equal(rows.length,614);
assert.equal(Object.values(causes).reduce((a,b)=>a+b),107);
console.log(JSON.stringify({commit,causes,columns:['group','variant','oracle','legacy','core136'],rows},null,1));
