import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,extname} from 'node:path';
import {defaults,inspect} from './src/agriculture.mjs';
import {issue,verifyPackage} from './src/package.mjs';

const json=file=>JSON.parse(readFileSync(file));
const [cmd,dir,a,b,c,d,e]=process.argv.slice(2);
try {
  if(cmd==='verify') console.log(JSON.stringify(verifyPackage(json(dir),json(a))));
  else {
    const input=a?{raw:readFileSync(a),format:extname(a).slice(1),source:json(b),version:c,pdf:e?readFileSync(e):null}:defaults();
    if(cmd==='check') console.log(JSON.stringify(inspect(input),null,2));
    else if(cmd==='approve'){
      const {decision,previous}=json(d);
      const {envelope,anchor}=issue(dir,input,decision,previous);
      const out=join(dir,envelope.manifest.claim.scope);
      mkdirSync(out,{recursive:true,mode:0o700});
      for(const [name,data] of Object.entries({package:envelope,anchor}))
        writeFileSync(join(out,name+'.json'),JSON.stringify(data,null,2)+'\n',{mode:0o600});
      console.log(out);
    } else throw Error('check|approve DIR INPUT SOURCE VERSION [REVIEW [PDF]] or verify PACKAGE ANCHOR');
  }
} catch(error){ console.error(error.message);process.exitCode=1; }
