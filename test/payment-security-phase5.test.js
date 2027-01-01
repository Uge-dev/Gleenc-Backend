import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-phase5-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'data.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'phase5-test-only-private-at-least-48-characters',PAYMENT_PROVIDER:'paystack',PAYSTACK_SECRET_KEY:'sk_test_phase5_mock',PAYSTACK_MODE:'test',FRONTEND_URL:'http://localhost:5173'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {env}=await import('../src/config/env.js');
const {now}=await import('../src/shared/core.js');
const {createTopup,applyCharge,applyWithdrawal,verifyCheckout,verifyTopup,sharedWebhook,providerRequest}=await import('../src/shared/payments.js');
const {walletChange,payFromWallet}=await import('../src/shared/checkout.js');
const {financeOverview}=await import('../src/shared/finance.js');
for(const [id,role] of [['buyer','buyer'],['seller','seller'],['affiliate','buyer'],['other','buyer'],['admin','admin']]){
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@example.test','hash',role,now(),now());
}
const charge=(reference,status='success')=>({reference,status,amount:10000,currency:'NGN',domain:'test'});
const response=data=>new Response(JSON.stringify({status:true,data}));
const balance=user=>Number(db.prepare('SELECT available_kobo FROM shared_wallet_accounts WHERE user_id=?').get(user)?.available_kobo||0);
const topup=(id,user='buyer',status='pending')=>db.prepare('INSERT INTO shared_topups(id,user_id,amount_kobo,reference,idempotency_key,status,created_at) VALUES(?,?,?,?,?,?,?)').run(id,user,10000,'TOP-'+id,'topup-key-'+id,status,now());
function checkout(id,provider,status,user='buyer',quotes=[]){
  db.prepare('INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,user,'checkout-key-'+id,'hash',JSON.stringify({quotes,deliveries:{},cartLineIds:[]}),10000,status,provider,'PAY-'+id,new Date(Date.now()+60000).toISOString(),now());
}
const webhook=(body,signature)=>{const rawBody=Buffer.from(JSON.stringify(body));return sharedWebhook({rawBody,body,signature:signature||crypto.createHmac('sha512',env.paystackSecretKey).update(rawBody).digest('hex')});};
test('provider rejects wrong key mode and arbitrary endpoint before sending secrets',async()=>{
  const old=globalThis.fetch,key=env.paystackSecretKey,base=env.paystackBaseUrl;let calls=0;
  globalThis.fetch=async()=>{calls++;return response({});};
  try{
    env.paystackSecretKey='sk_live_mock';await assert.rejects(providerRequest('/transaction/verify/x'),/credentials/);
    env.paystackSecretKey=key;env.paystackBaseUrl='https://example.invalid';await assert.rejects(providerRequest('/transaction/verify/x'),/configuration/);
    assert.equal(calls,0);
    env.paystackBaseUrl=base;
    globalThis.fetch=async(_url,options)=>{assert.equal(options.redirect,'error');return response({ok:true});};
    await providerRequest('/transaction/verify/x');
  }finally{env.paystackSecretKey=key;env.paystackBaseUrl=base;globalThis.fetch=old;}
});
test('valid HTTPS lookalike is rejected and cannot open a payment session',async()=>{
  const old=globalThis.fetch;
  globalThis.fetch=async(_url,options)=>response({reference:JSON.parse(options.body).reference,authorization_url:'https://checkout.paystack.com.example.invalid/checkout'});
  try{await assert.rejects(createTopup('buyer',10000,'unsafe-topup-url'),/Invalid top-up/);}finally{globalThis.fetch=old;}
});
test('late initialization cannot downgrade a verified top-up or offer another payment URL',async()=>{
  const old=globalThis.fetch;
  globalThis.fetch=async(_url,options)=>{const {reference}=JSON.parse(options.body);applyCharge(charge(reference));return response({reference,authorization_url:'https://checkout.paystack.com/safe'});};
  try{const row=await createTopup('buyer',10000,'racing-topup-key');assert.equal(row.status,'paid');assert.equal(row.authorizationUrl,null);assert.equal(balance('buyer'),10000);applyCharge(charge(row.reference));assert.equal(balance('buyer'),10000);}finally{globalThis.fetch=old;}
});
test('wrong mode, amount or wallet checkout reference cannot credit a balance',async()=>{
  topup('mismatch','other');checkout('wallet','wallet','ready','other');
  for(const d of [{domain:'live'},{domain:undefined},{amount:true},{amount:10001},{currency:'USD'}]) assert.throws(()=>applyCharge({...charge('TOP-mismatch'),...d}),/amount/);
  assert.throws(()=>applyCharge(charge('PAY-wallet')),/not a Paystack/);
  await assert.rejects(verifyCheckout('other','wallet'),/Use wallet/);
  assert.equal(balance('other'),0);
});
test('refunded late payment stays terminal on success replay and stale failure',async()=>{
  checkout('late','paystack','refunded');
  applyCharge(charge('PAY-late'));
  const old=globalThis.fetch;globalThis.fetch=async()=>response(charge('PAY-late','failed'));
  try{assert.equal((await verifyCheckout('buyer','late')).status,'refunded');}finally{globalThis.fetch=old;}
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shared_orders WHERE checkout_id='late'").get().n,0);
});
test('signed dispute holds participants once, overrides liability hold and blocks wallet spend',async()=>{
  checkout('disputed','paystack','pending','buyer',[{ownerId:'seller',promoterId:'affiliate'}]);
  db.prepare("INSERT INTO shared_wallet_holds(user_id,reason,created_at) VALUES('seller','seller_refund_liability',?)").run(now());
  const body={event:'charge.dispute.create',data:{transaction:{reference:'PAY-disputed'}}};
  const old=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return response(charge('PAY-disputed'));};
  try{
    await assert.rejects(webhook(body,'0'.repeat(128)),/signature/);assert.equal(calls,0);
    assert.equal(await webhook(body),true);assert.equal(await webhook(body),true);
    for(const user of ['buyer','seller','affiliate'])assert.match(db.prepare('SELECT reason FROM shared_wallet_holds WHERE user_id=?').get(user).reason,/finance reconciliation/);
    assert.equal(financeOverview('admin').paymentIncidents.length,1);
    applyCharge(charge('PAY-disputed'));
    assert.equal(db.prepare("SELECT status FROM shared_checkouts WHERE id='disputed'").get().status,'pending');
    checkout('blocked','wallet','ready');assert.throws(()=>payFromWallet('buyer','blocked'),/financial review/);assert.equal(balance('buyer'),10000);
  }finally{globalThis.fetch=old;}
});
test('reversed credited top-up is held, never recredited or automatically debited',async()=>{
  topup('reversed','other');applyCharge(charge('TOP-reversed'));assert.equal(balance('other'),10000);
  const old=globalThis.fetch;globalThis.fetch=async()=>response(charge('TOP-reversed','reversed'));
  try{await verifyTopup('other','reversed');await verifyTopup('other','reversed');applyCharge(charge('TOP-reversed'));assert.equal(balance('other'),10000);assert.ok(db.prepare("SELECT 1 FROM shared_wallet_holds WHERE user_id='other'").get());}finally{globalThis.fetch=old;}
});
test('contradictory payout success after reversal freezes balance and never spends it again',()=>{
  walletChange('affiliate','available',10000,'fixture-credit');walletChange('affiliate','available',-10000,'withdraw:conflict');
  db.prepare("INSERT INTO shared_transfers(id,user_id,idempotency_key,amount_kobo,reference,recipient_code,status,created_at) VALUES('conflict','affiliate','withdraw-conflict',10000,'TRF-conflict','RCP_test','pending',?)").run(now());
  const data={...charge('TRF-conflict'),recipient:{recipient_code:'RCP_test'}};
  assert.throws(()=>applyWithdrawal({...data,domain:'live'}),/mismatch/);
  applyWithdrawal({...data,status:'reversed'});applyWithdrawal({...data,status:'reversed'});
  assert.equal(balance('affiliate'),10000);
  applyWithdrawal(data);applyWithdrawal(data);
  assert.equal(balance('affiliate'),10000);
  assert.equal(db.prepare("SELECT status FROM shared_transfers WHERE id='conflict'").get().status,'reversed');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shared_payment_incidents WHERE reference='TRF-conflict'").get().n,1);
});
test('a charge under dispute does not submit another late-payment refund',async()=>{
  const {recoverPayment}=await import('../src/shared/recovery.js');
  db.prepare("INSERT INTO shared_payment_recoveries(id,checkout_id,reference,amount_kobo,status,created_at) VALUES('recovery-disputed','disputed','PAY-disputed',10000,'queued',?)").run(now());
  const old=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error('unexpected');};
  try{await assert.rejects(recoverPayment('recovery-disputed'),/financial review/);assert.equal(calls,0);}finally{globalThis.fetch=old;}
});
