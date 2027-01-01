import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-staff-mfa-'));
// These are fixed public TEST ONLY values, never real staff keys.
const seedA='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',seedB='MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U',seedC='ONSWG4TFOQXGIZLNOAXGIZLNOAXGIZLN';
const keys={'staff-a@example.test':seedA,'staff-b@example.test':seedB,'staff-c@example.test':seedC};
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_URL:'',DATABASE_PATH:path.join(dir,'db.sqlite'),UPLOADS_PATH:path.join(dir,'uploads'),SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),JWT_SECRET:'isolated-test-staff-mfa-not-for-deployment-1234567890',PAYMENT_PROVIDER:'local',STORAGE_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173',ADMIN_OPERATIONS_ORIGIN:'https://api.example.test',ADMIN_MFA_REQUIRED:'true',ADMIN_MFA_TOTP_SECRETS:JSON.stringify(keys)});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {createSession,verifySessionToken,adminSessionCookieOptions}=await import('../src/lib/session.js');
const {decodeStaffSecret,totpCode,staffStepUpFresh,staffSecret}=await import('../src/lib/admin-mfa.js');
const {authenticateAdmin}=await import('../src/services/admin-auth.service.js');
const {staffRequestGuard,assertStaffOrigin}=await import('../src/middleware/staff-guard.js');
const {operationsLoginPage}=await import('../src/shared/admin-operations-pages.js');
const {deliveryAdminLoginPage}=await import('../src/shared/delivery-pages.js');
const password='ExampleStaffPassword!123',passwordHash=await bcrypt.hash(password,4),stamp=new Date().toISOString();
for(const [id,role] of [['staff-a','admin'],['staff-b','admin'],['staff-c','admin'],['member','buyer']])db.prepare('INSERT INTO users(id,name,email,password_hash,role,email_verified,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').run(id,id,id+'@example.test',passwordHash,role,stamp,stamp);
const currentStep=()=>Math.floor(Date.now()/30000);
const code=(seed,step=currentStep())=>totpCode(decodeStaffSecret(seed),step);
let sessionA,sessionB;
test('RFC TOTP vector, canonical secret, individual key and no password-only admin session',async()=>{
  assert.equal(totpCode(Buffer.from('12345678901234567890'),1,8),'94287082');assert.equal(decodeStaffSecret('invalid'),null);
  assert.throws(()=>createSession('staff-a'),{status:403});assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get('staff-a').n,0);
  await assert.rejects(authenticateAdmin({email:'staff-a@example.test',password}),{status:401});
  await assert.rejects(authenticateAdmin({email:'member@example.test',password,otp:code(seedA)}),{status:401});
  assert.ok(verifySessionToken(createSession('member').token,'user'));
  sessionA=(await authenticateAdmin({email:'staff-a@example.test',password,otp:code(seedA)})).session;
  assert.ok(verifySessionToken(sessionA.token,'admin'));
  assert.throws(()=>verifySessionToken(sessionA.token,'user'));
  assert.equal(adminSessionCookieOptions().sameSite,'strict');assert.equal(adminSessionCookieOptions().httpOnly,true);
});
test('the same authenticator time step cannot be used twice or by another admin',async()=>{
  const used=Number(db.prepare('SELECT last_step FROM shared_admin_mfa_codes WHERE user_id=?').get('staff-a').last_step);
  await assert.rejects(authenticateAdmin({email:'staff-a@example.test',password,otp:code(seedA,used)}),{status:401});
  const mismatch=code(seedA);const own=[-1,0,1].map(i=>code(seedB,currentStep()+i));assert.ok(!own.includes(mismatch),'fixed test keys should not collide in this window');
  await assert.rejects(authenticateAdmin({email:'staff-b@example.test',password,otp:mismatch}),{status:401});
  sessionB=(await authenticateAdmin({email:'staff-b@example.test',password,otp:code(seedB)})).session;
  assert.ok(verifySessionToken(sessionB.token,'admin'));assert.ok(verifySessionToken(sessionA.token,'admin'));
});
test('failed attempts are persistent and bound to each admin, even if correct code follows',async()=>{
  const wrong=['000000','111111','222222','333333'].find(x=>![-1,0,1].map(i=>code(seedC,currentStep()+i)).includes(x));
  for(let i=0;i<5;i++)await assert.rejects(authenticateAdmin({email:'staff-c@example.test',password,otp:wrong}),{status:i===4?429:401});
  await assert.rejects(authenticateAdmin({email:'staff-c@example.test',password,otp:code(seedC)}),{status:429});
  assert.equal(Number(db.prepare('SELECT failed_count FROM shared_admin_login_limits WHERE user_id=?').get('staff-c').failed_count),5);
  assert.ok(verifySessionToken(sessionB.token,'admin'));
});
test('secret removal, rotation or duplicate configuration fails closed for sessions',()=>{
  process.env.ADMIN_MFA_TOTP_SECRETS=JSON.stringify({...keys,'staff-a@example.test':seedB});assert.equal(staffSecret('staff-a@example.test'),null);assert.equal(verifySessionToken(sessionA.token,'admin'),null);
  const changed={...keys};delete changed['staff-a@example.test'];process.env.ADMIN_MFA_TOTP_SECRETS=JSON.stringify(changed);assert.equal(verifySessionToken(sessionA.token,'admin'),null);assert.ok(verifySessionToken(sessionB.token,'admin'));
  process.env.ADMIN_MFA_TOTP_SECRETS=JSON.stringify(keys);
  assert.equal(verifySessionToken(sessionA.token,'admin'),null);
});
function req(auth,{method='POST',origin='https://api.example.test',url='/api/admin/reset',accept='application/json'}={}){return {auth,method,originalUrl:url,get(name){return {origin,accept}[name.toLowerCase()]},is(){return false}};}
function response(){return {code:200,body:null,set(){return this},status(n){this.code=n;return this},json(v){this.body=v;return this},send(v){this.body=v;return this}};}
test('staff write guard rejects cross-origin and stale sessions, permits fresh reauth and logout only',()=>{
  const auth=verifySessionToken(sessionB.token,'admin');let calls=0;const next=()=>calls++;
  assert.doesNotThrow(()=>assertStaffOrigin('https://api.example.test'));assert.throws(()=>staffRequestGuard(req(auth,{origin:'https://evil.example'}),response(),next),{status:403});
  staffRequestGuard(req(auth),response(),next);assert.equal(calls,1);
  const old=new Date(Date.now()-11*60000).toISOString();db.prepare('UPDATE sessions SET created_at=? WHERE id=?').run(old,sessionB.id);db.prepare('UPDATE shared_admin_mfa_sessions SET verified_at=? WHERE session_id=?').run(old,sessionB.id);
  const stale=verifySessionToken(sessionB.token,'admin');assert.ok(stale);assert.equal(staffStepUpFresh(stale),false);
  const res=response();staffRequestGuard(req(stale),res,next);assert.equal(res.code,428);assert.equal(res.body.error.code,'ADMIN_STEP_UP_REQUIRED');assert.equal(calls,1);
  staffRequestGuard(req(stale,{url:'/api/admin/logout'}),response(),next);assert.equal(calls,2);
  staffRequestGuard(req(null,{url:'/api/admin/login'}),response(),next);assert.equal(calls,3);
  assert.throws(()=>staffRequestGuard(req(null,{url:'/api/admin/login',origin:null}),response(),next),{status:403});
});
test('staff idle/absolute timeout and password rotation invalidate cookies',async()=>{
  db.prepare('UPDATE sessions SET last_used_at=? WHERE id=?').run(new Date(Date.now()-16*60000).toISOString(),sessionB.id);assert.equal(verifySessionToken(sessionB.token,'admin'),null);
  const usedA=Number(db.prepare('SELECT last_step FROM shared_admin_mfa_codes WHERE user_id=?').get('staff-a').last_step);
  const renewed=(await authenticateAdmin({email:'staff-a@example.test',password,otp:code(seedA,Math.max(currentStep(),usedA+1))})).session;
  assert.ok(verifySessionToken(renewed.token,'admin'));
  db.prepare('UPDATE users SET last_password_change_at=? WHERE id=?').run(new Date(Date.now()+1000).toISOString(),'staff-a');assert.equal(verifySessionToken(renewed.token,'admin'),null);
  const usedB=Number(db.prepare('SELECT last_step FROM shared_admin_mfa_codes WHERE user_id=?').get('staff-b').last_step);
  const renewedB=(await authenticateAdmin({email:'staff-b@example.test',password,otp:code(seedB,Math.max(currentStep(),usedB+1))})).session;
  const old=new Date(Date.now()-9*3600000).toISOString();db.prepare('UPDATE sessions SET created_at=?,last_used_at=? WHERE id=?').run(old,new Date().toISOString(),renewedB.id);assert.equal(verifySessionToken(renewedB.token,'admin'),null);
  const logs=db.prepare('SELECT metadata FROM admin_audit_logs WHERE action IN (?,?)').all('admin_login','admin_login_rejected');assert.ok(logs.length>0);assert.ok(logs.every(r=>Object.keys(JSON.parse(r.metadata)).every(k=>['mfa','status'].includes(k))));
});
test('both first-party staff login forms collect a six-digit authenticator code',()=>{
  for(const page of [operationsLoginPage,deliveryAdminLoginPage]){const res=response();page(res);assert.match(res.body,/name="otp"/);assert.match(res.body,/autocomplete="one-time-code"/);}
});
