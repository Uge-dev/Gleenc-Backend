import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-mobile-repair-'));
Object.assign(process.env,{
 NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_URL:'',DATABASE_PATH:path.join(dir,'test.sqlite'),
 UPLOADS_PATH:path.join(dir,'uploads'),SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),STORAGE_PROVIDER:'local',
 JWT_SECRET:'mobile-repair-test-secret-with-at-least-forty-eight-characters',AUTO_VERIFY_AUTH:'true',PAYMENT_PROVIDER:'local',
 EMAIL_PROVIDER:'',BREVO_API_KEY:'',SMTP_HOST:'',FRONTEND_URL:'http://localhost:5173',SELLER_TIER_ENFORCEMENT:'true',
 TWILIO_ACCOUNT_SID:'',TWILIO_AUTH_TOKEN:'',TWILIO_VERIFY_SERVICE_SID:'',
});
const {app}=await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {TERMS_VERSION}=await import('../src/shared/core.js');
const {createSession,adminSessionCookieName}=await import('../src/lib/session.js');
const {reviewVerification}=await import('../src/shared/verification.js');
const {verifyEmailToken,createEmailVerificationToken}=await import('../src/services/security.service.js');
const users={},media={};
const call=(who,method,route,body)=>{const req=request(app)[method]('/api/v2'+route);if(users[who])req.set('Authorization','Bearer '+users[who].session.accessToken);if(body!==undefined)req.send(body);return req;};
const ok=async req=>{const response=await req;assert.equal(response.status,200,JSON.stringify(response.body));return response.body.data;};
async function register(who){const phone={seller:'+2348012345691',other:'+2348012345692',admin:'+2348012345693'}[who];assert.ok(phone,'test registration requires a unique phone fixture');users[who]=await ok(call(null,'post','/auth/register',{name:'Test '+who,email:who+'@repair.test',phone,password:'StrongPassword123!',client:'mobile'}));await ok(call(who,'post','/me/terms',{version:TERMS_VERSION}));return users[who];}

test('welcome alerts are persisted once and refreshing an account preserves read state',async()=>{
 await register('seller');await register('other');await register('admin');
 let notices=await ok(call('seller','get','/notifications'));
 const welcome=notices.notifications.find(n=>n.kind==='welcome');assert(welcome);assert.equal(welcome.title,'Welcome to Gleenc');assert(welcome.body);
 await ok(call('seller','post','/notifications/read',{ids:[welcome.id]}));
 await ok(call('seller','get','/me'));await ok(call('seller','get','/me'));
 notices=await ok(call('seller','get','/notifications'));assert.equal(notices.notifications.filter(n=>n.kind==='welcome').length,1);assert.equal(notices.notifications.find(n=>n.kind==='welcome').unread,false);
});

test('profile updates fill an existing empty completion timestamp and Tier 1 is server-persisted',async()=>{
 const uid=users.seller.user.id;
 db.prepare("INSERT INTO account_profiles(user_id,username,display_name,bio,activities,interests,completed_at,updated_at) VALUES(?,'','','','[]','[]','',?) ON CONFLICT(user_id) DO UPDATE SET completed_at=''").run(uid,new Date().toISOString());
 await ok(call('seller','patch','/me/profile',{profile:{name:'Test Seller',username:'repair_seller',country:'Nigeria',state:'Delta',city:'Warri',activities:['selling']}}));
 assert(db.prepare('SELECT completed_at FROM account_profiles WHERE user_id=?').get(uid).completed_at);
 const beforeSelling=await ok(call('seller','get','/me/verification'));assert.equal(beforeSelling.tier,0);assert(beforeSelling.missingRequirements.includes('selling'));
 await ok(call('seller','put','/me/selling',{name:'Repair Store',coverage:'Delta',deliveryFee:0,deliveryDays:2,dispatchAddress:'5 Test Street',phone:'08012345678'}));
 await ok(call('seller','put','/catalogue/coverage',{worldwide:false,countries:['Nigeria'],states:['Delta'],regions:[],localities:[]}));
 let status=await ok(call('seller','get','/me/verification'));assert.equal(status.tier,1);assert.equal(status.checks.phone,false);assert(!status.missingRequirements.includes('phone'));assert.equal(status.status,'approved');
 // Phone verification is optional for Tier 1. Simulate a provider-approved flag only in this isolated test DB, and confirm that it does not re-award the tier.
 db.prepare('UPDATE users SET phone_verified=1,phone_verified_at=? WHERE id=?').run(new Date().toISOString(),uid);
 status=await ok(call('seller','get','/me/verification'));assert.equal(status.tier,1);assert.equal(status.checks.phone,true);assert.equal(status.status,'approved');assert.equal(db.prepare('SELECT approved_tier FROM shared_verification WHERE user_id=?').get(uid).approved_tier,1);
 await ok(call('seller','get','/me/verification'));
 assert.equal(db.prepare("SELECT COUNT(*) n FROM shared_notifications WHERE user_id=? AND kind='tier-approved'").get(uid).n,1);
});

