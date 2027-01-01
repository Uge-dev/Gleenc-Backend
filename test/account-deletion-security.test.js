import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-deletion-test-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(dir,'db.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),JWT_SECRET:'isolated-deletion-test-not-for-deployment-1234567890',PAYMENT_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173',ACCOUNT_DELETION_ORIGIN:'https://api.example.test',STORAGE_PROVIDER:'local',AUTO_VERIFY_AUTH:'true'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {now}=await import('../src/shared/core.js');
const {issueDeletionLink,confirmDeletionLink,assertDeletionOrigin}=await import('../src/shared/account-deletion-challenge.js');
const {requestDeletion,finalizeDeletion,deletionCandidates}=await import('../src/shared/account.js');
const {legacyPublicUploadAllowed}=await import('../src/middleware/upload.js');
const {deletionPageHtml}=await import('../src/routes/account-deletion.routes.js');
const {publishDueSocialPosts}=await import('../src/shared/community.js');
const {createSession}=await import('../src/lib/session.js');
const password='StrongTestPassword123!';
const passwordHash=await bcrypt.hash(password,4);
function user(id,role='buyer') {
  db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(id,id,id+'@example.test',passwordHash,role,now(),now());
}
async function link(id) {
  let delivered='';
  await issueDeletionLink(id+'@example.test',{send:async args=>{delivered=args.url;}});
  assert.ok(delivered);
  return new URL(delivered).searchParams.get('token');
}
test('website proof requires an emailed token and password; no GET mutation, no plaintext token, no replay',async()=>{
  user('deletion-member'); user('unrelated');
  const token=await link('deletion-member');
  assert.match(token,/^[a-f0-9]{64}$/);
  const stored=db.prepare('SELECT * FROM shared_deletion_challenges WHERE user_id=?').get('deletion-member');
  assert.notEqual(stored.token_hash,token);
  assert.match(deletionPageHtml(token),/method="post"/);
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id=?').get('deletion-member').is_active,1);
  assert.throws(()=>assertDeletionOrigin('https://evil.example.test'),{status:403});
  assert.doesNotThrow(()=>assertDeletionOrigin('https://api.example.test'));
  const previousOrigin=process.env.ACCOUNT_DELETION_ORIGIN;
  try {
    process.env.ACCOUNT_DELETION_ORIGIN='https://api.gleencit.com';
    for(const origin of ['https://api.gleenc.com','https://api.gleencit.com']) assert.doesNotThrow(()=>assertDeletionOrigin(origin));
    for(const origin of ['https://api.gleencit.com.evil.test','https://api.example.test','null',undefined]) assert.throws(()=>assertDeletionOrigin(origin),{status:403});
  } finally { process.env.ACCOUNT_DELETION_ORIGIN=previousOrigin; }
  let sent=0;
  await issueDeletionLink('deletion-member@example.test',{send:async()=>{sent++;}});
  await issueDeletionLink('missing@example.test',{send:async()=>{sent++;}});
  assert.equal(sent,0);
  await assert.rejects(confirmDeletionLink(token,'incorrect'),{status:401});
  await assert.rejects(confirmDeletionLink('f'.repeat(64),password),{status:400});
  const session=createSession('deletion-member');
  db.prepare("INSERT INTO shared_contacts(owner_id,contact_id,created_at) VALUES(?,?,?)").run('deletion-member','unrelated',now());
  db.prepare("INSERT INTO shared_social_posts(id,author_id,caption,media_ids_json,active,created_at) VALUES(?,?,?,?,?,?)").run('scheduled-post','deletion-member','private draft','[]',0,now());
  db.prepare("INSERT INTO shared_social_schedules(post_id,publish_at,created_at) VALUES(?,?,?)").run('scheduled-post','2000-01-01T00:00:00.000Z',now());
  const requested=await confirmDeletionLink(token,password);
  assert.equal(requested.status,'pending');
  db.prepare("INSERT INTO shared_social_posts(id,author_id,caption,media_ids_json,active,created_at) VALUES(?,?,?,?,?,?)").run('unrelated-scheduled','unrelated','public draft','[]',0,now());
  db.prepare("INSERT INTO shared_social_schedules(post_id,publish_at,created_at) VALUES(?,?,?)").run('unrelated-scheduled','2000-01-01T00:00:00.000Z',now());
  publishDueSocialPosts();
  assert.equal(db.prepare('SELECT active FROM shared_social_posts WHERE id=?').get('unrelated-scheduled').active,1);
  assert.equal(db.prepare('SELECT active FROM shared_social_posts WHERE id=?').get('scheduled-post').active,0);
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id=?').get('deletion-member').is_active,0);
  assert.ok(db.prepare('SELECT revoked_at FROM sessions WHERE id=?').get(session.id).revoked_at);
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id=?').get('unrelated').is_active,1);
  await assert.rejects(confirmDeletionLink(token,password),{status:400});
  user('admin-test','admin');
  assert.throws(()=>finalizeDeletion('unrelated','deletion-member'),{status:403});
  assert.throws(()=>finalizeDeletion('admin-test','deletion-member'),{status:409});
  db.prepare("UPDATE shared_deletion_requests SET execute_after=? WHERE user_id=?").run('2000-01-01T00:00:00.000Z','deletion-member');
  const result=finalizeDeletion('admin-test','deletion-member');
  assert.equal(result.status,'retention_review');assert.equal(result.completed,false);
  assert.equal(db.prepare('SELECT email FROM users WHERE id=?').get('deletion-member').email,'deletion-member@deleted.invalid');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shared_contacts WHERE owner_id=?').get('deletion-member').n,0);
  assert.ok(deletionCandidates().some(row=>row.user_id==='deletion-member'&&row.status==='retention_review'));
  assert.throws(()=>finalizeDeletion('admin-test','deletion-member'),{status:409});
});
test('pending payments and wallet funds prevent account deactivation; staff cannot self-delete',async()=>{
  user('pending-topup');
  db.prepare("INSERT INTO shared_topups(id,user_id,amount_kobo,reference,idempotency_key,status,created_at) VALUES(?,?,?,?,?,?,?)").run('test-topup','pending-topup',1000,'ref-test','key-test','pending',now());
  await assert.rejects(requestDeletion('pending-topup',{password,confirm:'DELETE'}),{status:409});
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id=?').get('pending-topup').is_active,1);
  user('wallet-balance');
  db.prepare("INSERT INTO shared_wallet_accounts(user_id,available_kobo,held_kobo) VALUES(?,?,?)").run('wallet-balance',100,0);
  await assert.rejects(requestDeletion('wallet-balance',{password,confirm:'DELETE'}),{status:409});
  await assert.rejects(requestDeletion('admin-test',{password,confirm:'DELETE'}),{status:403});
});
test('legacy storage allows public image fields only; private upload purposes fail closed',()=>{
  for(const field of ['avatar','logo','cover','image','images']) assert.equal(legacyPublicUploadAllowed(field),true);
  for(const field of ['marketPhoto','identityProof','identityDocument','faceImage','selfie','documents','businessDocument','profilePhoto','receipt','attachment','proofImage','proofPhoto','file']) assert.equal(legacyPublicUploadAllowed(field),false);
});

test('deletion link guessing is bounded persistently and expired links cannot be used',async()=>{
  user('deletion-guesses');const token=await link('deletion-guesses');
  for(let i=0;i<5;i++) await assert.rejects(confirmDeletionLink(token,'wrong'),{status:401});
  await assert.rejects(confirmDeletionLink(token,password),{status:400});
  assert.equal(db.prepare("SELECT is_active FROM users WHERE id=?").get('deletion-guesses').is_active,1);
  user('deletion-expiry');const expired=await link('deletion-expiry');
  db.prepare("UPDATE shared_deletion_challenges SET expires_at=? WHERE user_id=?").run('2000-01-01T00:00:00.000Z','deletion-expiry');
  await assert.rejects(confirmDeletionLink(expired,password),{status:400});
});
test('old verification and password recovery grants cannot be used after account disablement',async()=>{
  user('inactive-grants');
  const {createEmailVerificationToken,verifyEmailToken,hashToken}=await import('../src/services/security.service.js');
  const {resetPassword}=await import('../src/services/auth.service.js');
  const verification=createEmailVerificationToken('inactive-grants');
  const resetToken='b'.repeat(64);
  db.prepare("INSERT INTO password_reset_tokens(id,user_id,token_hash,expires_at,created_at) VALUES(?,?,?,?,?)").run('test-reset','inactive-grants',hashToken(resetToken),new Date(Date.now()+60_000).toISOString(),now());
  db.prepare("UPDATE users SET is_active=0 WHERE id=?").run('inactive-grants');
  assert.throws(()=>verifyEmailToken(verification.token),{status:400});
  await assert.rejects(resetPassword({token:resetToken,password:'DifferentStrongPassword23!'}),{status:400});
  assert.equal(db.prepare('SELECT password_hash FROM users WHERE id=?').get('inactive-grants').password_hash,passwordHash);
});

test('restricted beta admission caps memory before multipart buffering and rejects live-payments bypass',async()=>{
  const {mediaAdmissionPolicy}=await import('../src/shared/media-admission.js');
  const env={paymentProvider:'paystack',paystackMode:'test'};
  const beta=mediaAdmissionPolicy(env,{MEDIA_SECURITY_MODE:'beta'});
  assert.equal(beta.maxBytes,25*1024*1024);assert.equal(beta.concurrency,1);assert.equal(beta.blockedInLive,false);
  assert.equal(mediaAdmissionPolicy({...env,paystackMode:'live'},{MEDIA_SECURITY_MODE:'beta'}).blockedInLive,true);
  assert.equal(mediaAdmissionPolicy({...env,paystackMode:'live'},{MEDIA_SECURITY_MODE:'beta',CLAMAV_HOST:'scanner'}).blockedInLive,false);
});
