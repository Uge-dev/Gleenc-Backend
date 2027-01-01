import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-finance-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'db.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'test-finance-settlement-secret-long-enough-1234567890',PAYMENT_PROVIDER:'paystack',PAYSTACK_SECRET_KEY:'sk_test_mock_not_real',PAYSTACK_MODE:'test',FRONTEND_URL:'http://localhost:5173'});
await import('../src/app.js');
const {db,transaction}=await import('../src/db/database.js');
const {now}=await import('../src/shared/core.js');
const {walletChange,walletView}=await import('../src/shared/checkout.js');
const {releaseEligible,resolveIssue,applyRefund,processRefund}=await import('../src/shared/orders.js');
const {financeOverview,assertWalletBalanced,claimProviderRefund}=await import('../src/shared/finance.js');
const {financeDashboard}=await import('../src/shared/admin-finance-pages.js');
const {linkProviderRefund}=await import('../src/shared/recovery.js');
const {verifyProviderRefundRecord}=await import('../src/shared/provider-refunds.js');
const {requestWithdrawal}=await import('../src/shared/payments.js');
const older=new Date(Date.now()-9*86400000).toISOString(), due=new Date(Date.now()-3600000).toISOString();
for(const [id,role] of [['buyer','buyer'],['seller','seller'],['affiliate','buyer'],['staff','admin'],['bad','seller'],['other','buyer']]){
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id==='bad'?'<script>bad</script>':id,id+'@example.test','not-a-password',role,now(),now());
}
for(const owner of ['seller','bad']){
  db.prepare('INSERT INTO stores(id,owner_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('store-'+owner,owner,'store-'+owner,'Store '+owner,now(),now());
  db.prepare('INSERT INTO products(id,store_id,name,slug,category,price_kobo,stock,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run('product-'+owner,'store-'+owner,'Test product','test-product','General',10000,10,now(),now());
}
function order(key,{owner='seller',provider='wallet',status='paid',delivery=0}={}){
  db.prepare('INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('checkout-'+key,'buyer','key-'+key,'hash','{}',100000,status,provider,'PAY-'+key,now(),older);
  db.prepare('INSERT INTO shared_orders(id,checkout_id,buyer_id,seller_id,total_kobo,delivery_kobo,status,address_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(key,'checkout-'+key,'buyer',owner,100000,delivery,'completed','{}',older);
  if(delivery)walletChange(owner,'held',delivery,'delivery:'+key);
  return key;
}
function line(id,orderId,{owner='seller',amount=10000,affiliate=0,credit=true,fulfilled=older,eligibility=due,policy='standard'}={}){
  db.prepare('INSERT INTO shared_order_lines(id,order_id,product_id,quantity,snapshot_json,seller_kobo,commission_kobo,platform_kobo,promoter_id,eligible_at,fulfilled_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,orderId,'product-'+owner,1,JSON.stringify({kind:'physical',returnPolicyType:policy}),amount,affiliate,0,affiliate?'affiliate':null,eligibility,fulfilled);
  if(credit){walletChange(owner,'held',amount,'sale:'+id,id);if(affiliate)walletChange('affiliate','held',affiliate,'commission:'+id,id);}
}
const lookup=(key)=>db.prepare('SELECT id FROM shared_ledger WHERE event_key=?').get(key);
function issue(id,lineId){
  db.prepare("INSERT INTO shared_issues(id,line_id,buyer_id,kind,reason,evidence_json,status,created_at) VALUES(?,?,?,?,?,?,'open',?)").run(id,lineId,'buyer','dispute','Missing product','[]',now());
}
test('only paid, due, funded and undisputed lines release; a broken line cannot stop other settlements',()=>{
  order('bad-order',{owner:'bad'});line('bad-line','bad-order',{owner:'bad',credit:false});
  // Funds from another order must not cover the missing original escrow.
  walletChange('bad','held',10000,'other-held');
  order('unpaid',{status:'pending'});line('unpaid-line','unpaid');
  order('healthy');line('healthy-line','healthy',{affiliate:1250});
  db.prepare("UPDATE shared_orders SET status='dispatched' WHERE id='healthy'").run();
  order('early');line('early-line','early',{fulfilled:new Date(Date.now()-2*3600000).toISOString()});
  order('disputed');line('disputed-line','disputed');issue('dispute','disputed-line');
  const batch=releaseEligible();
  assert.equal(batch.linesReleased,1);assert.equal(batch.failed,1);
  assert.ok(lookup('release:healthy-line'));assert.ok(lookup('commission-release:healthy-line'));
  for(const id of ['bad-line','unpaid-line','early-line','disputed-line'])assert.equal(lookup('release:'+id),undefined);
  assert.equal(walletView('seller').availableKobo,10000);
  assert.equal(walletView('affiliate').availableKobo,1250);
  assert.equal(releaseEligible().failed,0); // failure has a five-minute retry delay
  assert.equal(walletView('seller').availableKobo,10000);
  assert.equal(financeOverview('staff').exceptions[0].last_error,'escrow_credit_mismatch');
  assert.equal(walletView('seller').earnings.salesReleasedKobo,10000);
  assert.equal(walletView('affiliate').earnings.affiliateReleasedKobo,1250);
});
test('delivery settles independently after the last blocked item is refunded',()=>{
  order('partial',{delivery:2500});line('partial-first','partial');line('partial-second','partial',{affiliate:500});
  issue('partial-issue','partial-second');
  releaseEligible();
  assert.ok(lookup('release:partial-first'));
  assert.equal(lookup('delivery-release:partial'),undefined);
  resolveIssue('staff','partial-issue',{decision:'refund',note:'Verified refund of second item'});
  const refund=db.prepare('SELECT * FROM shared_refunds WHERE issue_id=?').get('partial-issue');
  assert.equal(Number(refund.delivery_kobo),0);
  applyRefund(refund.id);
  assert.equal(releaseEligible().deliveryReleased,1);
  assert.ok(lookup('delivery-release:partial'));
  assert.equal(releaseEligible().deliveryReleased,0);
  assert.equal(walletView('seller').earnings.deliveryReleasedKobo,2500);
  assert.equal(walletView('seller').earnings.deliveryPendingKobo,0);
  assert.equal(walletView('affiliate').heldKobo,0);
});
test('ledger conflict and inconsistent balance block release and withdrawals without rewriting money',async()=>{
  assert.throws(()=>walletChange('seller','held',1,'sale:healthy-line','healthy-line'),/conflicts/);
  order('mismatch-order',{owner:'bad'});line('mismatch-line','mismatch-order',{owner:'bad'});
  db.prepare("UPDATE shared_wallet_accounts SET available_kobo=available_kobo+100 WHERE user_id='bad'").run();
  assert.throws(()=>assertWalletBalanced('bad'),/financial review/);
  assert.throws(()=>walletChange('bad','available',100,'blocked-credit'),/financial review/);
  assert.equal(lookup('blocked-credit'),undefined);
  assert.equal(releaseEligible().failed,1);
  assert.equal(lookup('release:mismatch-line'),undefined);
  // Add a real-format fixture recipient; no provider call may be attempted.
  const cols=db.prepare('PRAGMA table_info(commerce_payout_recipients)').all().map(r=>r.name);
  assert.ok(cols.includes('recipient_code'));
  db.prepare("INSERT INTO commerce_payout_recipients(user_id,recipient_code,bank_code,account_last4,account_name,updated_at) VALUES(?,?,?,?,?,?)").run('bad','RCP_test','001','0000','Test',now());
  const before=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error('Unexpected request');};
  try{await assert.rejects(()=>requestWithdrawal('bad',10000,'mismatch-test-key'),/financial review/);assert.equal(calls,0);}finally{globalThis.fetch=before;}
  const view=financeOverview('staff');
  assert.equal(view.balances.mismatchCount,1);
  assert.equal(view.mismatches[0].user_id,'bad');
  assert.throws(()=>financeOverview('buyer'),/admin/i);
  assert.ok(!JSON.stringify(view).includes('RCP_test'));
  let html,headers;financeDashboard({status(){return this;},set(h){headers=h;return this;},send(h){html=h;}},view,{role:'admin'});
  assert.ok(html.includes('&lt;script&gt;bad&lt;/script&gt;'));assert.ok(!html.includes('<script>'));
  assert.equal(headers['Cache-Control'],'no-store');
});
test('provider refund verification handles numeric transaction IDs and rejects mismatched note or mode',async()=>{
  order('remote',{provider:'paystack'});line('remote-one','remote');line('remote-two','remote');
  issue('remote-issue-one','remote-one');issue('remote-issue-two','remote-two');
  resolveIssue('staff','remote-issue-one',{decision:'refund',note:'Verified refund request one'});
  resolveIssue('staff','remote-issue-two',{decision:'refund',note:'Verified refund request two'});
  const first=db.prepare('SELECT * FROM shared_refunds WHERE issue_id=?').get('remote-issue-one');
  const second=db.prepare('SELECT * FROM shared_refunds WHERE issue_id=?').get('remote-issue-two');
  db.prepare("UPDATE shared_refunds SET status='needs_reconciliation' WHERE id IN (?,?)").run(first.id,second.id);
  const original=globalThis.fetch;let mode='test',note=first.id,calls=[];
  globalThis.fetch=async(url,options)=>{calls.push(String(url));assert.equal(options.method,'GET');const data=String(url).endsWith('/transaction/77')?{id:77,reference:'PAY-remote',currency:'NGN',domain:'test'}:{id:111,amount:10000,currency:'NGN',domain:mode,merchant_note:note,transaction:77,status:'processed'};return new Response(JSON.stringify({status:true,data}));};
  try{
    await assert.rejects(()=>linkProviderRefund('buyer',first.id,'111'),/admin/i);
    await linkProviderRefund('staff',first.id,'111');
    assert.equal(db.prepare('SELECT provider_id FROM shared_refunds WHERE id=?').get(first.id).provider_id,'111');
    assert.ok(calls.some(url=>url.endsWith('/transaction/77')));
    await assert.rejects(()=>linkProviderRefund('staff',second.id,'111'),/does not match/);
    assert.throws(()=>claimProviderRefund('refund',second.id,'111'),/already linked/);
    note=first.id;mode='live';await assert.rejects(()=>verifyProviderRefundRecord('111',first.id,'PAY-remote',10000),/does not match/);
    mode='test';assert.throws(()=>applyRefund(first.id),/confirmed settlement/);await processRefund(first.id);await processRefund(first.id);
    assert.equal(db.prepare('SELECT status FROM shared_refunds WHERE id=?').get(first.id).status,'processed');
    assert.equal(db.prepare('SELECT status FROM shared_refunds WHERE id=?').get(second.id).status,'needs_reconciliation');
  }finally{globalThis.fetch=original;}
});
test('a provider refund cannot be linked to both a refund and a late-payment recovery',()=>{
  const first=db.prepare("SELECT id FROM shared_refunds WHERE provider_id='111'").get();
  assert.ok(first);
  db.prepare("INSERT INTO shared_payment_recoveries(id,checkout_id,reference,amount_kobo,status,created_at) VALUES(?,?,?,?,?,?)").run('late-fixture','checkout-remote','PAY-remote',10000,'needs_reconciliation',now());
  assert.throws(()=>claimProviderRefund('recovery','late-fixture','111'),/already linked/);
  assert.equal(db.prepare('SELECT status FROM shared_payment_recoveries WHERE id=?').get('late-fixture').status,'needs_reconciliation');
});
