import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-finance-completion-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'data.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'phase5-completion-test-only-48-characters-minimum',PAYMENT_PROVIDER:'paystack',PAYSTACK_SECRET_KEY:'sk_test_completion',PAYSTACK_MODE:'test',FRONTEND_URL:'http://localhost:5173'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {env}=await import('../src/config/env.js');
const {now}=await import('../src/shared/core.js');
const {initializePayment,verifyPayment,verifyPublicPayment,handlePaystackWebhook}=await import('../src/services/payment.service.js');
const {applyTransfer,saveRecipient,assertPayoutAccountAvailable}=await import('../src/services/settlement.service.js');
const {walletChange}=await import('../src/shared/checkout.js');
const {requestWithdrawal}=await import('../src/shared/payments.js');
const hash=await bcrypt.hash('fixture-password',4);
for(const [user,role] of [['buyer','buyer'],['seller','seller'],['other','buyer'],['bank','buyer']]){
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(user,user==='bank'?'Test Bank Owner':user,user+'@example.test',hash,role,now(),now());
}
db.prepare('INSERT INTO stores(id,owner_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('store','seller','store','Test store',now(),now());
function order(id) {db.prepare("INSERT INTO orders(id,order_code,buyer_id,seller_id,store_id,subtotal_kobo,total_kobo,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(id,'code-'+id,'buyer','seller','store',10000,10000,now(),now());}
const row=id=>db.prepare('SELECT * FROM payment_transactions WHERE order_id=? ORDER BY created_at DESC LIMIT 1').get(id);
const response=data=>new Response(JSON.stringify({status:true,data}));
const canonical=(r,status='success')=>({reference:r.reference,status,amount:10000,currency:'NGN',domain:'test',metadata:{app:'gleenc',purpose:'store_order',targetId:r.order_id,userId:r.user_id}});
const webhook=(event,data)=>{const body={event,data},rawBody=Buffer.from(JSON.stringify(body)),signature=crypto.createHmac('sha512',env.paystackSecretKey).update(rawBody).digest('hex');return handlePaystackWebhook({rawBody,body,signature});};
test('overlapping initialization reserves one durable reference and submits only once',async()=>{
  order('overlap');const original=globalThis.fetch;let posts=0,release,entered;const started=new Promise(r=>entered=r);
  globalThis.fetch=async(url,options)=>{
    if(String(url).endsWith('/transaction/initialize')){posts++;const request=JSON.parse(options.body);entered();await new Promise(r=>release=r);return response({reference:request.reference,authorization_url:'https://checkout.paystack.com/valid'});}
    return new Response(JSON.stringify({status:false,message:'Transaction reference not found'}),{status:404});
  };
  try{const first=initializePayment('buyer',{purpose:'store_order',targetId:'overlap'});await started;const reserved=row('overlap');assert.ok(reserved.reference);await assert.rejects(initializePayment('buyer',{purpose:'store_order',targetId:'overlap'}));release();const result=await first;assert.equal(result.reference,reserved.reference);assert.equal(posts,1);assert.equal((await initializePayment('buyer',{purpose:'store_order',targetId:'overlap'})).reference,result.reference);}
  finally{globalThis.fetch=original;}
});
test('verification rejects mode/amount mismatch, ownership violations and does not overwrite paid state',async()=>{
  const r=row('overlap'),original=globalThis.fetch;let data={...canonical(r),domain:'live'};
  globalThis.fetch=async()=>response(data);
  try{
    await assert.rejects(verifyPayment('other',r.reference),/does not belong/);
    await assert.rejects(verifyPayment('buyer',r.reference),/environment/);
    assert.equal(row('overlap').status,'initialized');
    data={...canonical(r),currency:undefined};await assert.rejects(verifyPayment('buyer',r.reference),/currency/);
    data=canonical(r);await Promise.all([verifyPayment('buyer',r.reference),verifyPayment('buyer',r.reference)]);
    assert.equal(row('overlap').status,'paid');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE order_id='overlap'").get().n,1);
    data=canonical(r,'failed');assert.equal((await verifyPayment('buyer',r.reference)).status,'paid');
    const publicView=await verifyPublicPayment(r.reference,'other');assert.equal(publicView.orderId,undefined);assert.equal(publicView.authorizationUrl,undefined);
  }finally{globalThis.fetch=original;}
});
test('webhook outage is retryable; replay verifies canonical data and logs once',async()=>{
  order('webhook');const original=globalThis.fetch;let fail=true;
  globalThis.fetch=async(url,options)=>{if(String(url).endsWith('/initialize')){const p=JSON.parse(options.body);return response({reference:p.reference,authorization_url:'https://checkout.paystack.com/valid'});}if(fail)throw Error('offline');return response(canonical(row('webhook')));};
  try{
    const p=await initializePayment('buyer',{purpose:'store_order',targetId:'webhook'});
    const payload={id:555,reference:p.reference,status:'success',amount:1};
    await assert.rejects(webhook('charge.success',payload),/could not be reached/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM processed_webhook_events WHERE reference=?").get(p.reference).n,0);
    fail=false;await webhook('charge.success',payload);await webhook('charge.success',payload);
    assert.equal(row('webhook').status,'paid');assert.equal(db.prepare("SELECT COUNT(*) AS n FROM processed_webhook_events WHERE reference=?").get(p.reference).n,1);
  }finally{globalThis.fetch=original;}
});
test('legacy transfer validates canonical mode and refuses stale failures after success',async()=>{
  const payout=db.prepare("SELECT * FROM payouts WHERE order_id='overlap'").get();
  db.prepare("INSERT INTO settlement_transfers(payout_id,reference,recipient_code,status,updated_at) VALUES(?,?,?,'pending',?)").run(payout.id,'TRF-legacy','RCP_fixture',now());
  const data={reference:'TRF-legacy',amount:Number(payout.seller_amount_kobo),currency:'NGN',domain:'test',status:'success',recipient:{recipient_code:'RCP_fixture'}};
  assert.throws(()=>applyTransfer({...data,domain:'live'}),/match/);
  const original=globalThis.fetch;let remote=data;
  globalThis.fetch=async url=>{assert.match(String(url),/transfer\/verify\/TRF-legacy$/);return response(remote);};
  try{await webhook('transfer.success',{...data,amount:1});applyTransfer({...data,status:'failed'});assert.equal(db.prepare("SELECT status FROM payouts WHERE id=?").get(payout.id).status,'released');await assert.rejects(webhook('transfer.reversed',data),/awaiting provider confirmation/);remote={...data,status:'reversed'};await webhook('transfer.reversed',data);applyTransfer(data);assert.equal(db.prepare("SELECT status FROM payouts WHERE id=?").get(payout.id).status,'blocked');}finally{globalThis.fetch=original;}
});
test('bank replacement binds exact provider account, adds durable payout hold and does not reveal recipient code',async()=>{
  db.prepare("INSERT INTO shared_verification(user_id,approved_tier,requested_tier,status,data_json,updated_at) VALUES('bank',2,2,'approved',?,?)").run(JSON.stringify({legalName:'Test Bank Owner'}),now());
  const original=globalThis.fetch;let num='1234567890',code='RCP_first',wrong=false,calls=0;
  globalThis.fetch=async(url)=>{calls++;return response(String(url).includes('/bank/resolve')?{account_number:num,account_name:'Test Bank Owner'}:{recipient_code:code,domain:'test',currency:'NGN',active:true,details:{account_number:wrong?'9999999999':num,bank_code:'001'}});};
  try{
    await assert.rejects(saveRecipient({user_id:'bank'},{accountNumber:num,bankCode:'001',password:'incorrect'}),/password/);assert.equal(calls,0);
    const first=await saveRecipient({user_id:'bank'},{accountNumber:num,bankCode:'001',password:'fixture-password'});assert.equal(first.last4,'7890');assert.equal(first.recipient_code,undefined);
    num='1234567891';code='RCP_second';wrong=true;await assert.rejects(saveRecipient({user_id:'bank'},{accountNumber:num,bankCode:'001',password:'fixture-password'}),/match/);
    wrong=false;await saveRecipient({user_id:'bank'},{accountNumber:num,bankCode:'001',password:'fixture-password'});
    assert.throws(()=>assertPayoutAccountAvailable('bank'),/temporarily paused/);
    walletChange('bank','available',20000,'fixture-bank-credit');
    await assert.rejects(requestWithdrawal('bank',10000,'bank-cooldown-key'),/temporarily paused/);
  }finally{globalThis.fetch=original;}
});
test('live withdrawal requires server-side password; concurrent test requests cannot overspend',async()=>{
  const original=globalThis.fetch,mode=env.paystackMode,secret=env.paystackSecretKey;
  db.prepare("INSERT INTO commerce_payout_recipients(user_id,recipient_code,account_name,bank_code,account_last4,updated_at) VALUES('other','RCP_other','Other','001','1234',?)").run(now());
  walletChange('other','available',10000,'fixture-other-credit');
  let submits=0;globalThis.fetch=async()=>{submits++;return response({status:'pending'});};
  try{
    env.paystackMode='live';env.paystackSecretKey='sk_live_mock';await assert.rejects(requestWithdrawal('other',10000,'live-password-check'),/password/);assert.equal(submits,0);
    env.paystackMode='test';env.paystackSecretKey='sk_test_completion';
    const results=await Promise.allSettled([requestWithdrawal('other',10000,'concurrent-one'),requestWithdrawal('other',10000,'concurrent-two')]);
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(submits,1);
    assert.equal(Number(db.prepare("SELECT available_kobo FROM shared_wallet_accounts WHERE user_id='other'").get().available_kobo),0);
  }finally{globalThis.fetch=original;env.paystackMode=mode;env.paystackSecretKey=secret;}
});
test('an interrupted initialization is recovered through its durable original reference',async()=>{
  order('interrupted');const original=globalThis.fetch;let posts=0;
  globalThis.fetch=async(url)=>{if(String(url).endsWith('/initialize')){posts++;throw Error('connection dropped after provider acceptance');}return response(canonical(row('interrupted')));};
  try {
    await assert.rejects(initializePayment('buyer',{purpose:'store_order',targetId:'interrupted'}),/could not be reached/);
    const before=row('interrupted');assert.ok(before.reference);assert.equal(before.authorization_url,'');
    const recovered=await initializePayment('buyer',{purpose:'store_order',targetId:'interrupted'});
    assert.equal(recovered.reference,before.reference);assert.equal(recovered.status,'paid');assert.equal(posts,1);
  }finally{globalThis.fetch=original;}
});
test('legacy charge dispute revokes settlement availability and is visible in finance review',async()=>{
  const r=row('interrupted'),original=globalThis.fetch;
  globalThis.fetch=async()=>response(canonical(r));
  try{
    await webhook('charge.dispute.create',{id:991,transaction:{reference:r.reference}});
    await webhook('charge.dispute.create',{id:991,transaction:{reference:r.reference}});
    assert.equal(db.prepare("SELECT status FROM payouts WHERE order_id='interrupted'").get().status,'blocked');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shared_payment_incidents WHERE reference=?").get(r.reference).n,1);
    assert.ok(db.prepare("SELECT 1 FROM shared_wallet_holds WHERE user_id='buyer'").get());
    assert.ok(db.prepare("SELECT 1 FROM shared_wallet_holds WHERE user_id='seller'").get());
    assert.equal((await verifyPayment('buyer',r.reference)).paymentUnderReview,true);
  }finally{globalThis.fetch=original;}
});
