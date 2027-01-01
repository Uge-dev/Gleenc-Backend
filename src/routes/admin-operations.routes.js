import { Router } from 'express';
import { db } from '../db/database.js';
import { audit } from '../shared/core.js';
import { financeOverview, recordFinanceAttempt } from '../shared/finance.js';
import { financeDashboard } from '../shared/admin-finance-pages.js';
import { verifyWithdrawal } from '../shared/payments.js';
import { processRefund } from '../shared/orders.js';
import { recoverPayment, linkProviderRefund } from '../shared/recovery.js';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { HttpError } from '../lib/http-error.js';
import { requireAdminRole, requireEmailVerified } from '../middleware/auth.js';
import { deleteSession, adminSessionCookieName, adminSessionCookieOptions } from '../lib/session.js';
import { assertOperationsOrigin, operationsQueue, resolveAdminReport, reviewPendingListing, decideDispute, getIssueEvidence, getOperationsMedia } from '../shared/admin-operations.js';
import { operationsLoginPage, operationsDashboard, operationsError, deletionQueuePage } from '../shared/admin-operations-pages.js';
import { verificationQueue, verificationCase, getVerificationEvidence } from '../shared/admin-verification.js';
import { verificationQueuePage, verificationCasePage } from '../shared/admin-verification-pages.js';
import { deletionCandidates, finalizeDeletion } from '../shared/account.js';
import { reviewVerification } from '../shared/verification.js';
import { withMediaFile } from '../shared/media-file-storage.js';
export const adminOperationsRouter = Router();
const base='/api/v2/admin/operations';
adminOperationsRouter.use(rateLimit({windowMs:60_000,limit:120,standardHeaders:'draft-8',legacyHeaders:false}));
adminOperationsRouter.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
adminOperationsRouter.get('/login',(req,res)=>req.auth?.role==='admin' && req.query.reauth!=='1' ? res.redirect(303,base+'/page') : operationsLoginPage(res));
adminOperationsRouter.get('/',(_req,res)=>res.redirect(303,base+'/page'));
adminOperationsRouter.get('/page',(req,res,next)=>req.auth?next():res.redirect(303,base+'/login'));
adminOperationsRouter.use(requireAdminRole,requireEmailVerified);
adminOperationsRouter.use((req,_res,next)=>{if(!['GET','HEAD','OPTIONS'].includes(req.method))assertOperationsOrigin(req.get('Origin'));next();});
const actor=req=>req.auth.user_id;
adminOperationsRouter.get('/page',(req,res)=>{try{return operationsDashboard(res,operationsQueue(actor(req),{...req.query,limit:20}),req.auth);}catch(e){return operationsError(res,e,req.auth);}});
adminOperationsRouter.get('/queue',(req,res)=>res.json({success:true,data:operationsQueue(actor(req),req.query)}));
adminOperationsRouter.get('/finance',(req,res)=>{try{return financeDashboard(res,financeOverview(actor(req)),req.auth);}catch(e){return operationsError(res,e,req.auth);}});
adminOperationsRouter.get('/finance/overview',(req,res)=>res.json({success:true,data:financeOverview(actor(req))}));
adminOperationsRouter.get('/deletions',(req,res)=>{try{return deletionQueuePage(res,deletionCandidates(),req.auth);}catch(e){return operationsError(res,e,req.auth);}});
adminOperationsRouter.post('/deletions/:id/cleanup',(req,res)=>{
  try {
    z.object({confirmed:z.literal('yes')}).strict().parse(req.body);
    finalizeDeletion(actor(req),req.params.id);
    return res.redirect(303,base+'/deletions');
  } catch(e) { return operationsError(res,e,req.auth); }
});
adminOperationsRouter.get('/verifications',(req,res)=>{
  try{return verificationQueuePage(res,verificationQueue(actor(req),{...req.query,limit:20}),req.auth);}
  catch(e){return operationsError(res,e,req.auth);}
});
adminOperationsRouter.get('/verifications/:id',(req,res)=>{
  try{return verificationCasePage(res,verificationCase(actor(req),req.params.id),req.auth);}
  catch(e){return operationsError(res,e,req.auth);}
});
adminOperationsRouter.post('/verifications/:id/review',(req,res)=>{
  try {
    const input=z.object({decision:z.enum(['approve','needs_changes','reject']),revision:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().trim().min(5).max(1000),confirmed:z.literal('yes'),payoutOwnershipConfirmed:z.literal('yes').optional()}).strict().parse(req.body);
    reviewVerification(actor(req),req.params.id,{decision:input.decision,reason:input.reason,payoutOwnershipConfirmed:input.payoutOwnershipConfirmed==='yes',expectedRevision:input.revision});
    return res.redirect(303,base+'/verifications/'+encodeURIComponent(req.params.id));
  } catch(e) { return operationsError(res,e,req.auth); }
});
adminOperationsRouter.get('/verifications/:id/media/:mediaId',async(req,res)=>{
  await sendEvidence(res,getVerificationEvidence(actor(req),req.params.id,req.params.mediaId),false,false);
});
const checkSchema=z.object({note:z.string().trim().min(5).max(2000),confirmed:z.literal('yes')}).strict();
adminOperationsRouter.post('/finance/:kind/:id/verify',async(req,res)=>{
  let job;
  try{
    const {note}=checkSchema.parse(req.body);
    const {kind,id}=req.params;
    if(kind==='withdrawals'){
      const r=db.prepare("SELECT user_id FROM shared_transfers WHERE id=? AND status='pending'").get(id);
      if(!r)throw new HttpError(409,'Withdrawal is not awaiting verification.');
      job='withdrawal';await verifyWithdrawal(r.user_id,id);
    }else if(kind==='refunds'){
      if(!db.prepare("SELECT id FROM shared_refunds WHERE id=? AND status='pending' AND provider_id<>''").get(id))throw new HttpError(409,'Refund is not awaiting provider confirmation.');
      job='refund';await processRefund(id);
    }else if(kind==='recoveries'){
      if(!db.prepare("SELECT id FROM shared_payment_recoveries WHERE id=? AND status='pending' AND provider_id<>''").get(id))throw new HttpError(409,'Recovery is not awaiting provider confirmation.');
      job='recovery';await recoverPayment(id);
    }else throw new HttpError(422,'Invalid reconciliation type.');
    recordFinanceAttempt(job,id);audit(actor(req),'staff-payment-check',id,{kind,note});return res.redirect(303,base+'/finance');
  }catch(e){if(job)recordFinanceAttempt(job,req.params.id,e);return operationsError(res,e,req.auth);}
});
adminOperationsRouter.post('/finance/:kind/:id/link',async(req,res)=>{
  try{
    const input=checkSchema.extend({providerId:z.string().regex(/^[0-9]{1,30}$/)}).parse(req.body);
    const {kind,id}=req.params;
    if(!['refunds','recoveries'].includes(kind))throw new HttpError(422,'Invalid reconciliation type.');
    await linkProviderRefund(actor(req),id,input.providerId,kind==='recoveries');
    audit(actor(req),'staff-refund-link',id,{kind,note:input.note});
    return res.redirect(303,base+'/finance');
  }catch(e){return operationsError(res,e,req.auth);}
});
const decision=z.object({decision:z.string().max(16),note:z.string().trim().min(5).max(2000),confirmed:z.literal('yes')}).strict();
const perform=(section,actions,fn)=>(req,res)=>{try{const input=decision.parse(req.body);if(!actions.includes(input.decision))throw new HttpError(422,'Invalid review action.');fn(actor(req),req.params.id,input);return res.redirect(303,base+'/page?section='+section);}catch(e){return operationsError(res,e,req.auth);}};
adminOperationsRouter.post('/reports/:id',perform('reports',['close','hide'],(admin,id,d)=>resolveAdminReport(admin,id,{note:d.note,hide:d.decision==='hide'})));
adminOperationsRouter.post('/listings/:id',perform('listings',['approve','reject'],(admin,id,d)=>reviewPendingListing(admin,id,{approved:d.decision==='approve',note:d.note})));
adminOperationsRouter.post('/disputes/:id',perform('disputes',['reject','refund'],(admin,id,d)=>decideDispute(admin,id,{decision:d.decision,note:d.note})));
async function sendEvidence(res,row,inline=false,allowPublicCloud=true){
  res.set({'Cache-Control':'private, no-store','Content-Security-Policy':"default-src 'none'; sandbox",'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});
  if(!inline)res.attachment(row.name||'evidence');res.type(row.mime_type);
  await withMediaFile(row,target=>new Promise((resolve,reject)=>res.sendFile(target,{cacheControl:false,lastModified:false},error=>error&&!res.headersSent&&!res.destroyed?reject(error):resolve())),{allowPublicCloud});
}
adminOperationsRouter.get('/disputes/:id/evidence/:mediaId',async(req,res)=>{await sendEvidence(res,getIssueEvidence(actor(req),req.params.id,req.params.mediaId));});
adminOperationsRouter.get('/:section/:id/media/:mediaId',async(req,res)=>{const section=z.enum(['reports','listings']).parse(req.params.section);const row=getOperationsMedia(actor(req),section,req.params.id,req.params.mediaId);const inline=req.query.download!=='1'&&/^image\/(jpeg|png|webp|gif)$/.test(row.mime_type);await sendEvidence(res,row,inline);});
adminOperationsRouter.post('/logout',(req,res)=>{deleteSession(req.cookies?.[adminSessionCookieName]);res.clearCookie(adminSessionCookieName,adminSessionCookieOptions());res.redirect(303,base+'/login');});
