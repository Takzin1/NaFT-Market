'use strict';
const $=id=>document.getElementById(id);
const panels=[...document.querySelectorAll('article section')];
const el=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n;};
const labels={area:'圃場面積',baseline:'従来の中干し',drainage:'今回の中干し',material:'資材量'};
const yen=x=>BigInt(x).toLocaleString('ja-JP')+' 円';
const fields={price:'仮定単価（円/t）',farmers:'参加戸数',hours:'作業時間（h）',areaM2:'面積（m²）',verification:'検証費（円）'};
let scope,busy=false;
function table(id,cols,rows){
  const t=el('table','');
  for(const row of [cols,...rows]){
    const tr=t.insertRow();
    for(const item of row) tr.append(el(row===cols?'th':'td',item));
  }
  $(id).replaceChildren(t);
}
panels.forEach((p,i)=>{
  const b=el('button',String(i+1).padStart(2,'0')+'　'+p.querySelector('h2').textContent);
  b.onclick=()=>panels.forEach((panel,j)=>{
    panel.hidden=i!==j;
    document.querySelector('nav').children[j].classList.toggle('active',i===j);
  });
  document.querySelector('nav').append(b);
});
document.querySelector('nav button').click();
for(const [k,name] of Object.entries(fields)){
  const label=el('label',name),input=el('input','');
  input.type='number';input.min=0;input.id=k;label.append(input);$('options').append(label);
}
function download(data,name){
  const b=el('button',name+'.json');
  b.onclick=()=>{
    const a=el('a','');
    a.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
    a.download=b.textContent;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
  };
  $('downloads').append(b);
}
function clear(){
  scope=null;
  for(const k of ['qty','gross','farm','rows','math','factor','scope','economics','result','downloads','impact','gate']) $(k).replaceChildren();
  $('state').textContent='停止';
  for(const k of ['approve','risk','verify']) $(k).disabled=true;
}
async function run(action){
  if(busy)return;
  busy=true;
  const request={action,scope};
  clear();
  try{
    if(action==='inspect'||action==='apply'){
      request.action='inspect';request.version=$('version').value;
      const f=$('file').files[0];
      if(action==='inspect' && f){
        if(f.size>262144)throw Error('SIZE');
        request.base64=await new Promise((resolve,reject)=>{
          const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=reject;r.readAsDataURL(f);
        });
      }
    }
    if(action==='view' && request.scope)request.options=Object.fromEntries(Object.keys(fields).map(k=>[k,Number($(k).value)]));
    const res=await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Session':document.querySelector('meta[name=session]').content},body:JSON.stringify(request)});
    const data=await res.json();
    if(!res.ok) throw Error(data.error);
    const {claim:c,economics:e,market:m}=data;
    table('log',['日時（UTC）','操作','対象'],data.history.map(h=>[h.at,h.event,h.scope?.slice(0,10)??'—']));
    if(!c)throw Error('EVIDENCE_REQUIRED');
    scope=c.scope;
    const s=c.source;
    if(action==='reset')$('file').value='';
    $('qty').textContent=c.micro/1e6+' tCO₂e';
    $('gross').textContent=yen(e.scenarios[0].revenueJPY);
    $('state').textContent='取引不可';
    $('note').textContent=({UNDER_REVIEW:'原本と算定根拠を確認して「再検証・承認」へ進んでください。',
      VERIFIED:'研究用承認済み。「買い手用の照合」で検証票を取得できます。',
      SUSPENDED:'旧承認は無効です。変更内容または重複の疑いを確認してください。'})[m.state]??m.reason;
    table('farm',['項目','内容'],[['農業者',s.farm],['圃場',s.field],['活動',s.activity],['対象期間',s.start+' 〜 '+s.end],['原本 SHA-256',c.evidence[0].rawHash]]);
    table('rows',['証憑','記録','入力値'],c.evidence.map(r=>[r.evidence,labels[r.kind],r.value+' '+r.unit]));
    $('math').textContent=c.inputs.area+' m² ÷ 10,000 × '+c.method.factors.saving+' kgCO₂e/ha → '+$('qty').textContent+'。中干し延長 '+(c.inputs.drainage-c.inputs.baseline)+' 日。';
    $('version').value=c.method.version;
    $('factor').textContent='仮定係数 '+c.method.factors.saving+' kgCO₂e/ha、必要延長 '+c.method.factors.extension+' 日以上。';
    $('impact').textContent=data.impact?.length?data.impact.map(i=>i.key+' → '+i.invalidate.join(',')).join(' / ')+' を再承認':'今回の操作に差分なし';
    $('scope').textContent=scope;
    $('gate').textContent=m.state+' / '+m.reason;
    $('approve').disabled=m.reason==='RISK_OR_UNKNOWN'||m.state==='VERIFIED';
    $('risk').disabled=m.reason==='RISK_OR_UNKNOWN';
    $('verify').disabled=m.state!=='VERIFIED';
    if(data.replay){
      $('result').textContent='一致　'+yen(data.replay.grossJPY)+'（仮定単価）。デモ用の同梱鍵です。';
      download(data.package.envelope,'package');download(data.package.anchor,'anchor');
    }
    for(const k of Object.keys(fields))$(k).value=e.inputs[k];
    table('economics',['参加','方式','純便益','還元余地'],e.scenarios.map(r=>[r.pooled?'共同':'単独',r.naft?'NaFT':'従来',yen(r.netAgriculturalBenefitJPY),yen(r.possibleReturnJPY)]));
  }catch(err){
    const [reason,field]=err.message.split(':');
    $('note').textContent=({EVIDENCE_REQUIRED:(labels[field]||'記録')+'が不足または読取不能です。CSVを修正して再点検してください。',
      EXCLUDED:'面積または中干し延長日数が研究条件を満たしません。適用版を確認してください。',
      UNIT:'単位が異なります。m2、day、kg を確認してください。',INVALID_REFERENCE_OR_PERIOD:'農業者・圃場・活動IDと対象期間を確認してください。',
      DUPLICATE_OR_CONFLICT:'証憑IDまたは項目が重複しています。原本を確認してください。'})[reason]||'停止しました。入力を確認し再点検してください。 '+reason;
  }finally{busy=false;}
}
for(const id of ['inspect','apply','approve','verify','risk','view','reset'])$(id).onclick=()=>run(id);
$('file').onchange=()=>{clear();$('note').textContent='選択した原本を点検してください。';};
run('view');