test('modern multipart photo bytes upload and can update only their owning profile',async()=>{
 await ok(call('seller','post','/me/terms',{version:TERMS_VERSION}));
 const image=await sharp({create:{width:32,height:32,channels:3,background:'#ddd'}}).png().toBuffer();
 const form=new FormData();form.append('kind','avatar');form.append('file',new Blob([image],{type:'image/png'}),'profile.png');
 const encoded=new Request('https://upload.test',{method:'POST',body:form});
 const response=await request(app).post('/api/v2/media').set('Authorization','Bearer '+users.seller.session.accessToken)
  .set('Content-Type',encoded.headers.get('content-type')).send(Buffer.from(await encoded.arrayBuffer()));
 assert.equal(response.status,200,JSON.stringify(response.body));media.avatar=response.body.data.id;
 await ok(call('seller','patch','/me/profile',{avatarId:media.avatar}));
 assert.equal((await call('other','patch','/me/profile',{avatarId:media.avatar})).status,422);
 assert.equal((await ok(call('other','get','/me'))).user.avatarUrl,null);
 const account=await ok(call('seller','get','/me'));assert(account.user.avatarUrl);
 const product=await request(app).post('/api/v2/media').set('Authorization','Bearer '+users.seller.session.accessToken).field('kind','image').attach('file',image,'product.png');assert.equal(product.status,200);media.product=product.body.data.id;
});

test('invalid verification forms return readable field errors instead of validator internals',async()=>{
 const response=await call('seller','post','/me/verification',{tier:2,legalName:'',documentType:'passport',documentIds:[],address:'',addressEvidenceIds:[]});
 assert.equal(response.status,422);assert.equal(response.body.code,'VALIDATION_ERROR');assert.match(response.body.message,/identity document/);assert(!/Too small|expected string|Zod/i.test(response.body.message));assert(response.body.fieldErrors.legalName);assert(response.body.fieldErrors.documentIds);
});

test('Tier 3 reuses approved identity and requires distinct additional evidence and review',async()=>{
 const pdf=Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF');
 const upload=await request(app).post('/api/v2/media').set('Authorization','Bearer '+users.seller.session.accessToken).field('kind','document').attach('file',pdf,'identity.pdf');assert.equal(upload.status,200);media.identity=upload.body.data.id;
 let result=await ok(call('seller','post','/me/verification',{tier:2,legalName:'Test Seller',documentType:'national_id',documentIds:[media.identity],address:'5 Test Street'}));assert.equal(result.status,'under_review');assert.equal(result.tier,1);
 db.prepare("UPDATE users SET role='admin' WHERE id=?").run(users.admin.user.id);
 db.prepare('INSERT INTO commerce_payout_recipients(user_id,recipient_code,account_name,bank_code,account_last4,updated_at) VALUES(?,?,?,?,?,?)').run(users.seller.user.id,'RCP_TEST','Test Seller','058','1234',new Date().toISOString());
 reviewVerification(users.admin.user.id,users.seller.user.id,{decision:'approve',payoutOwnershipConfirmed:true});
 result=await ok(call('seller','get','/me/verification'));assert.equal(result.tier,2);
 assert.equal((await call('seller','post','/me/verification',{tier:3,address:'5 Test Street',addressEvidenceIds:[],sourceOfGoods:'Local suppliers'})).status,422);
 const addressUpload=await request(app).post('/api/v2/media').set('Authorization','Bearer '+users.seller.session.accessToken).field('kind','document').attach('file',pdf,'address.pdf');assert.equal(addressUpload.status,200);
 result=await ok(call('seller','post','/me/verification',{tier:3,address:'5 Test Street',addressEvidenceIds:[addressUpload.body.data.id],sourceOfGoods:'We buy directly from registered local manufacturers.',businessName:'Test Business'}));
 assert.equal(result.tier,2);assert.equal(result.requestedTier,3);assert.equal(result.status,'under_review');assert.equal(result.submission.legalName,'Test Seller');
 assert.equal((await call('seller','post','/admin/verifications/'+users.seller.user.id+'/review',{decision:'approve',payoutOwnershipConfirmed:true})).status,403);
 reviewVerification(users.admin.user.id,users.seller.user.id,{decision:'approve',payoutOwnershipConfirmed:true});
 assert.equal((await ok(call('seller','get','/me/verification'))).tier,3);
});

test('drafts remain private, published posts appear in feed, and future schedules stay hidden',async()=>{
 db.prepare("UPDATE stores SET verified=1,verification_status='verified' WHERE owner_id=?").run(users.seller.user.id);
 const body={name:'Test product',description:'A real listing',category:'Kitchen',priceKobo:100000,stock:3,mediaIds:[media.product],imageAiUse:[{mediaId:media.product,use:'none'}],publication:'draft'};
 const draft=await ok(call('seller','post','/products',body));
 assert(!(await ok(call(null,'get','/feed'))).posts.some(post=>post.product.id===draft.id));
 await ok(call('seller','put','/products/'+draft.id,{...body,publication:'publish'}));
 assert((await ok(call(null,'get','/feed'))).posts.some(post=>post.product.id===draft.id));
 const scheduled=await ok(call('seller','post','/products',{...body,publication:'schedule',publishAt:new Date(Date.now()+3600000).toISOString()}));
 assert(!(await ok(call(null,'get','/feed'))).posts.some(post=>post.product.id===scheduled.id));
});

test('email verification creates one successful account notification',async()=>{
 const uid=users.other.user.id;db.prepare('UPDATE users SET email_verified=0 WHERE id=?').run(uid);
 const token=createEmailVerificationToken(uid);verifyEmailToken(token.token);
 const feed=await ok(call('other','get','/notifications'));assert.equal(feed.notifications.filter(n=>n.kind==='email-verified').length,1);assert.equal(feed.notifications.find(n=>n.kind==='email-verified').title,'Email verified');
});

test('scanner outages have a user-facing message without internal implementation details',async()=>{
 const {safeErrorMessage}=await import('../src/lib/safe-error-message.js');
 assert.equal(safeErrorMessage(new Error('File scanning is unavailable.'),{status:503}), 'File safety checks are temporarily unavailable. Please try again shortly.');
});
