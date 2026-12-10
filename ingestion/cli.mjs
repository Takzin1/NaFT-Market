import {readFileSync,statSync} from 'node:fs';
import {insert,MAX_BYTES,SOURCE} from './src/ingest.mjs';
try{
  const [source,format,path,dir,...extra]=process.argv.slice(2);
  if(extra.length||!source||!format||!path||!dir)throw Error('usage');
  if(source!==SOURCE){console.log(JSON.stringify({status:'REJECTED',reason:'SOURCE_NOT_APPROVED',retained:false}));process.exitCode=1;}
  else if(statSync(path).size>MAX_BYTES){console.log(JSON.stringify({status:'REJECTED',reason:'SIZE_LIMIT',retained:false}));process.exitCode=1;}
  else {const r=insert(readFileSync(path),{source,format,dir});console.log(JSON.stringify(r,null,2));process.exitCode=['ACCEPTED','DUPLICATE_RAW','DUPLICATE_NORMALIZED'].includes(r.status)?0:1;}
}catch{console.error('Input/storage error. Usage: node ingestion/cli.mjs synthetic-lot-v1 json|csv INPUT DIR');process.exitCode=2}
