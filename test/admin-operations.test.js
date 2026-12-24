import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-admin-ops-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'data.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'test-only-admin-operations-secret-12345678901234567890',PAYMENT_PROVIDER:'paystack',PAYSTACK_SECRET_KEY:'sk_test_mock_not_real',PAYSTACK_MODE:'test',FRONTEND_URL:'http://localhost:5173',ADMIN_OPERATIONS_ORIGIN:'https://gleank.onrender.com',AUTO_VERIFY_AUTH:'true'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {now}=await import('../src/shared/core.js');
const {report}=await import('../src/shared/social.js');
const {operationsQueue,resolveAdminReport,reviewPendingListing,decideDispute,getIssueEvidence,getOperationsMedia,assertOperationsOrigin}=await import('../src/shared/admin-operations.js');
const {operationsDashboard}=await import('../src/shared/admin-operations-pages.js');
for(const [id,role] of [['staff','admin'],['buyer','buyer'],['seller','seller'],['other','buyer']]){
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@example.test','not-a-password',role,now(),now());
}
db.prepare('INSERT INTO stores(id,owner_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('store','seller','test-store','Test Store',now(),now());
db.prepare('INSERT INTO products(id,store_id,name,slug,category,price_kobo,stock,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run('product','store','Test product','test-product','General',10000,2,now(),now());
db.prepare("INSERT INTO shared_products(product_id,data_json,state,updated_at) VALUES(?,?,'pending_review',?)").run('product',JSON.stringify({priceKobo:10000,publication:'publish',mediaIds:['listing-image','unrelated']}),now());
db.prepare('INSERT INTO shared_social_posts(id,author_id,caption,media_ids_json,created_at) VALUES(?,?,?,?,?)').run('post','seller','Example post','[]',now());
db.prepare('INSERT INTO shared_social_comments(id,post_id,user_id,body,created_at) VALUES(?,?,?,?,?)').run('comment','post','seller','<script>alert(1)</script>',now());
for(const [id,owner,kind,scan] of [['case-evidence','buyer','evidence','clean'],['unrelated','other','evidence','clean'],['unsafe-file','seller','evidence','infected'],['listing-image','seller','image','clean']]){
  db.prepare('INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,owner,kind,'image/png',id+'.png',100,'/private/not-for-display','',scan,now());
}
db.prepare("INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,'paid','wallet',?,?,?)").run('checkout','buyer','checkout-key','hash','{}',10000,'PAY-admin-ops',now(),now());
db.prepare("INSERT INTO shared_orders(id,checkout_id,buyer_id,seller_id,total_kobo,delivery_kobo,status,address_json,created_at) VALUES(?,?,?,?,?,?,'paid',?,?)").run('order','checkout','buyer','seller',10000,0,'{}',now());
db.prepare('INSERT INTO shared_order_lines(id,order_id,product_id,quantity,snapshot_json,seller_kobo,commission_kobo,platform_kobo) VALUES(?,?,?,?,?,?,?,?)').run('line','order','product',1,'{}',9500,0,500);
for(const id of ['issue-refund','issue-duplicate']){
  db.prepare("INSERT INTO shared_issues(id,line_id,buyer_id,kind,reason,evidence_json,status,created_at) VALUES(?,?,?,?,?,?,'open',?)").run(id,'line','buyer','not_received','Did not receive product',JSON.stringify(['case-evidence','unrelated','unsafe-file']),now());
}
test('staff review rejects unauthorized actors and foreign origins',()=>{
  assert.throws(()=>operationsQueue('buyer'),/admin/i);
  assert.throws(()=>resolveAdminReport('seller','missing',{note:'Unauthorized attempt',hide:false}),/admin/i);
  assert.throws(()=>getIssueEvidence('other','issue-refund','case-evidence'),/admin/i);
  assert.throws(()=>assertOperationsOrigin('https://evil.example'),/secure/i);
  assert.doesNotThrow(()=>assertOperationsOrigin('https://gleank.onrender.com'));
});
test('social comment report can be reviewed, escaped, hidden and audited only once',()=>{
  const r=report('buyer',{kind:'comment',targetId:'comment',reason:'harassment'});
  const view=operationsQueue('staff',{section:'reports'});
  assert.equal(view.counts.reports,1);
  assert.equal(view.entries[0].target.source,'social_comment');
  let html,headers;
  const res={status(){return this;},set(h){headers=h;return this;},send(h){html=h;}};
  operationsDashboard(res,view,{role:'admin'});
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>'));
  assert.match(headers['Content-Security-Policy'],/frame-ancestors 'none'/);
  assert.equal(headers['Cache-Control'],'no-store');
  assert.equal(headers['Referrer-Policy'],'same-origin');
  assert.equal(resolveAdminReport('staff',r.id,{note:'Confirmed violation',hide:true}).hidden,true);
  assert.ok(db.prepare('SELECT deleted_at FROM shared_social_comments WHERE id=?').get('comment').deleted_at);
  assert.throws(()=>resolveAdminReport('staff',r.id,{note:'Second decision',hide:true}),/already been reviewed/);
  assert.equal(operationsQueue('staff',{section:'reports'}).entries.length,0);
});
test('account reports require separate action instead of silent account suspension',()=>{
  const r=report('buyer',{kind:'account',targetId:'other',reason:'spam'});
  assert.throws(()=>resolveAdminReport('staff',r.id,{note:'Confirm account report',hide:true}),/separate/);
  assert.equal(db.prepare('SELECT status FROM shared_reports WHERE id=?').get(r.id).status,'pending');
  resolveAdminReport('staff',r.id,{note:'Reviewed, no further action',hide:false});
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id=?').get('other').is_active,1);
});
test('listing queue contains only linked owner media and cannot review a listing twice',()=>{
  const view=operationsQueue('staff',{section:'listings'});
  assert.equal(view.entries.length,1);
  assert.deepEqual(view.entries[0].media.map(x=>x.id),['listing-image']);
  assert.equal(getOperationsMedia('staff','listings','product','listing-image').id,'listing-image');
  assert.throws(()=>getOperationsMedia('staff','listings','product','unrelated'),/not attached/);
  assert.equal(reviewPendingListing('staff','product',{note:'Listing needs corrections',approved:false}).state,'rejected');
  assert.throws(()=>reviewPendingListing('staff','product',{note:'Second decision',approved:false}),/no longer pending/);
});
test('dispute evidence is case-linked and clean; duplicate refunds are blocked',()=>{
  const view=operationsQueue('staff',{section:'disputes'});
  assert.equal(view.entries.length,2);
  assert.deepEqual(view.entries[0].evidence.map(x=>x.id),['case-evidence']);
  assert.ok(!JSON.stringify(view).includes('/private/not-for-display'));
  assert.equal(getIssueEvidence('staff','issue-refund','case-evidence').id,'case-evidence');
  assert.throws(()=>getIssueEvidence('staff','issue-refund','unrelated'),/not found/);
  assert.throws(()=>getIssueEvidence('staff','issue-refund','unsafe-file'),/not found/);
  assert.equal(decideDispute('staff','issue-refund',{decision:'refund',note:'Evidence supports a refund'}).status,'refund_pending');
  assert.equal(db.prepare('SELECT status FROM shared_refunds WHERE issue_id=?').get('issue-refund').status,'queued');
  assert.throws(()=>decideDispute('staff','issue-refund',{decision:'refund',note:'Second attempt'}),/already resolved/);
  assert.throws(()=>decideDispute('staff','issue-duplicate',{decision:'refund',note:'Duplicate refund attempt'}),/already recorded/);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shared_refunds').get().n),1);
  assert.equal(decideDispute('staff','issue-duplicate',{decision:'reject',note:'Duplicate of previous case'}).status,'rejected');
});
