import { persistentRateLimit } from "../middleware/persistent-rate-limit.js";
import { Router } from 'express';
import { z } from 'zod';
import { assertDeletionOrigin, deletionOrigin, issueDeletionLink, confirmDeletionLink } from '../shared/account-deletion-challenge.js';
import { HttpError } from '../lib/http-error.js';

export const accountDeletionRouter = Router();
const escape = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const shell = (title,content) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(title)+' · GleencIt</title><style>body{margin:0;background:#f8f7f5;color:#171717;font:16px/1.55 system-ui,sans-serif}main{max-width:490px;margin:48px auto;padding:28px;background:white;border:1px solid #e8e5e1;border-radius:24px}h1{font-size:28px;line-height:1.2}label{display:block;font-weight:600;margin:16px 0 6px}input{box-sizing:border-box;width:100%;padding:13px;border:1px solid #b8b5b0;border-radius:12px;font:inherit}button{width:100%;margin-top:18px;padding:14px;border:0;border-radius:12px;background:#ff3c00;color:#fff;font:bold 16px system-ui}a{color:#b32b00}.brand{color:#ff3c00;font-weight:800;font-size:22px}.muted{color:#5f5b57}@media(max-width:560px){main{margin:20px 14px;padding:22px}}</style></head><body><main><div class="brand">GleencIt</div><h1>'+escape(title)+'</h1>'+content+'</main></body></html>';
const start = '<p>Request deletion of your GleencIt marketplace account and associated personal data, even if the app is no longer installed.</p><p class="muted">After confirmation, access and listings are disabled. Deletion is scheduled for review after 30 days. Outstanding orders, disputes and balances must be resolved first. Certain records may be retained for legal, financial and fraud-prevention obligations.</p><form method="post" action="/account-deletion/request"><label for="email">Account email</label><input id="email" name="email" type="email" maxlength="160" required autocomplete="email"><button type="submit">Send confirmation link</button></form><p class="muted">If you signed up with Google or Apple, use the verified-email password recovery process to set a password before confirming deletion.</p>';
export function deletionPageHtml(token = '') {
  if (!/^[a-f0-9]{64}$/.test(token)) return shell('Delete your account',start);
  return shell('Confirm account deletion','<p>Confirm your password to disable the account and schedule deletion. This cannot be undone after deletion is completed.</p><form method="post" action="/account-deletion/confirm"><input type="hidden" name="token" value="'+escape(token)+'"><label for="password">Account password</label><input id="password" name="password" type="password" required maxlength="72" autocomplete="current-password"><label for="confirm">Type DELETE to confirm</label><input id="confirm" name="confirm" required maxlength="6" autocomplete="off"><button type="submit">Request account deletion</button></form><p><a href="/account-deletion">Request a new link</a></p>');
}
const respond = (res,status,title,body) => res.status(status).type('html').send(shell(title,body));
accountDeletionRouter.use((req,res,next)=>{
  res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",'X-Frame-Options':'DENY'});
  if (!deletionOrigin()) return respond(res,503,'Temporarily unavailable','<p>Please contact GleencIt support or try again later.</p>');
  next();
});
const limiter = persistentRateLimit('account-deletion', {windowMs:15*60_000,limit:10,standardHeaders:'draft-8',legacyHeaders:false,handler:(_req,res)=>respond(res,429,'Please wait','<p>Too many requests. Try again in 15 minutes.</p>')});
const sameOrigin = (req,res,next)=>{try{assertDeletionOrigin(req.get('origin'));next();}catch{respond(res,403,'Request refused','<p>Use the official account deletion page.</p>');}};
accountDeletionRouter.get('/',(_req,res)=>res.type('html').send(deletionPageHtml()));
accountDeletionRouter.get('/confirm',(req,res)=>{
  const token = typeof req.query.token==='string'?req.query.token:'';
  if(!/^[a-f0-9]{64}$/.test(token)) return respond(res,400,'Invalid link','<p><a href="/account-deletion">Request a new link</a>.</p>');
  return res.type('html').send(deletionPageHtml(token));
});
accountDeletionRouter.post('/request',sameOrigin,limiter,(req,res)=>{
  const result=z.object({email:z.string().trim().email().max(160)}).strict().safeParse(req.body);
  if(!result.success) return respond(res,422,'Check your email','<p><a href="/account-deletion">Enter a correctly formatted email address</a>.</p>');
  // Same browser response for unknown, rate-limited and existing accounts.
  respond(res,202,'Check your inbox','<p>If an eligible account exists, a confirmation link will be sent. Check your spam folder too. The link expires after 15 minutes.</p><p><a href="/account-deletion">Return to account deletion</a>.</p>');
  void issueDeletionLink(result.data.email).catch(()=>{ /* Never log addresses, links or provider payloads. */ });
});
accountDeletionRouter.post('/confirm',sameOrigin,limiter,async(req,res)=>{
  try {
    const input=z.object({token:z.string().regex(/^[a-f0-9]{64}$/),password:z.string().min(1).max(72),confirm:z.literal('DELETE')}).strict().parse(req.body);
    const result=await confirmDeletionLink(input.token,input.password);
    return respond(res,200,'Deletion requested','<p>Your account access has been disabled. The request is eligible for final review after '+escape(new Date(result.executeAfter).toISOString().slice(0,10))+'.</p>');
  } catch(error) {
    const msg=error instanceof HttpError&&[400,401,409].includes(error.status)?error.message:'The request could not be confirmed. Try again.';
    return respond(res,error instanceof HttpError?error.status:422,'Unable to confirm deletion','<p>'+escape(msg)+'</p><p><a href="/account-deletion">Request a fresh link</a>.</p>');
  }
});
