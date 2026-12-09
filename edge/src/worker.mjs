import { evaluate, VERSION } from '../../valuation/src/engine.mjs';
const MAX_BODY=4096, MAX_OBJECT=1048576;
const encoder=new TextEncoder();
const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join('');
const sha=async b=>hex(await crypto.subtle.digest('SHA-256',b));
function json(body,status=200){return new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}});}
async function authorized(request,env){
  if(typeof env.API_TOKEN!=='string'||env.API_TOKEN.length<32)return false;
  const h=request.headers.get('authorization')||'';
  if(h.length>512||!h.startsWith('Bearer '))return false;
  const a=await sha(encoder.encode(h.slice(7))),b=await sha(encoder.encode(env.API_TOKEN));
  let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);
  return mismatch===0;
}
async function readJSON(request){
  if(!request.body)throw new Error('INVALID_BODY');
  const reader=request.body.getReader();let size=0;const chunks=[];
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>MAX_BODY){await reader.cancel();throw new Error('BODY_LIMIT');}chunks.push(value);}}
  finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}
export default {async fetch(request,env){
  const u=new URL(request.url);
  if(u.pathname==='/health'&&request.method==='GET')return json({status:'ok',mode:'RESEARCH_ONLY',formula_version:VERSION});
  if(!await authorized(request,env))return json({error:'UNAUTHORIZED'},401);
  if(u.pathname==='/v1/valuation'&&request.method==='POST'){
    if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))return json({error:'JSON_REQUIRED'},415);
    try{return json({valuation_status:'HYPOTHETICAL_NOT_MARKET_QUOTE',formula_version:VERSION,result:evaluate(await readJSON(request)),formal_certification:false,production_mint_authorized:false});}
    catch(e){return json({error:e.message==='BODY_LIMIT'?'BODY_LIMIT':'INVALID_INPUT'},e.message==='BODY_LIMIT'?413:400);}
  }
  if(u.pathname==='/v1/datasets'&&request.method==='GET'){
    const snapshot=u.searchParams.get('snapshot');
    if(!/^[0-9a-f]{40}$/.test(snapshot||''))return json({error:'INVALID_SNAPSHOT'},400);
    try{const res=await env.DB.prepare('SELECT dataset_path,sha256,byte_count,rights FROM dataset_objects WHERE snapshot=? ORDER BY dataset_path LIMIT 100').bind(snapshot).all();
      return json({snapshot,objects:res.results});}catch{return json({error:'STORAGE_UNAVAILABLE'},503);}
  }
  if(u.pathname==='/v1/dataset'&&request.method==='GET'){
    const snapshot=u.searchParams.get('snapshot'),path=u.searchParams.get('path');
    if(!/^[0-9a-f]{40}$/.test(snapshot||'')||!path||path.length>256)return json({error:'INVALID_QUERY'},400);
    try{
      const row=await env.DB.prepare('SELECT sha256,byte_count,object_key,rights FROM dataset_objects WHERE snapshot=? AND dataset_path=?').bind(snapshot,path).first();
      if(!row)return json({error:'NOT_FOUND'},404);
      if(row.rights!=='SYNTHETIC_RESEARCH_ONLY'||!/^[0-9a-f]{64}$/.test(row.sha256)||row.object_key!=='sha256/'+row.sha256||!Number.isInteger(row.byte_count)||row.byte_count<0||row.byte_count>MAX_OBJECT)return json({error:'INTEGRITY_ERROR'},502);
      const obj=await env.DATA.get(row.object_key);
      if(!obj||obj.size!==row.byte_count)return json({error:'INTEGRITY_ERROR'},502);
      const body=await obj.arrayBuffer();
      if(body.byteLength!==row.byte_count||await sha(body)!==row.sha256)return json({error:'INTEGRITY_ERROR'},502);
      return new Response(body,{headers:{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff','x-naft-sha256':row.sha256}});
    }catch{return json({error:'STORAGE_UNAVAILABLE'},503);}
  }
  return json({error:'NOT_FOUND'},404);
}};
