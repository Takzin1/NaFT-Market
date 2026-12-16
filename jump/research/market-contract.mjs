// Read-only integration test with the asset model from Market #1.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {sha} from '../../buyer/src/verify.mjs';
import {marketView} from '../src/market.mjs';
import {fixture,inspect,defaults} from '../src/agriculture.mjs';
import assert from 'node:assert/strict';
const file=process.argv[2]+'/packages/market-domain/asset-model.mjs';
assert.equal(sha(readFileSync(file)),'6578398dbf8c964ac59c7081e647273b99eba0b89449a3e9f08839ff5833726d');
const {tradability,AXES}=await import(pathToFileURL(file));
assert.deepEqual(AXES.certification_status,['NOT_CERTIFIED']);
const sample={claim:inspect(defaults()),envelope:JSON.parse(fixture('buyer/package.json')),
  anchor:JSON.parse(fixture('buyer/anchor.json')),at:'2026-10-03T00:00:00Z'};
const asset={market_status:'LISTABLE',registry_issuance_status:'MOCK_ISSUED',legal_rights_status:'MOCK_RIGHTS_CONFIRMED',
  rights_expires_at_ms:Date.parse('2027-01-01'),retirement_status:'ACTIVE',double_counting_risk:'LOW_SYNTHETIC_UNIQUE',risk_flags:[]};
for (const duplicate of [true,false]){
  const {evidence}=marketView({...sample,duplicate});
  assert.deepEqual(tradability(asset,{nowMs:Date.parse(sample.at),marketHalted:false,evidence}),
    {tradable:false,reasons:[duplicate?'EVIDENCE_STALE':'EVIDENCE_NOT_ELIGIBLE']});
}
console.log('Market #1 denied verified research and stale evidence');
