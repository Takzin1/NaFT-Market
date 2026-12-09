import {readFile} from 'node:fs/promises';
import {evaluate,fromMRVPreview} from './src/engine.mjs';
try {
  const [mode,...paths]=process.argv.slice(2);
  if (!((mode==='scenario'&&paths.length===1)||(mode==='preview'&&paths.length===2))) throw new Error('Usage: node valuation/cli.mjs scenario input.json | preview mrv.json assumptions.json');
  const read=async p=>{const b=await readFile(p);if(b.length>65536)throw new Error('INPUT_SIZE');return JSON.parse(b);};
  const value=mode==='scenario'?{valuation_status:'HYPOTHETICAL_NOT_MARKET_QUOTE',result:evaluate(await read(paths[0]))}:fromMRVPreview(await read(paths[0]),await read(paths[1]));
  console.log(JSON.stringify(value,null,2));
} catch(e) { console.error(e.message);process.exitCode=1; }
