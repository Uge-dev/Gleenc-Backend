import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-delivery-evidence-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'db.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'test-delivery-evidence-secret-12345678901234567890',PAYMENT_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173',DELIVERY_EVIDENCE_REQUIRED:'true',MEDIA_SECURITY_MODE:'strict'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {now,parse}=await import('../src/shared/core.js');
const {createProductLabels}=await import('../src/shared/package-labels.js');
const {updateDeliveryProgress,resolveIssue}=await import('../src/shared/orders.js');
const {deliveryEvidenceAccess,disputePreparationEvidence}=await import('../src/shared/delivery-evidence.js');
const {getIssueEvidence,operationsQueue}=await import('../src/shared/admin-operations.js');
const {storeMedia}=await import('../src/shared/media.js');
const {recordSocialShare,getSocialPost}=await import('../src/shared/community.js');
for(const [id,role] of [['buyer','buyer'],['seller','seller'],['other','buyer'],['staff','admin']]){
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@example.test','not-a-password',role,now(),now());
}
db.prepare('INSERT INTO stores(id,owner_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('store','seller','store','Test Store',now(),now());
db.prepare('INSERT INTO products(id,store_id,name,slug,category,price_kobo,stock,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run('product','store','Test Product','test-product','General',10000,5,now(),now());
for(const id of ['order-one','order-two']){
  db.prepare("INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,'paid','wallet',?,?,?)").run('checkout-'+id,'buyer','key-'+id,'hash','{}',10000,'PAY-'+id,now(),now());
  db.prepare("INSERT INTO shared_orders(id,checkout_id,buyer_id,seller_id,total_kobo,delivery_kobo,status,address_json,created_at) VALUES(?,?,?,?,?,?,'paid',?,?)").run(id,'checkout-'+id,'buyer','seller',10000,0,'{}',now());
  db.prepare('INSERT INTO shared_order_lines(id,order_id,product_id,quantity,snapshot_json,seller_kobo,commission_kobo,platform_kobo) VALUES(?,?,?,?,?,?,?,?)').run('line-'+id,id,'product',1,JSON.stringify({kind:'physical',product:{id:'product',name:'Test Product'},quantity:1,returnPolicyType:'standard',returnDays:7}),10000,0,0);
  createProductLabels(id);
}
const pkgFor=order=>db.prepare('SELECT p.id FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE l.order_id=?').get(order).id;
const first=pkgFor('order-one'),second=pkgFor('order-two');
const data=id=>parse(db.prepare('SELECT data_json FROM shared_packages WHERE id=?').get(id).data_json);
function proof(id,kind='delivery_photo',owner='seller',publicUrl='',createdAt=now()){
  db.prepare('INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,owner,kind,kind==='delivery_video'?'video/mp4':'image/webp',id,100,'/private/not-exposed',publicUrl,'clean',createdAt);
  return id;
}
let unboxed;
test('fresh camera photo upload is private, and cannot use public upload purpose',async()=>{
  const image=await sharp({create:{width:12,height:12,channels:3,background:'#808080'}}).jpeg().toBuffer();
  const file={buffer:image,originalname:'proof.jpg'};
  await assert.rejects(()=>storeMedia('seller',file,'delivery_photo','product'),/private delivery evidence/);
  const result=await storeMedia('seller',file,'delivery_photo','delivery');
  unboxed=result.id;
  assert.equal(result.url,null);
  assert.equal(result.kind,'delivery_photo');
  assert.equal(db.prepare('SELECT public_url FROM shared_media WHERE id=?').get(result.id).public_url,'');
});
test('availability requires fresh, seller-owned, private evidence; another user cannot update progress',()=>{
  assert.throws(()=>updateDeliveryProgress('seller','order-one',first,{stage:'available'}),/unboxed/);
  assert.throws(()=>updateDeliveryProgress('buyer','order-one',first,{stage:'available',preparationEvidence:{unboxedPhotoId:unboxed}}),/Order not found/);
  for(const id of [proof('foreign','delivery_photo','other'),proof('public','delivery_photo','seller','https://example.test/proof'),proof('stale','delivery_photo','seller','',new Date(Date.now()-3600000).toISOString()),proof('wrong-kind','delivery_video')]){
    assert.throws(()=>updateDeliveryProgress('seller','order-one',first,{stage:'available',preparationEvidence:{unboxedPhotoId:id}}),/fresh private evidence/);
  }
  updateDeliveryProgress('seller','order-one',first,{stage:'available',preparationEvidence:{unboxedPhotoId:unboxed}});
  assert.equal(data(first).preparationEvidence.unboxedPhotoId,unboxed);
  assert.throws(()=>updateDeliveryProgress('seller','order-two',second,{stage:'available',preparationEvidence:{unboxedPhotoId:unboxed}}),/already been used/);
  assert.equal(deliveryEvidenceAccess('buyer',unboxed),true);
  assert.equal(deliveryEvidenceAccess('seller',unboxed),true);
  assert.equal(deliveryEvidenceAccess('other',unboxed),false);
});
test('packing requires both boxed photo and new video, with atomic rollback and staff dispute visibility',()=>{
  const boxed=proof('boxed'),video=proof('live-video','delivery_video');
  assert.throws(()=>updateDeliveryProgress('seller','order-one',first,{stage:'packed',preparationEvidence:{boxedPhotoId:boxed}}),/packing video/);
  assert.equal(data(first).progressStage,'available');
  assert.equal(db.prepare('SELECT media_id FROM shared_delivery_evidence WHERE media_id=?').get(boxed),undefined);
  updateDeliveryProgress('seller','order-one',first,{stage:'packed',preparationEvidence:{boxedPhotoId:boxed,packingVideoId:video}});
  assert.deepEqual(data(first).preparationEvidence,{unboxedPhotoId:unboxed,boxedPhotoId:boxed,packingVideoId:video});
  assert.equal(deliveryEvidenceAccess('other',video),false);
  assert.equal(deliveryEvidenceAccess('buyer',video),true);
  assert.equal(disputePreparationEvidence('line-order-one','seller').length,3);
  assert.equal(disputePreparationEvidence('line-order-two','seller').length,0);
  db.prepare("INSERT INTO shared_issues(id,line_id,buyer_id,kind,reason,evidence_json,status,created_at) VALUES(?,?,?,?,?,?,'open',?)").run('issue','line-order-one','buyer','dispute','Product condition','[]',now());
  assert.ok(operationsQueue('staff',{section:'disputes'}).entries.find(r=>r.id==='issue').evidence.some(e=>e.id===video));
  assert.equal(getIssueEvidence('staff','issue',video).id,video);
  assert.throws(()=>getIssueEvidence('other','issue',video),/admin/i);
});
test('legacy clients can still prepare shipments until strict evidence rollout is enabled',()=>{
  process.env.DELIVERY_EVIDENCE_REQUIRED='false';
  try{updateDeliveryProgress('seller','order-two',second,{stage:'available'});assert.equal(data(second).progressStage,'available');}finally{process.env.DELIVERY_EVIDENCE_REQUIRED='true';}
});
test('social share count is server-recorded and deduplicated per signed-in account per day',()=>{
  db.prepare('INSERT INTO shared_social_posts(id,author_id,caption,media_ids_json,created_at) VALUES(?,?,?,?,?)').run('post','seller','Example','[]',now());
  assert.equal(recordSocialShare('buyer','post').shares,1);
  assert.equal(recordSocialShare('buyer','post').shares,1);
  assert.equal(recordSocialShare('other','post').shares,2);
  assert.equal(getSocialPost('buyer','post').counts.shares,2);
  assert.equal(getSocialPost(null,'post').counts.shares,2);
});
