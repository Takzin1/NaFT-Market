import {readFileSync, statSync} from 'node:fs';
import {MAX_BYTES} from './src/ingest.mjs';
import {approveIntake, checkIntake, commitIntake, reverifyIntake} from './src/intake.mjs';
import {bounded, readJson} from './src/intake-input.mjs';

const usage = 'Usage: node ingestion/intake-cli.mjs check|approve|commit DIR CSV SOURCE_JSON MAPPING_JSON [REVIEW_SHA SELECTION_JSON | APPROVAL_SHA] [--repairs REPAIRS_JSON]\n'
  + '       node ingestion/intake-cli.mjs reverify DIR LOT_ID VERSION';
function file(path) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('SIZE_LIMIT');
  return bounded(readFileSync(path));
}

try {
  const [operation, dir, ...params] = process.argv.slice(2);
  let out;
  if (operation === 'reverify' && dir && params.length === 2 && /^[1-9][0-9]*$/.test(params[1])) {
    out = reverifyIntake({dir, lotId: params[0], version: Number(params[1])});
  } else {
    const lengths = {check: 3, approve: 5, commit: 4};
    const expected = Object.hasOwn(lengths, operation) ? lengths[operation] : 0;
    if (!dir || !expected || (params.length !== expected && !(params.length === expected + 2 && params[expected] === '--repairs'))) throw new Error('USAGE');
    const [csv, source, mapping, key, selection] = params;
    const files = {raw: file(csv), source: file(source), mapping: file(mapping), repairs: params[expected + 1] ? file(params[expected + 1]) : null};
    if (operation === 'check') out = checkIntake(files, dir);
    else if (operation === 'approve') out = approveIntake(files, {dir, reviewSha256: key, selection: readJson(file(selection))});
    else out = commitIntake(files, {dir, approvalSha256: key});
  }
  console.log(JSON.stringify(out, null, 2));
} catch (error) {
  if (error.message === 'USAGE') console.error(usage);
  else console.error(JSON.stringify({status: 'REFUSED', reason: error.code || error.message}));
  process.exitCode = 1;
}
