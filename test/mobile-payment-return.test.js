import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-mobile-return-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'data.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'test-only-mobile-return-secret-12345678901234567890',PAYMENT_PROVIDER:'paystack',PAYSTACK_SECRET_KEY:'sk_test_mock_not_real',PAYSTACK_MODE:'test',FRONTEND_URL:'http://localhost:5173',RENDER_EXTERNAL_URL:'https://gleank.onrender.com',MOBILE_PAYMENT_RETURN_ORIGIN:'https://api.gleencit.com',AUTO_VERIFY_AUTH:'true'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {now}=await import('../src/shared/core.js');
const {env}=await import('../src/config/env.js');
const {paymentReference}=await import('../src/shared/paystack-reference.js');
const {initializeCheckout,createTopup,verifyTopup}=await import('../src/shared/payments.js');
const {serveMobilePaymentReturn}=await import('../src/routes/mobile-payment-return.routes.js');
const {mobilePaymentReturnAvailable,validateMobileReturnTarget,paymentCallbackUrl}=await import('../src/shared/mobile-payment-return.js');
const owner='mobile-return-buyer';
db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(owner,'Buyer','mobile-return@example.test','not-a-real-login','buyer',now(),now());
function checkout(id) {
  const ref=paymentReference('PAY');
  db.prepare("INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,'ready','paystack',?,?,?)").run(id,owner,id+'-key','hash',JSON.stringify({quotes:[]}),10000,ref,new Date(Date.now()+600000).toISOString(),now());
  return ref;
}
function callBridge(callback,reference,change={}) {
  const url=new URL(callback);
  const [target,kind,id,token]=url.pathname.split('/').slice(-4);
  const res={status:200,html:'',headers:{},set(key,value){this.headers[key]=value;return this},type(){return this},send(value){this.html=value;return this},sendStatus(status){this.status=status;return this}};
  serveMobilePaymentReturn({params:{target,kind,id,token,...change},query:{reference}},res);
  return res;
}
test('mobile checkout actually initializes provider callback for each installed app, one charge only',async()=>{
  assert.equal(mobilePaymentReturnAvailable(),true);
  const original=globalThis.fetch; let requestBody, calls=0;
  globalThis.fetch=async(_url,options)=>{calls++;requestBody=JSON.parse(options.body);return new Response(JSON.stringify({status:true,data:{reference:requestBody.reference,authorization_url:'https://checkout.paystack.com/mock'}}));};
  try {
    for (const [target,scheme] of [['development','gleencit-dev'],['standalone','gleencexpo']]) {
      const id='checkout-'+target,ref=checkout(id);
      const payment=await initializeCheckout(owner,id,target); assert.equal(payment.mobileReturnTarget,target);
      assert.match(requestBody.callback_url,/^https:\/\/api\.gleencit\.com\/payment\/mobile-return\//);
      const bridge=callBridge(requestBody.callback_url,ref);
      // A pre-migration callback has the same authenticated token format on the old alias.
      assert.equal(callBridge(requestBody.callback_url.replace('api.gleencit.com','api.gleenc.com'),ref).status,200); assert.equal(bridge.status,200);assert.ok(bridge.html.includes(scheme+'://payment-return?kind=checkout&amp;id='+id));
      assert.equal(bridge.headers['Cache-Control'],'no-store');
      assert.equal(callBridge(requestBody.callback_url,'WRONG-ref').status,404);
      assert.equal(callBridge(requestBody.callback_url,ref,{token:'0'.repeat(64)}).status,404);
      assert.equal(callBridge(requestBody.callback_url,ref,{target:target==='development'?'standalone':'development'}).status,404);
      assert.equal(db.prepare('SELECT status FROM shared_checkouts WHERE id=?').get(id).status,'pending');
      await initializeCheckout(owner,id,target);
    }
    assert.equal(calls,2);
  } finally {globalThis.fetch=original;}
});
test('website checkout and pre-existing authorization keep original callback and reference',async()=>{
  const reference=checkout('website-checkout');let body,calls=0;const original=globalThis.fetch;
  globalThis.fetch=async(_url,options)=>{calls++;body=JSON.parse(options.body);return new Response(JSON.stringify({status:true,data:{reference:body.reference,authorization_url:'https://checkout.paystack.com/web'}}));};
  try {
    const web=await initializeCheckout(owner,'website-checkout');assert.equal(web.mobileReturnTarget,null);assert.equal(body.callback_url,env.paystackCallbackUrl);
    const old=await initializeCheckout(owner,'website-checkout','development');assert.equal(old.mobileReturnTarget,null);assert.equal(old.reference,reference);assert.equal(calls,1);
    assert.throws(()=>validateMobileReturnTarget('https://evil.example'),/Invalid payment return target/);
  } finally { globalThis.fetch=original; }
});
test('wallet bridge cannot credit wallet; authenticated verified provider result credits once',async()=>{
  const original=globalThis.fetch;let body,init=0,verifies=0;
  globalThis.fetch=async(url,options)=>{if(String(url).endsWith('/transaction/initialize')){init++;body=JSON.parse(options.body);return new Response(JSON.stringify({status:true,data:{reference:body.reference,authorization_url:'https://checkout.paystack.com/topup'}}));}verifies++;return new Response(JSON.stringify({status:true,data:{reference:body.reference,status:'success',currency:'NGN',amount:10000,domain:'test'}}));};
  try {
    const top=await createTopup(owner,10000,'mobile-topup-key','development');
    assert.equal(top.mobileReturnTarget,'development');
    const page=callBridge(body.callback_url,top.reference);
    assert.equal(page.status,200);assert.ok(page.html.includes('gleencit-dev://payment-return?kind=topup&amp;id='));
    assert.equal(db.prepare('SELECT status FROM shared_topups WHERE id=?').get(top.id).status,'pending');
    await createTopup(owner,10000,'mobile-topup-key','development');assert.equal(init,1);
    await verifyTopup(owner,top.id);await verifyTopup(owner,top.id);
    assert.ok(verifies>=1);
    assert.equal(Number(db.prepare('SELECT available_kobo FROM shared_wallet_accounts WHERE user_id=?').get(owner).available_kobo),10000);
  } finally {globalThis.fetch=original;}
});
