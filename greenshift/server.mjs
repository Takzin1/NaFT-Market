import {createServer} from 'node:http';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {insert,SOURCE} from '../ingestion/src/ingest.mjs';
import {verify} from '../buyer/src/verify.mjs';
const cases={normal:()=>{},missing:p=>p.evidence.pop(),modified:p=>p.evidence[0].content+=' ',version:p=>p.formula_version='2.0.0',unit:p=>p.units.quantity_micro='tCO2e'};
const assets={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8']};
export function createDemoServer(){
 const dir=mkdtempSync(join(tmpdir(),'naft-green-ui-'));
 let original,receipt;
 try{
  receipt=insert(readFileSync(new URL('../ingestion/fixtures/lot.json',import.meta.url)),{source:SOURCE,format:'json',dir});
  if(receipt.status!=='ACCEPTED')throw Error('Ingestion did not accept fixture');
  original=JSON.parse(readFileSync(receipt.pack_path,'utf8'));
 }finally{rmSync(dir,{recursive:true,force:true});}
 const server=createServer((req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  const send=(status,type,body)=>{res.writeHead(status,{'Content-Type':type});res.end(body)};
  const json=(status,body)=>send(status,'application/json; charset=utf-8',JSON.stringify(body,null,2));
  if(req.method!=='GET')return json(405,{error:'GET only'});
  if(Object.hasOwn(assets,req.url)){
   const [file,type]=assets[req.url];return send(200,type,readFileSync(new URL('./web/'+file,import.meta.url)));
  }
  const match=/^\/api\/(normal|missing|modified|version|unit)$/.exec(req.url??'');
  if(!match)return json(404,{error:'Not found'});
  try{
   const pack=structuredClone(original);
   cases[match[1]](pack);
   const report=verify(pack);
   return json(200,{scenario:match[1],input:original.valuation_receipt.scenario,ingestion:{status:receipt.status,lot_id:receipt.lot_id,raw_hash:receipt.raw_hash,original_pack_hash:receipt.pack_hash},pack,report});
  }catch{return json(500,{error:'Verification could not run. Check Node.js and Python 3.'});}
 });
 return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const port=Number(process.env.PORT||8787);
 if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid PORT');
 const s=createDemoServer();s.listen(port,'127.0.0.1',()=>console.log('NaFT demo: http://127.0.0.1:'+port));
}
