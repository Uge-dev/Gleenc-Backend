import { env } from '../config/env.js';
import { HttpError } from '../lib/http-error.js';
import { adminMfaRequired, staffStepUpFresh } from '../lib/admin-mfa.js';
import { operationsOrigin } from '../shared/admin-operations.js';
import { operationsPage } from '../shared/admin-operations-pages.js';

export function legacyStaffOrigin(){
  try{const url=new URL(process.env.ADMIN_LEGACY_ORIGIN||'');if(url.username||url.password||url.pathname!=='/'||url.search||url.hash)return null;
    if(url.protocol==='https:'||(!env.isProduction&&url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))return url.origin;
  }catch{}return null;
}
export function assertStaffOrigin(origin){
  if(![operationsOrigin(),legacyStaffOrigin()].filter(Boolean).includes(origin))throw new HttpError(403,'Submit staff requests from the configured secure staff origin.');
}
const signIn='/api/v2/admin/operations/login?reauth=1';
const safeMethods=new Set(['GET','HEAD','OPTIONS']);
export function staffRequestGuard(req,res,next){
  if(!adminMfaRequired() || safeMethods.has(req.method))return next();
  const url=String(req.originalUrl||req.path).split('?')[0].replace(/\/+$/,'');
  const login=url==='/api/admin/login';
  if(!login&&req.auth?.role!=='admin')return next();
  res.set('Cache-Control','no-store');
  assertStaffOrigin(req.get('Origin'));
  if(login||['/api/admin/logout','/api/v2/admin/operations/logout'].includes(url)||staffStepUpFresh(req.auth))return next();
  const message='Verify your staff session again before making this change. Nothing was submitted.';
  if(String(req.get('accept')||'').includes('text/html')||req.is('application/x-www-form-urlencoded')){
    return operationsPage(res,'Verify your staff session',`<main class="login"><h1>Verify again</h1><p>${message}</p><a class="button primary" href="${signIn}">Sign in with your authenticator</a><p>Return to the case and review it again before submitting.</p></main>`,{status:428,user:req.auth});
  }
  return res.status(428).json({success:false,message,error:{code:'ADMIN_STEP_UP_REQUIRED',message},reauthUrl:signIn});
}
