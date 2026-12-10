import {createHash} from 'node:crypto';
import {isDeepStrictEqual as eq} from 'node:util';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fromMRVPreview, VERSION} from '../../valuation/src/engine.mjs';

export const METHODOLOGY='NAFT-SYNTHETIC@1';
export const UNITS=Object.freeze({quantity_micro:'micro_tCO2e',price_jpy_per_t:'JPY/tCO2e',probability_bps:'bps',fee_bps:'bps',cost_jpy:'JPY'});
export const sha=data=>createHash('sha256').update(data).digest('hex');
const LOT='synthetic/lot.json', MANIFEST='synthetic/manifest.json';
const HEX=/^[0-9a-f]{64}$/;
const ID=/^SYN-[A-Z0-9-]{1,72}$/;
const keys=(x,fields)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===fields.length&&fields.every(k=>Object.hasOwn(x,k));
const check=(status,code,next)=>({status,code,next});
const ok=(code)=>check('MATCH',code,'追加確認なし（この検査の範囲のみ）');
const blocked=(code,next)=>check('NOT_CHECKED',code,next);
const fail=(code,next)=>check('MISMATCH',code,next);
export function verify(pack,{python=true,expectedHash,rawHash}={}){
  const checks={};
  const id=typeof pack?.lot_id==='string'&&ID.test(pack.lot_id)?pack.lot_id:null;
  const shape=keys(pack,['schema','lot_id','methodology','formula_version','units','price_assumption','evidence','preview_input','valuation_receipt'])&&pack.schema==='naft-buyer-pack/1'&&id!==null;
  checks.pack=shape?ok('PACK_SCHEMA'):fail('PACK_SCHEMA','対応するv1の合成ロット検証パックを再提出してください。');
  checks.original=expectedHash===undefined?blocked('NO_EXTERNAL_ANCHOR','発行元から独立に取得したパックのSHA-256があれば照合してください。'):
    HEX.test(expectedHash)&&rawHash===expectedHash?ok('EXTERNAL_HASH_MATCH'):fail('EXTERNAL_HASH_MISMATCH','別経路で取得した元パックのSHA-256と受領ファイルを確認してください。');
  const version=shape&&pack.methodology===METHODOLOGY&&pack.formula_version===VERSION&&pack.valuation_receipt?.formula_version===VERSION;
  checks.version=version?ok('SUPPORTED_VERSION'):fail('VERSION_MISMATCH','方法論・換算式の版を確認し、対応する検証器とパックを取得してください。');
  const units=shape&&eq(pack.units,UNITS);
  checks.units=units?ok('UNIT_MATCH'):fail('UNIT_MISMATCH','数量はmicro_tCO2e、単価はJPY/tCO2e、確率・手数料はbps、費用はJPYで再提出してください。');

  const records=new Map();
  let malformed=false;
  if(!Array.isArray(pack?.evidence)||pack.evidence.length>2)malformed=true;
  else for(const entry of pack.evidence){
    if(!keys(entry,['ref','sha256','content'])||![LOT,MANIFEST].includes(entry.ref)||records.has(entry.ref)||!HEX.test(entry.sha256)||typeof entry.content!=='string'){malformed=true;continue;}
    records.set(entry.ref,entry);
  }
  const missing=[LOT,MANIFEST].filter(ref=>!records.has(ref));
  checks.completeness=missing.length?check('MISSING','EVIDENCE_MISSING','再提出が必要: '+missing.join(', ')):ok('EVIDENCE_PRESENT');
  const changed=[...records].filter(([,v])=>sha(v.content)!==v.sha256).map(([ref])=>ref);
  if(malformed||changed.length)checks.evidence=fail('EVIDENCE_MISMATCH','証憑の参照・重複・SHA-256を確認し、元データを再提出してください。'+(changed.length?' 対象: '+changed.join(', '):''));
  else if(missing.length)checks.evidence=blocked('EVIDENCE_INCOMPLETE','不足証憑の再提出後に一致を確認してください。');
  else {
    try{
      const lot=JSON.parse(records.get(LOT).content), manifest=JSON.parse(records.get(MANIFEST).content), input=pack.preview_input;
      const digest=records.get(LOT).sha256;
      const {synthetic,...item}=lot;
      if(synthetic!==true||!keys(item,['serial','registry_state','custody','duplicate_claim_flag','denomination_tco2e'])||item.serial!==id||
        !eq(manifest,{schema:'naft-buyer-source-manifest/1',lot_id:id,methodology:METHODOLOGY,evidence:[{ref:LOT,sha256:digest}]})||
        input?.mode!=='SYNTHETIC_REGISTRY'||input.source_package_hash!==records.get(MANIFEST).sha256||
        !eq(input.items,[{...item,evidence_digest:digest}])||!eq(input.quote,{price_per_unit_jpy:'0',fee_bps:0}))
        throw Error('binding');
      checks.evidence=ok('EVIDENCE_AND_REFERENCES_MATCH');
    }catch{checks.evidence=fail('EVIDENCE_BINDING_MISMATCH','ロットID・証憑内容・マニフェスト・既存プレビューの参照を照合し、整合する資料を再提出してください。');}
  }
  const a=pack?.price_assumption, scenario=pack?.valuation_receipt?.scenario;
  const dateOK=typeof a?.as_of==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(a.as_of)&&!Number.isNaN(Date.parse(a.as_of))&&new Date(a.as_of).toISOString().slice(0,10)===a.as_of;
  const price=keys(a,['synthetic','source','as_of','value'])&&a.synthetic===true&&a.source==='NAFT_RESEARCH_ASSUMPTION'&&dateOK&&typeof a.value==='string'&&a.value===scenario?.price_jpy_per_t;
  checks.price=price?ok('SYNTHETIC_PRICE_DISCLOSED'):fail('PRICE_ASSUMPTION_INVALID','合成価格のフラグ・根拠・基準日・単価を確認してください。実勢価格は本v1の対象外です。');
  let result=null;
  checks.calculation=blocked('CALCULATION_NOT_CHECKED','先に版・単位・価格仮定・パック形式を確認してください。');
  checks.python=blocked('PYTHON_NOT_CHECKED','計算条件を確認後、独立Python検証を実行してください。');
  if(version&&units&&price&&shape){
    try{
      if(pack.preview_input?.mode!=='SYNTHETIC_REGISTRY'||pack.preview_input.items?.length!==1||pack.preview_input.items[0].serial!==id)throw Error('lot');
      const {quantity_micro,...assumptions}=scenario;
      const replay=fromMRVPreview(pack.preview_input,assumptions);
      if(!eq(replay,pack.valuation_receipt))throw Error('receipt');
      result=replay.result;
      checks.calculation=ok('VALUATION_RECEIPT_REPRODUCED');
      if(python){
        const run=spawnSync('python3',[fileURLToPath(new URL('../../valuation/oracle.py',import.meta.url))],{input:JSON.stringify([replay.scenario]),encoding:'utf8',timeout:5000,maxBuffer:65536});
        if(run.error||run.status!==0)checks.python=blocked('PYTHON_UNAVAILABLE','Python 3を用意し、再実行してください。');
        else {
          try{checks.python=eq(JSON.parse(run.stdout),[result])?ok('PYTHON_FRACTION_MATCH'):fail('PYTHON_MISMATCH','独立Pythonと既存エンジンの計算結果を調査してください。');}
          catch{checks.python=fail('PYTHON_OUTPUT_INVALID','独立Pythonの実行結果を確認してください。');}
        }
      }
    }catch{checks.calculation=fail('VALUATION_RECEIPT_MISMATCH','入力値・ロット数量・換算結果・既存受領証のハッシュを照合して再提出してください。');}
  }
  const consistent=Object.entries(checks).every(([k,v])=>k==='original'&&expectedHash===undefined||v.status==='MATCH');
  return {schema:'naft-buyer-verification/1',lot_id:id,checks,result,
    review_status:consistent?'REPRODUCED_NOT_PURCHASE_APPROVAL':'REVIEW_REQUIRED',
    purchase_approval:'NOT_ASSESSED',formal_certification:false,market_quote:false,
    limitations:['ハッシュは受領データと参照の一致のみを確認します。自己整合的な差し替えは独立に入手した元ハッシュなしでは識別できません。','元の主張の真偽、公的認証、権利、実勢価格、購入適否は未確認です。合成ロットのみ。']};
}
const labels={pack:'パック形式',original:'独立に入手した元ハッシュ',version:'方法論・換算式の版',units:'入力単位',completeness:'証憑の不足',evidence:'証憑・参照の一致',price:'合成価格の開示',calculation:'算定の再現',python:'独立Python照合'};
export function summary(r){
  const status={MATCH:'一致／確認済み',MISSING:'不足',MISMATCH:'不一致',NOT_CHECKED:'未確認'};
  return ['# NaFT Market｜買い手用検証票（合成・研究用）','',
    'ロット: '+(r.lot_id??'不明'),'総合: '+r.review_status+' / 購入適否: 未評価','',
    ...(r.result?['仮定による総額: '+r.result.gross_jpy+' 円','期待純額試算: '+r.result.expected_net_jpy+' 円','損益分岐単価: '+(r.result.break_even_price_jpy_per_t??'算定不能')+' 円/tCO2e','※ 一致した計算値であり、認証額・市場価格・購入推奨ではありません。','']:['評価額は再現できていません。','']),
    ...Object.entries(r.checks).map(([k,v])=>'- '+labels[k]+'：'+status[v.status]+'（'+v.code+'） '+v.next),
    '',...r.limitations].join('\n')+'\n';
}
