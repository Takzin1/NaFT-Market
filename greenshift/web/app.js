'use strict';
const $=id=>document.getElementById(id);
const buttons=[...document.querySelectorAll('[data-case]')];
const labels={pack:'Pack schema',original:'Independent original digest',version:'Methodology / formula version',units:'Units',completeness:'Evidence completeness',evidence:'Evidence integrity / references',price:'Synthetic price disclosure',calculation:'Exact valuation replay',python:'Independent Python oracle'};
const guidance={NO_EXTERNAL_ANCHOR:'Obtain the original SHA-256 through an independent trusted channel.',EVIDENCE_MISSING:'Request the missing source manifest before relying on the pack.',EVIDENCE_INCOMPLETE:'Obtain the missing evidence, then verify again.',EVIDENCE_MISMATCH:'Request the original evidence bytes and verify their SHA-256.',VERSION_MISMATCH:'Obtain a compatible verifier and correctly versioned pack.',UNIT_MISMATCH:'Confirm the declared units and request a corrected pack.',CALCULATION_NOT_CHECKED:'Resolve schema, version, units or price conditions first.',PYTHON_NOT_CHECKED:'Resolve the calculation conditions and rerun Python.',PYTHON_UNAVAILABLE:'Install Python 3 and rerun locally.',PYTHON_MISMATCH:'Investigate the difference between the two calculations.'};
let active=0,current=null;
function download(name,data){const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)+'\n'],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function clear(){current=null;$('pack').disabled=true;$('report').disabled=true;$('checks').replaceChildren();$('raw').textContent='';$('gross').textContent='—';$('net').textContent='—';$('hashes').textContent='—';$('ingestion').textContent='—';$('verdict').className='verdict';$('verdict').textContent='Not run';}
async function run(name){
 const request=++active;clear();buttons.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.case===name)));$('loading').textContent='Running actual verifier…';$('result').setAttribute('aria-busy','true');
 try{
  const response=await fetch('/api/'+name);if(!response.ok)throw Error('Verification request failed');
  const data=await response.json();if(request!==active)return;
  const r=data.report;current=data;
  $('ingestion').textContent=data.ingestion.status;$('hashes').textContent=JSON.stringify(data.ingestion,null,2);
  const good=r.review_status==='REPRODUCED_NOT_PURCHASE_APPROVAL';
  $('verdict').className='verdict '+(good?'good':'review');$('verdict').textContent=good?'Reproduced — not purchase approval':'Review required';
  const yen=v=>v==null?'—':'JPY '+BigInt(v).toLocaleString('en-US');
  $('gross').textContent=yen(r.result?.gross_jpy);$('net').textContent=yen(r.result?.expected_net_jpy);
  for(const [key,check] of Object.entries(r.checks)){
   const tr=document.createElement('tr');
   for(const [i,value] of [labels[key]||key,check.status,check.status==='MATCH'?'No further action for this check only.':guidance[check.code]||check.next].entries()){
    const td=document.createElement('td');td.textContent=value;if(i===1)td.className=check.status;tr.append(td);
   }$('checks').append(tr);
  }
  $('raw').textContent=JSON.stringify(r,null,2);$('pack').disabled=false;$('report').disabled=false;$('loading').textContent='Verification completed for '+name+'.';
 }catch(e){if(request!==active)return;clear();$('verdict').textContent='Verification unavailable';$('loading').textContent='Could not run the verifier. Check local Node.js and Python setup.';}
 finally{if(request===active)$('result').setAttribute('aria-busy','false');}
}
buttons.forEach(b=>b.addEventListener('click',()=>run(b.dataset.case)));
$('pack').addEventListener('click',()=>{if(current)download('naft-'+current.scenario+'-pack.json',current.pack)});
$('report').addEventListener('click',()=>{if(current)download('naft-'+current.scenario+'-report.json',current.report)});
run('normal');
