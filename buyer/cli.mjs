#!/usr/bin/env node
import {readFile,stat} from 'node:fs/promises';
import {verify,summary,sha} from './src/verify.mjs';
try{
  const [path,...args]=process.argv.slice(2);
  if(!path)throw Error('usage');
  let human=false,expectedHash;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--summary'&&!human)human=true;
    else if(args[i]==='--expected-sha256'&&expectedHash===undefined&&/^[a-f0-9]{64}$/.test(args[i+1]??''))expectedHash=args[++i];
    else throw Error('usage');
  }
  if((await stat(path)).size>1048576)throw Error('size');
  const raw=await readFile(path);
  if(raw.length>1048576)throw Error('size');
  const pack=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
  const result=verify(pack,{expectedHash,rawHash:sha(raw)});
  process.stdout.write(human?summary(result):JSON.stringify(result,null,2)+'\n');
  process.exitCode=result.review_status==='REPRODUCED_NOT_PURCHASE_APPROVAL'?0:1;
}catch{
  console.error('検証不能：JSON・ファイルサイズ（1 MiB以下）・引数を確認し、再提出してください。 usage: node buyer/cli.mjs PACK [--summary] [--expected-sha256 HEX]');
  process.exitCode=2;
}
