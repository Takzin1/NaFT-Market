import test from 'node:test';
import assert from 'node:assert/strict';
import {marketView} from '../src/market.mjs';
import {fixture,inspect,defaults} from '../src/agriculture.mjs';

export const snap={claim:inspect(defaults()),envelope:JSON.parse(fixture('buyer/package.json')),
  anchor:JSON.parse(fixture('buyer/anchor.json')),at:'2026-10-03T00:00:00Z'};
test('operator projection refuses expiry boundary, changed claim, certification injection and risk',()=>{
  for(const [patch,state] of [[{},'VERIFIED'],[{claim:null},'EVIDENCE_PENDING'],[{claim:{}},'ESTIMATED'],
    [{submitted:true},'CERTIFICATION_PENDING'],[{envelope:null},'UNDER_REVIEW'],[{retired:true},'RETIRED'],
    [{duplicate:true},'SUSPENDED'],[{at:snap.envelope.manifest.decision.expires},'SUSPENDED'],
    [{claim:{...snap.claim,micro:987}},'SUSPENDED'],[{revoked:true},'SUSPENDED'],[{anchor:null},'SUSPENDED'],[{claim:{scope:'changed'}},'SUSPENDED']]){
    const view=marketView({...snap,...patch,certified:true});
    assert.equal(view.state,state);
    assert.equal(view.eligible,false);
  }
});
