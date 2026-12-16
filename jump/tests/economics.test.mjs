import test from 'node:test';
import assert from 'node:assert/strict';
import {simulate,sensitivity} from '../src/economics.mjs';
import {inspect,defaults} from '../src/agriculture.mjs';
test('five sensitivities, no credit or payout, losses retained and pooled invoices conserved',()=>{
  const c=inspect(defaults());
  const data=sensitivity(c);
  assert.equal(data.length,15);
  for(const x of data) for(const row of x.scenarios) {
    assert.equal(x.certifiedMicro,null);
    assert.equal(row.actualPayment,null);
    assert.equal(Number(row.netAgriculturalBenefitJPY),Number(row.revenueJPY)-Object.values(row.costs).reduce((a,b)=>a+b));
  }
  assert.equal(simulate(c).scenarios[0].netAgriculturalBenefitJPY,'-13200');
  assert.equal(simulate(c,{farmers:100}).scenarios[3].netAgriculturalBenefitJPY,'580');
  assert.throws(()=>simulate(c,{farmers:0}));
});
