import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paymentReference, validPaystackReference } from '../src/shared/paystack-reference.js';
import { betaWalletFundingAvailable, assertBetaWalletIsolation, BETA_DATABASE, BETA_CREDIT_PREFIX } from '../src/shared/beta-wallet-guard.js';
import { creditBetaWallets } from '../src/shared/beta-wallet-credit.js';
import { PGlite } from '@electric-sql/pglite';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-beta-payment-test-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'data.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'temporary-test-secret-not-for-deployment-1234567890',PAYMENT_PROVIDER:'paystack',PAYSTACK_SECRET_KEY:'sk_test_local_mock_not_a_real_key',PAYSTACK_MODE:'test',FRONTEND_URL:'http://localhost:5173',AUTO_VERIFY_AUTH:'true'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {now}=await import('../src/shared/core.js');
const {createTopup,verifyTopup,initializeCheckout,requestWithdrawal,applyWithdrawal}=await import('../src/shared/payments.js');
const account='test-buyer';
db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(account,'Beta Buyer','beta@example.test','not-a-valid-login','buyer',now(),now());
test('Paystack-compatible references are unique and exclude legacy underscore',()=>{
 for(const prefix of ['PAY','TOP','TRF']) { const a=paymentReference(prefix),b=paymentReference(prefix);assert.ok(validPaystackReference(a));assert.notEqual(a,b); }
 assert.equal(validPaystackReference('PAY_old'),false);
});
test('guard rejects live configuration on a funded database',()=>{
 const env={databaseProvider:'postgres',databaseUrl:`postgresql://host/${BETA_DATABASE}`,paymentProvider:'paystack',paystackMode:'test',paystackSecretKey:'sk_test_mock',isProduction:true,allowPaystackTestKeysInProduction:true};
 assert.equal(betaWalletFundingAvailable(env),true);const fake={prepare:()=>({get:()=>({})})};assert.doesNotThrow(()=>assertBetaWalletIsolation(fake,env));assert.throws(()=>assertBetaWalletIsolation(fake,{...env,paystackSecretKey:'sk_live_mock',paystackMode:'live'}),/synthetic/);
});
test('beta credits are one-time, preserve held balance, and exclude privileged accounts',async()=>{
 const pg=new PGlite();try {
 await pg.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,is_active INTEGER); CREATE TABLE shared_ledger(id TEXT PRIMARY KEY,user_id TEXT,event_key TEXT UNIQUE,bucket TEXT,amount_kobo BIGINT,order_line_id TEXT,created_at TEXT); CREATE TABLE shared_wallet_accounts(user_id TEXT PRIMARY KEY,available_kobo BIGINT,held_kobo BIGINT); INSERT INTO users VALUES('buyer','buyer',1),('seller','seller',1),('admin','admin',1),('inactive','buyer',0); INSERT INTO shared_wallet_accounts VALUES('buyer',123,456);`);
 const client={query:async(sql,params)=>{if(sql.startsWith('SELECT current_database()'))return {rows:[{name:BETA_DATABASE}],rowCount:1};const r=await pg.query(sql,params);return {...r,rowCount:r.rows.length};}};
 const dry=await creditBetaWallets(client);assert.equal(dry.wouldCredit,2);
 const applied=await creditBetaWallets(client,{apply:true});assert.equal(applied.credited,2);
 const again=await creditBetaWallets(client,{apply:true});assert.equal(again.credited,0);assert.equal(again.alreadyCredited,2);
 const {rows}=await pg.query('SELECT * FROM shared_wallet_accounts ORDER BY user_id');assert.equal(Number(rows[0].available_kobo),40000123);assert.equal(Number(rows[0].held_kobo),456);assert.equal(rows.length,2);
 } finally {await pg.close();}
});
test('test top-up initializes using allowed references, credits only after verified success and never twice',async()=>{

 let reference,init=0;const original=globalThis.fetch;globalThis.fetch=async(url,options)=>{if(String(url).endsWith('/transaction/initialize')){init++;reference=JSON.parse(options.body).reference;assert.ok(validPaystackReference(reference));return new Response(JSON.stringify({status:true,data:{reference,authorization_url:'https://checkout.paystack.com/test'}}));}return new Response(JSON.stringify({status:true,data:{reference,status:'success',currency:'NGN',amount:10000,domain:'test'}}));};try {
 const top=await createTopup(account,10000,'beta-topup-key');const same=await createTopup(account,10000,'beta-topup-key');assert.equal(top.id,same.id);assert.equal(init,1);await verifyTopup(account,top.id);await verifyTopup(account,top.id);assert.equal(Number(db.prepare('SELECT available_kobo FROM shared_wallet_accounts WHERE user_id=?').get(account).available_kobo),10000);
 } finally {globalThis.fetch=original;}
});
test('old rejected top-up reference is repaired only after provider confirms it does not exist',async()=>{
 db.prepare("INSERT INTO shared_topups(id,user_id,amount_kobo,reference,idempotency_key,status,created_at) VALUES(?,?,?,?,?,'initializing',?)").run('old-topup',account,10000,'TOP_old','beta-legacy-key',now());
 let verified=false;const original=globalThis.fetch;globalThis.fetch=async(url,options)=>{if(String(url).includes('/transaction/verify/')){verified=true;return new Response(JSON.stringify({status:false,message:'Transaction reference not found'}),{status:404});}const reference=JSON.parse(options.body).reference;assert.ok(verified);assert.ok(validPaystackReference(reference));return new Response(JSON.stringify({status:true,data:{reference,authorization_url:'https://checkout.paystack.com/new'}}));};try {const top=await createTopup(account,10000,'beta-legacy-key');assert.equal(top.status,'pending');assert.equal(top.id,'old-topup');assert.ok(validPaystackReference(top.reference));}finally{globalThis.fetch=original;}
});

test('new checkout initializes with a valid reference and preserves the same provider link on retry',async()=>{
 const reference=paymentReference('PAY'); db.prepare("INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,'ready','paystack',?,?,?)").run('test-checkout',account,'test-checkout-key','hash',JSON.stringify({quotes:[]}),10000,reference,new Date(Date.now()+60000).toISOString(),now());
 let calls=0;const original=globalThis.fetch;globalThis.fetch=async(url,options)=>{calls++;assert.equal(JSON.parse(options.body).reference,reference);return new Response(JSON.stringify({status:true,data:{reference,authorization_url:'https://checkout.paystack.com/payment'}}));};try {const first=await initializeCheckout(account,'test-checkout');const again=await initializeCheckout(account,'test-checkout');assert.equal(first.status,'pending');assert.equal(first.authorizationUrl,again.authorizationUrl);assert.equal(calls,1);}finally{globalThis.fetch=original;}
});
test('withdrawal uses valid provider reference and reserves wallet funds exactly once',async()=>{
 db.prepare('INSERT INTO commerce_payout_recipients(user_id,recipient_code,account_name,bank_code,account_last4,updated_at) VALUES(?,?,?,?,?,?)').run(account,'RCP_test','Beta Buyer','001','1234',now());
 let reference,calls=0;const original=globalThis.fetch;globalThis.fetch=async(url,options)=>{calls++;reference=JSON.parse(options.body).reference;assert.ok(validPaystackReference(reference));return new Response(JSON.stringify({status:true,data:{status:'pending',reference}}));};try {const first=await requestWithdrawal(account,10000,'test-withdraw-key');const second=await requestWithdrawal(account,10000,'test-withdraw-key');assert.equal(first.id,second.id);assert.equal(calls,1);assert.equal(Number(db.prepare('SELECT available_kobo FROM shared_wallet_accounts WHERE user_id=?').get(account).available_kobo),0);applyWithdrawal({reference,status:'success',amount:10000,currency:'NGN',domain:'test',recipient:{recipient_code:'RCP_test'}});assert.equal(db.prepare('SELECT status FROM shared_transfers WHERE id=?').get(first.id).status,'success');}finally{globalThis.fetch=original;}
});
