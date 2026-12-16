import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {sha} from '../../buyer/src/verify.mjs';
import {ensure, exact, hashValue} from '../../provenance/src/manifest.mjs';

export const fixture = name => readFileSync(new URL('../fixtures/' + name, import.meta.url));
export const defaults = () => ({raw:fixture('rice.csv'), format:'csv', source:JSON.parse(fixture('source.json')), pdf:null});
const registry = new Map();
for (const name of ['method','method-2']) {
  const pack = JSON.parse(fixture(name+'.json'));
  ensure(!registry.has(pack.version), 'VERSION_COLLISION');
  registry.set(pack.version, pack);
}
export function methodology(version='1.0') {
  ensure(registry.has(version), 'CONFIG_REQUIRED');
  return structuredClone(registry.get(version));
}
export const id = x => typeof x === 'string' && /^SYN-[A-Z0-9-]{1,60}$/.test(x);
export const instant = x => typeof x === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(x)
  && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x.slice(0,-1)+'.000Z';
const identity = ['farm','field','activity','start','end'];
function parse(raw,format) {
  ensure(Buffer.isBuffer(raw) && raw.length>0 && raw.length<=262144, 'EVIDENCE_REQUIRED:SIZE');
  const result=spawnSync('python3',[fileURLToPath(new URL('read.py',import.meta.url)),format],
    {input:raw,timeout:5000,maxBuffer:524288});
  ensure(result.status===0,'EVIDENCE_REQUIRED:FORMAT');
  return JSON.parse(result.stdout);
}

// Closed expression language. All intermediate quantities are bounded integers.
function evaluate(expr, bindings) {
  if (typeof expr==='string') {
    ensure(Object.hasOwn(bindings,expr),'CONFIG_REQUIRED');
    return bindings[expr];
  }
  if (Number.isSafeInteger(expr)) return expr;
  const [op,...args]=expr;
  const [x,y,z]=args.map(a=>evaluate(a,bindings));
  switch(op) {
    case 'sub': return x-y;
    case 'mul': return x*y*z;
    case 'gt': return x>y;
    case 'gte': return x>=y;
    case 'floorDiv': return Math.floor(x/y);
    default: throw Error('CONFIG_REQUIRED');
  }
}

export function inspect({raw,format,source:s,pdf=null,version='1.0'}) {
  const method=methodology(version);
  ensure(exact(s,[...identity,'acquired','source','use','redistribution']) && id(s.source) &&
    s.use==='SYNTHETIC_ALLOWED' && s.redistribution===s.use,'PERMISSION_REQUIRED');
  ensure(['farm','field','activity'].every(k=>id(s[k])),'INVALID_REFERENCE');
  ensure([s.start,s.end].every(x=>instant(x+'T00:00:00Z')) && instant(s.acquired) &&
    method.from<=s.start && s.start<=s.end && s.end<=method.to && s.acquired.slice(0,10)>=s.end,'PERIOD');
  ensure(['csv','xlsx','json'].includes(format),'FORMAT');
  const rows=parse(raw,format), inputs={}, refs={}, rawHash=sha(raw);
  ensure(Array.isArray(rows) && rows.length<=64,'EVIDENCE_REQUIRED:ROWS');
  const evidence=rows.map(r=>{
    ensure(exact(r,[...identity,'evidence','kind','value','unit']) && id(r.evidence) &&
      identity.every(k=>s[k]===r[k]),'INVALID_REFERENCE_OR_PERIOD');
    ensure(typeof r.kind==='string' && Object.hasOwn(method.units,r.kind) && method.units[r.kind]===r.unit,'UNIT');
    ensure(!Object.hasOwn(inputs,r.kind) && !Object.values(refs).includes(r.evidence),'DUPLICATE_OR_CONFLICT');
    ensure(typeof r.value==='string' && /^(0|[1-9]\d{0,8})$/.test(r.value),'EVIDENCE_REQUIRED:'+r.kind);
    inputs[r.kind]=Number(r.value);
    refs[r.kind]=r.evidence;
    return {...s,...r,rawHash,version,missing:false,verification:'STRUCTURE_CHECKED'};
  });
  const missing=Object.keys(method.units).filter(k=>!Object.hasOwn(inputs,k));
  ensure(!missing.length,'EVIDENCE_REQUIRED:'+missing.join(','));
  const days=1+(Date.parse(s.end)-Date.parse(s.start))/86400000;
  ensure(inputs.drainage<=days && inputs.baseline<=days,'PERIOD');
  const vars={...inputs,...method.factors};
  ensure(method.conditions.every(expr=>evaluate(expr,vars)===true),'EXCLUDED');
  const micro=evaluate(method.formula,vars);
  ensure(Number.isSafeInteger(micro) && micro>0,'CONFIG_REQUIRED');
  if (pdf!==null) evidence.push({...s,evidence:s.activity+'-PDF',rawHash:sha(pdf),kind:'support',
    unit:'pages',value:parse(pdf,'pdf'),missing:false,version,verification:'ATTACHMENT_ONLY'});
  ensure(new Set(evidence.map(e=>e.evidence)).size===evidence.length,'DUPLICATE_OR_CONFLICT');
  const claim={claimId:s.activity,source:s,format,method,methodHash:hashValue(method),inputs,refs,evidence,micro};
  return {...claim,scope:hashValue(claim)};
}
