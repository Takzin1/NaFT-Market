import {isDeepStrictEqual} from 'node:util';
import {instant} from './agriculture.mjs';
import {verifyPackage} from './package.mjs';

// Projection for an operator, never a command or an authorization token.
// #1 AXES.certification_status only permits NOT_CERTIFIED.
export const states=Object.freeze(['ESTIMATED','EVIDENCE_PENDING','UNDER_REVIEW','VERIFIED',
  'CERTIFICATION_PENDING','CERTIFIED','ELIGIBLE','SUSPENDED','RETIRED']);
export function marketView({claim,envelope,anchor,at,retired=false,duplicate=false,revoked=false,submitted=false}) {
  const stop=(state,reason)=>({state,reason,eligible:false,registryAction:null,
    evidence:{status:state==='VERIFIED'?'CURRENT':'STALE',eligible:false}});
  if(retired===true) return stop('RETIRED','LOCAL_RETIREMENT_ONLY');
  if(duplicate!==false || revoked!==false || retired!==false || !instant(at)) return stop('SUSPENDED','RISK_OR_UNKNOWN');
  if(!claim) return stop('EVIDENCE_PENDING','EVIDENCE_REQUIRED');
  if(!claim.scope) return stop('ESTIMATED','INSPECTION_REQUIRED');
  if(!envelope) return stop('UNDER_REVIEW','DECISION_REQUIRED');
  try {
    const replay=verifyPackage(envelope,anchor);
    if(!isDeepStrictEqual(claim,envelope.manifest.claim) || replay.scope!==claim.scope || at<replay.asOf || at>=envelope.manifest.decision.expires)
      return stop('SUSPENDED','STALE_DECISION');
    return submitted===true?stop('CERTIFICATION_PENDING','EXTERNAL_REVIEW_UNCONFIRMED'):stop('VERIFIED','SYNTHETIC_ONLY');
  } catch {return stop('SUSPENDED','REPLAY_FAILED');}
}
