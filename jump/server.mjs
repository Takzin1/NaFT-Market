import {createServer} from 'node:http';
import {readFileSync,mkdtempSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {defaults,inspect} from './src/agriculture.mjs';
import {issue,verifyPackage} from './src/package.mjs';
import {marketView} from './src/market.mjs';
import {simulate} from './src/economics.mjs';
import {ClaimIndex,dependencies} from './src/delta.mjs';

const files={'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
const now=()=>new Date().toISOString().replace(/\.\d{3}Z$/,'Z');
export function dashboard(dir) {
  const token=randomUUID(), history=[];
  let input=defaults(),claim=inspect(input),saved=null,duplicate=false;
  const log=event=>history.push({event,at:now(),scope:claim?.scope??null});
  log('合成例を点検');
  const server=createServer(async(req,res)=>{
    const host='127.0.0.1:'+server.address().port;
    res.setHeader('Content-Security-Policy',"default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    if(req.headers.host!==host) return res.writeHead(403).end();
    if(req.method==='GET' && Object.hasOwn(files,req.url)){
      const [file,mime]=files[req.url];
      return res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'})
        .end(readFileSync(new URL('web/'+file,import.meta.url),'utf8').replace('SESSION_TOKEN',token));
    }
    if(req.method!=='POST'||req.url!=='/api'||req.headers.origin!=='http://'+host||req.headers['x-session']!==token)
      return res.writeHead(403).end();
    res.setHeader('Content-Type','application/json');
    try {
      const chunks=[];
      let size=0;
      for await(const chunk of req){
        if((size+=chunk.length)>400000) throw Error('SIZE');
        chunks.push(chunk);
      }
      const {action,scope,base64,version,options}=JSON.parse(Buffer.concat(chunks));
      const at=now();
      let replay=null,impact=null;
      if(action==='inspect'){
        const next={...defaults(),raw:base64===undefined?input.raw:Buffer.from(base64,'base64'),version};
        const old=claim;
        claim=null; input=next;
        try {claim=inspect(next);} catch(e){log('点検停止');throw e;}
        if(old){
          const deps=dependencies(old,null,false),target=dependencies(claim,null,false);
          const index=new ClaimIndex([{id:old.claimId,days:old.inputs.drainage-old.inputs.baseline,deps}]);
          impact=Object.keys(deps).filter(k=>deps[k]!==target[k]).map(key=>({key,...index.plan({key,from:deps[key],to:target[key]})}));
        }
        log('再点検');
      } else if(action==='reset'){
        input=defaults();claim=inspect(input);log('合成例に戻す');
      } else if(action!=='view'){
        if(!claim || claim.scope!==scope) throw Error('REINSPECT_REQUIRED');
        if(action==='approve'){
          if(duplicate) throw Error('RISK');
          const expires=new Date(Date.parse(at)+86400000).toISOString().replace('.000Z','Z');
          saved=issue(dir,input,{scope,actor:'SYN-OPERATOR',at,expires,reason:'SYNTHETIC_REPLAY_REVIEWED'},
            saved?.envelope.manifest.claim.scope);
          log('合成例を承認');
        } else if(action==='risk') {
          duplicate=true;log('二重計上の疑い・停止');
        } else if(action==='verify'){
          if(!saved || duplicate || saved.envelope.manifest.claim.scope!==scope) throw Error('REINSPECT_REQUIRED');
          replay=verifyPackage(saved.envelope,saved.anchor);log('オフライン照合');
        } else throw Error('ACTION');
      }
      const market=marketView({claim,...saved,at,duplicate});
      res.end(JSON.stringify({claim,market,history,replay,impact,economics:claim?simulate(claim,options):null,
        package:replay?saved:null}));
    } catch(e){res.writeHead(400).end(JSON.stringify({error:e.message}));}
  });
  return server;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const dir=mkdtempSync('/tmp/jump-operator-');
  dashboard(dir).listen(8731,'127.0.0.1',()=>console.log('http://127.0.0.1:8731',dir));
}
