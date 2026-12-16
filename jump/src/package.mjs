import {createPublicKey,generateKeyPairSync,sign,verify} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {issuerKey,hashValue,bytesOf,ensure,HEX,exact} from '../../provenance/src/manifest.mjs';
import {normalize,buildPack} from '../../ingestion/src/ingest.mjs';
import {openStorage,put,syncObjects,readObject} from '../../ingestion/src/storage.mjs';
import {sha} from '../../buyer/src/verify.mjs';
import {inspect,id,instant} from './agriculture.mjs';
import {dependencies} from './delta.mjs';

const issuer='SYN-JUMP';
function assemble(input,decision,prior) {
  const claim=inspect(input);
  const {scope,source,claimId,micro}=claim;
  ensure(exact(decision,['scope','actor','at','expires','reason']) && decision.scope===scope &&
    id(decision.actor) && decision.reason==='SYNTHETIC_REPLAY_REVIEWED' &&
    instant(decision.at) && instant(decision.expires) && decision.at>=source.acquired && decision.at<decision.expires,'STALE_OR_INVALID_DECISION');
  let last=null,lastAt='';
  const scopes=new Set();
  for (const e of prior) {
    ensure(exact(e,['at','scope','previous','result']) && e.previous===last && HEX.test(e.scope)
      && !scopes.has(e.scope) && instant(e.at) && lastAt<=e.at && e.at<=decision.at && e.result==='REPRODUCED','HISTORY');
    scopes.add(e.scope);
    last=hashValue(e);lastAt=e.at;
  }
  ensure(!scopes.has(scope),'HISTORY');
  const quantity=(BigInt(micro)/1000000n)+'.'+String(micro%1000000).padStart(6,'0');
  const normalized=normalize(bytesOf({lot_id:claimId,quantity_tco2e:quantity,price_jpy_per_t:'3000',
    probability_bps:10000,fee_bps:0,cost_jpy:'0',as_of:decision.at.slice(0,10)}),'json');
  const buyer=buildPack(normalized);
  const market={state:'VERIFIED',eligible:false,verifiedMicro:null,certifiedMicro:null,registry:'UNCONFIRMED'};
  return {schema:'naft-agricultural-buyer/2',issuer_id:issuer,claim,decision,market,
    dependencies:dependencies(claim,decision,market),
    history:[...prior,{scope,previous:last,at:decision.at,result:'REPRODUCED'}],buyer,
    raw:input.raw.toString('base64'),pdf:input.pdf?.toString('base64')??null};
}

// Ephemeral key only for the self-contained demo. Pin independently outside this channel in a real review.
export function issue(dir,input,decision,previous=null,privateKey=generateKeyPairSync('ed25519').privateKey) {
  const claim=inspect(input);
  ensure(claim.scope===decision.scope,'REINSPECT_REQUIRED');
  const {db,objects}=openStorage(dir);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS jump(rev INTEGER PRIMARY KEY, activity TEXT, scope TEXT UNIQUE, digest TEXT);
      BEGIN IMMEDIATE`);
    const rows=db.prepare('SELECT * FROM jump WHERE activity=? ORDER BY rev').all(claim.claimId);
    const load=r=>JSON.parse(readObject(objects,r.digest));
    const head=rows.at(-1);
    const existing=head?load(head):null;
    if(existing) {
      const old=verifyPackage(existing.envelope,existing.anchor);
      const oldClaim=existing.envelope.manifest.claim;
      ensure(old.scope===head.scope && oldClaim.claimId===claim.claimId,'HISTORY');
      for(const k of ['farm','field','start','end'])
        ensure(oldClaim.source[k]===claim.source[k],'IDENTITY_CHANGE');
      if(head.scope===claim.scope) {
        // Buyer v1 hashes insertion-ordered JSON. Old content-addressed snapshots
        // may be sorted for signing. Rebuild only after signature and full replay.
        const m=existing.envelope.manifest;
        const restored=assemble(input,m.decision,m.history.slice(0,-1));
        ensure(hashValue(restored)===existing.anchor.manifest_sha256,'REPLAY_MISMATCH');
        existing.envelope.manifest=restored;
        return existing;
      }
    }
    // An activity rename must never re-use a plot-period or evidence identity.
    for (const other of db.prepare('SELECT * FROM jump WHERE activity<>?').all(claim.claimId)) {
      const c=load(other).envelope.manifest.claim;
      const samePlot=c.source.field===claim.source.field;
      ensure(!(samePlot && c.source.start<=claim.source.end && claim.source.start<=c.source.end),'PLOT_OVERLAP');
      ensure(!c.evidence.some(a=>claim.evidence.some(b=>a.evidence===b.evidence)),'EVIDENCE_ID_REUSE');
    }
    ensure((head?.scope??null)===previous,'CORRECTION_REQUIRES_CURRENT_SCOPE');
    const prior=existing?.envelope.manifest.history??[];
    ensure(prior.length===rows.length && rows.every((r,i)=>r.scope===prior[i].scope) &&
      (!prior.length || prior.at(-1).at<=decision.at),'HISTORY');
    const manifest=assemble(input,decision,prior);
    const key=issuerKey(issuer,privateKey);
    const signature={algorithm:'Ed25519',key_sha256:key.key_sha256,value:sign(null,bytesOf(manifest),privateKey).toString('base64')};
    const anchor={schema:'naft-evidence-trust-anchor/1',...key,manifest_sha256:hashValue(manifest)};
    const result={envelope:{manifest,signature},anchor};
    put(objects,input.raw);
    if(input.pdf) put(objects,input.pdf);
    const digest=put(objects,Buffer.from(JSON.stringify(result)));
    syncObjects(objects);
    db.prepare('INSERT INTO jump(activity,scope,digest) VALUES(?,?,?)').run(claim.claimId,claim.scope,digest);
    db.exec('COMMIT');
    return result;
  } finally {db.close();}
}

export function verifyPackage({manifest:m,signature:s},anchor) {
  ensure(anchor?.schema==='naft-evidence-trust-anchor/1' && anchor.issuer_id===issuer && s.algorithm==='Ed25519'
    && anchor.manifest_sha256===hashValue(m),'PIN');
  const der=Buffer.from(anchor.spki_base64,'base64'),key=createPublicKey({key:der,type:'spki',format:'der'});
  ensure(der.toString('base64')===anchor.spki_base64 && key.export({type:'spki',format:'der'}).equals(der)
    && Buffer.from(s.value,'base64').toString('base64')===s.value,'SIGNATURE_ENCODING');
  ensure(key.asymmetricKeyType==='ed25519' && sha(der)===anchor.key_sha256 && s.key_sha256===anchor.key_sha256
    && verify(null,bytesOf(m),key,Buffer.from(s.value,'base64')),'SIGNATURE');
  const expected=assemble({raw:Buffer.from(m.raw,'base64'),format:m.claim.format,source:m.claim.source,
    version:m.claim.method.version,pdf:m.pdf===null?null:Buffer.from(m.pdf,'base64')},m.decision,m.history.slice(0,-1));
  ensure(isDeepStrictEqual(m,expected),'REPLAY_MISMATCH');
  return {status:'REPRODUCED',scope:m.claim.scope,micro:m.claim.micro,grossJPY:m.buyer.valuation_receipt.result.gross_jpy,
    asOf:m.decision.at,eligible:false,authenticity:'UNCONFIRMED',certification:'UNCONFIRMED'};
}
