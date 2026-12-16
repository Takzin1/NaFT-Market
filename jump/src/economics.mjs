import {evaluate} from '../../valuation/src/engine.mjs';
import {ensure} from '../../provenance/src/manifest.mjs';

export const assumptions=Object.freeze({
  price:3000,hours:4,farmers:10,areaM2:20000,verification:12000,
  hourlyRate:1200,aggregation:500,transaction:200,implementation:700
});

// Same plot productivity for every participant. Pool verification once per group.
// Costs are JPY per farmer except the verification invoice. Round shared cost up.
export function simulate(claim,options={}) {
  const a={...assumptions,areaM2:claim.inputs.area,...options};
  ensure(Object.entries(a).every(([k,v])=>Object.hasOwn(assumptions,k) && Number.isSafeInteger(v)
    && v>=0 && v<=1000000) && a.farmers>0 && a.areaM2>0,'ASSUMPTION_RANGE');
  const q=BigInt(claim.micro)*BigInt(a.areaM2)/BigInt(claim.inputs.area);
  const revenue=BigInt(evaluate({quantity_micro:String(q),price_jpy_per_t:String(a.price),
    probability_bps:10000,fee_bps:0,cost_jpy:'0'}).gross_jpy);
  const scenarios=[];
  for(const pooled of [false,true]) for(const naft of [false,true]) {
    const costs={mrv:a.hours*a.hourlyRate/(naft?2:1),verification:Math.ceil(a.verification/(pooled?a.farmers:1)),
      aggregation:pooled?a.aggregation:0,transaction:a.transaction,implementation:a.implementation};
    costs.mrv=Math.ceil(costs.mrv);
    const net=revenue-BigInt(Object.values(costs).reduce((x,y)=>x+y,0));
    scenarios.push({pooled,naft,costs,revenueJPY:String(revenue),netAgriculturalBenefitJPY:String(net),
      possibleReturnJPY:String(net>0n?net:0n),actualPayment:null});
  }
  return {kind:'ASSUMPTION_ONLY',inputs:a,estimatedMicro:String(q),verifiedMicro:null,certifiedMicro:null,
    reference:{market:'SYNTHETIC_RICE',source:'SCENARIO',at:claim.source.acquired,jpyPerT:a.price,executionPrice:null},scenarios};
}
export function sensitivity(claim) {
  return Object.entries({price:[1500,3000,6000],hours:[2,4,8],farmers:[1,10,100],
    areaM2:[10000,20000,40000],verification:[6000,12000,24000]}).flatMap(([key,values])=>
    values.map(value=>({key,value,...simulate(claim,{[key]:value})})));
}
