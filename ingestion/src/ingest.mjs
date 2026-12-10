import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,readFileSync,writeFileSync,linkSync,unlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {sha,verify,METHODOLOGY,UNITS} from '../../buyer/src/verify.mjs';
import {VERSION,fromMRVPreview} from '../../valuation/src/engine.mjs';

export const MAX_BYTES=65536;
export const SOURCE='synthetic-lot-v1';
const FIELDS=['lot_id','quantity_tco2e','price_jpy_per_t','probability_bps','fee_bps','cost_jpy','as_of'];
const ID=/^SYN-[A-Z0-9-]{1,72}$/;
const DEC=/^(0|[1-9][0-9]{0,14})(\.[0-9]{1,6})?$/;
const INT=/^(0|[1-9][0-9]{0,17})$/;
const assert=(x,code)=>{if(!x)throw new Error(code)};
export function normalize(raw,format){
  assert(Buffer.isBuffer(raw)&&raw.length>0&&raw.length<=MAX_BYTES,'SIZE_LIMIT');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(raw);
  let value;
  if(format==='json'){
    // Flat, exact schema: disallow duplicate keys, nested structures and escapes.
    const tokens=text.match(/"(?:[^"\\]|\\.)*"\s*:/g)||[];
    assert(tokens.length===FIELDS.length,'JSON_KEYS');
    const seen=tokens.map(x=>x.slice(0,x.lastIndexOf(':')).trim());
    assert(new Set(seen).size===FIELDS.length&&seen.every(k=>FIELDS.includes(JSON.parse(k))&&k===JSON.stringify(JSON.parse(k))),'JSON_KEYS');
    value=JSON.parse(text);
  }else if(format==='csv'){
    // One row, fixed ASCII columns. No quoted/multiline CSV in this version.
    const lines=text.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n');
    assert(lines.length===2&&lines[0]===FIELDS.join(','),'CSV_HEADER_OR_ROW_COUNT');
    const cells=lines[1].split(',');
    assert(cells.length===FIELDS.length,'CSV_FIELDS');
    value=Object.fromEntries(FIELDS.map((k,i)=>[k,cells[i]]));
    for(const k of ['probability_bps','fee_bps']){
      assert(/^(0|[1-9][0-9]{0,4})$/.test(value[k]),'INVALID_BPS');
      value[k]=Number(value[k]);
    }
  }else throw Error('FORMAT_UNSUPPORTED');
  assert(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===FIELDS.length&&FIELDS.every(k=>Object.hasOwn(value,k)),'FIELDS');
  assert(typeof value.lot_id==='string'&&ID.test(value.lot_id),'SYNTHETIC_ID_REQUIRED');
  assert(typeof value.quantity_tco2e==='string'&&DEC.test(value.quantity_tco2e),'QUANTITY_TCO2E');
  const [whole,frac='']=value.quantity_tco2e.split('.');
  const q=BigInt(whole)*1000000n+BigInt(frac.padEnd(6,'0'));
  assert(q>0n,'QUANTITY_POSITIVE');
  for(const k of ['price_jpy_per_t','cost_jpy'])assert(typeof value[k]==='string'&&INT.test(value[k]),'INVALID_JPY');
  for(const k of ['probability_bps','fee_bps'])assert(Number.isInteger(value[k])&&value[k]>=0&&value[k]<=10000,'INVALID_BPS');
  assert(typeof value.as_of==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value.as_of)&&!Number.isNaN(Date.parse(value.as_of))&&new Date(value.as_of).toISOString().slice(0,10)===value.as_of,'DATE');
  const decimal=(q/1000000n).toString()+((q%1000000n)?'.'+(q%1000000n).toString().padStart(6,'0').replace(/0+$/,''):'');
  return Object.fromEntries(FIELDS.map(k=>[k,k==='quantity_tco2e'?decimal:value[k]]));
}
export function buildPack(v){
  const lot={serial:v.lot_id,denomination_tco2e:v.quantity_tco2e,registry_state:'MOCK_ISSUED',custody:'MOCK_LOCKED',duplicate_claim_flag:false,synthetic:true};
  const body=JSON.stringify(lot),digest=sha(body);
  const manifest=JSON.stringify({schema:'naft-buyer-source-manifest/1',lot_id:v.lot_id,methodology:METHODOLOGY,evidence:[{ref:'synthetic/lot.json',sha256:digest}]});
  const {synthetic,...item}=lot;
  const preview={schema:'naft-tokenization-preview-input/1',mode:'SYNTHETIC_REGISTRY',source_package_hash:sha(manifest),formal_certification:false,certified_tco2e:null,registry_id:'NAFT-SYNTHETIC-REGISTRY',registry_permission:'SIMULATION_ONLY_NOT_LEGAL_CONSENT',items:[{...item,evidence_digest:digest}],quote:{price_per_unit_jpy:'0',fee_bps:0}};
  const receipt=fromMRVPreview(preview,{price_jpy_per_t:v.price_jpy_per_t,probability_bps:v.probability_bps,fee_bps:v.fee_bps,cost_jpy:v.cost_jpy});
  return {schema:'naft-buyer-pack/1',lot_id:v.lot_id,methodology:METHODOLOGY,formula_version:VERSION,units:UNITS,price_assumption:{synthetic:true,source:'NAFT_RESEARCH_ASSUMPTION',as_of:v.as_of,value:v.price_jpy_per_t},evidence:[{ref:'synthetic/lot.json',sha256:digest,content:body},{ref:'synthetic/manifest.json',sha256:sha(manifest),content:manifest}],preview_input:preview,valuation_receipt:receipt};
}
const SQL='CREATE TABLE IF NOT EXISTS accepted (lot_id TEXT PRIMARY KEY, normalized_hash TEXT NOT NULL, normalized_json TEXT NOT NULL, pack_hash TEXT NOT NULL, created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS receipts (source TEXT NOT NULL, format TEXT NOT NULL, raw_hash TEXT NOT NULL, lot_id TEXT NOT NULL REFERENCES accepted(lot_id), created_at TEXT NOT NULL, PRIMARY KEY(source,format,raw_hash)); CREATE TABLE IF NOT EXISTS quarantine (source TEXT NOT NULL, format TEXT NOT NULL, raw_hash TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(source,format,raw_hash));';
function put(root,raw){
  const h=sha(raw),file=join(root,h),tmp=join(root,'.'+randomUUID());
  try{
    writeFileSync(tmp,raw,{flag:'wx',mode:0o600,flush:true});
    try{linkSync(tmp,file)}catch(e){if(e.code!=='EEXIST')throw e}
  }finally{try{unlinkSync(tmp)}catch(e){if(e.code!=='ENOENT')throw e}}
  assert(sha(readFileSync(file))===h,'OBJECT_INTEGRITY');
  return h;
}
export function insert(raw,{source,format,dir}){
  // Server-owned allowlist: unreviewed/real sources cannot enter this research-only pipeline.
  if(source!==SOURCE)return {status:'REJECTED',reason:'SOURCE_NOT_APPROVED',retained:false};
  if(!['json','csv'].includes(format)||!Buffer.isBuffer(raw)||raw.length===0||raw.length>MAX_BYTES)return {status:'REJECTED',reason:'FORMAT_OR_SIZE',retained:false};
  const root=resolve(dir),objects=join(root,'objects');
  mkdirSync(objects,{recursive:true,mode:0o700});
  const db=new DatabaseSync(join(root,'index.sqlite'));
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; '+SQL);
  const hash=sha(raw),now=new Date().toISOString();
  try{
    db.exec('BEGIN IMMEDIATE');
    const q=(sql,...a)=>db.prepare(sql).get(...a);
    const run=(sql,...a)=>db.prepare(sql).run(...a);
    const finish=r=>{db.exec('COMMIT');return r};
    const previous=q('SELECT * FROM receipts WHERE source=? AND format=? AND raw_hash=?',source,format,hash);
    const read=(lot,rawHash,status)=>{
      assert(sha(readFileSync(join(objects,rawHash)))===rawHash,'RAW_INTEGRITY');
      assert(sha(readFileSync(join(objects,lot.pack_hash)))===lot.pack_hash,'PACK_INTEGRITY');
      return {status,lot_id:lot.lot_id,raw_hash:rawHash,normalized_hash:lot.normalized_hash,pack_hash:lot.pack_hash,pack_path:join(objects,lot.pack_hash)};
    };
    if(previous)return finish(read(q('SELECT * FROM accepted WHERE lot_id=?',previous.lot_id),hash,'DUPLICATE_RAW'));
    const bad=q('SELECT reason FROM quarantine WHERE source=? AND format=? AND raw_hash=?',source,format,hash);
    if(bad)return finish({status:'QUARANTINED',reason:bad.reason,raw_hash:hash,retained:false});
    const quarantine=reason=>{run('INSERT INTO quarantine VALUES (?,?,?,?,?)',source,format,hash,reason,now);return finish({status:'QUARANTINED',reason,raw_hash:hash,retained:false})};
    let normalized;
    try{normalized=normalize(raw,format)}catch{return quarantine('INVALID_INPUT_CHECK_SCHEMA_UNIT_DATE')}
    const canonical=JSON.stringify(normalized),nh=sha(canonical),lot=q('SELECT * FROM accepted WHERE lot_id=?',normalized.lot_id);
    if(lot&&lot.normalized_hash!==nh)return quarantine('LOT_CONFLICT_REVIEW_REQUIRED');
    let pack;
    try{pack=buildPack(normalized)}catch{return quarantine('PACK_BUILD_FAILED')}
    const report=verify(pack);
    // No acceptance on unavailable Python or an inconsistent buyer pack.
    if(report.review_status!=='REPRODUCED_NOT_PURCHASE_APPROVAL'){db.exec('ROLLBACK');return {status:'REJECTED',reason:'BUYER_VERIFICATION_FAILED',retained:false}}
    const bytes=Buffer.from(JSON.stringify(pack,null,2)+'\n');
    const ph=sha(bytes);
    if(lot)assert(lot.pack_hash===ph,'PACK_VERSION_CONFLICT');
    put(objects,raw);put(objects,bytes);
    if(!lot)run('INSERT INTO accepted VALUES (?,?,?,?,?)',normalized.lot_id,nh,canonical,ph,now);
    run('INSERT INTO receipts VALUES (?,?,?,?,?)',source,format,hash,normalized.lot_id,now);
    return finish(read(q('SELECT * FROM accepted WHERE lot_id=?',normalized.lot_id),hash,lot?'DUPLICATE_NORMALIZED':'ACCEPTED'));
  }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}finally{db.close()}
}
