import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-cart-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(dir,'db.sqlite'),STORAGE_PROVIDER:'local',SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),JWT_SECRET:'multi-seller-tests-secret-at-least-forty-eight-characters',PAYMENT_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173'});
await import('../src/app.js');
const {db,transaction}=await import('../src/db/database.js');
const {productSchema}=await import('../src/shared/schemas.js');
const {quoteSelection,putCartV2,beginCheckout,cancelCheckout,completeCheckout,walletView,releaseCheckoutStock}=await import('../src/shared/checkout.js');
const {referralTerms}=await import('../src/shared/commission-policy.js');
const stamp=new Date().toISOString();
for(const [id,role] of [['buyer','buyer'],['seller-a','seller'],['seller-b','seller'],['promoter','buyer']]){
 db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@test.local','hash',role,stamp,stamp);
 if(role==='seller'){
  db.prepare('INSERT INTO stores(id,owner_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id,id,id,id,stamp,stamp);
  db.prepare('INSERT INTO seller_fulfillment_settings(user_id,coverage,delivery_fee_kobo,delivery_days,dispatch_address,phone,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,'Edo',0,2,'Address','08012345678',stamp);
 }
}
function product(id,seller,fee,additional={}){
 const data=productSchema.parse({name:id,description:'Test product',category:'Food',priceKobo:10000,stock:10,deliveryKobo:fee,publication:'publish',...additional});
 db.prepare('INSERT INTO products(id,store_id,name,slug,category,price_kobo,stock,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,seller,id,id,'Food',data.priceKobo,10,'active',stamp,stamp);
 db.prepare('INSERT INTO shared_products(product_id,data_json,state,updated_at) VALUES(?,?,?,?)').run(id,JSON.stringify(data),'published',stamp);
 db.prepare('INSERT INTO shared_posts(id,product_id,author_id,caption,created_at) VALUES(?,?,?,?,?)').run(id+'-original',id,seller,'',stamp);
 db.prepare('INSERT INTO shared_posts(id,product_id,author_id,original_id,markup_bps,caption,created_at) VALUES(?,?,?,?,?,?,?)').run(id+'-referral',id,'promoter',id+'-original',2000,'',stamp);
}
product('product-a','seller-a',500);
product('product-b','seller-a',900,{affiliateCommissionPercent:8});
product('product-c','seller-b',700);
product('menu-video','seller-a',0,{presentation:'video',ordering:{format:'menu',components:[{id:'rice',name:'Rice',priceKobo:10000,stock:10,min:1,max:5,required:true,unit:'plate'}]}});
const address={name:'Buyer',address:'Test street',city:'Benin City',state:'Edo',country:'Nigeria'};
const selection=(productId,referral=false)=>({productId,...(referral?{postId:productId+'-referral'}:{})});
test('legacy buyer-funded reshares are capped at ten percent; seller-funded reshares never increase price',()=>{
 const normal=quoteSelection('buyer',selection('product-a'));
 const referral=quoteSelection('buyer',selection('product-a',true));
 assert.equal(referral.markupBps,1000);
 assert.equal(referral.commissionKobo,1000);
 assert.equal(referral.totalKobo,normal.totalKobo+1000);
 const direct=quoteSelection('buyer',selection('product-b'));
 const affiliate=quoteSelection('buyer',selection('product-b',true));
 assert.equal(affiliate.commissionMode,'seller_funded');
 assert.equal(affiliate.affiliateBps,800);
 assert.equal(affiliate.totalKobo,direct.totalKobo);
 assert.equal(affiliate.sellerKobo,9200);
 assert.equal(affiliate.commissionKobo,800);
 assert.equal(affiliate.sellerKobo+affiliate.commissionKobo+affiliate.platformKobo,affiliate.totalKobo);
 assert.equal(referralTerms({affiliateCommissionPercent:10},{original_id:null}).commissionMode,'none');
 for (const n of [1,4,11,20]) assert.throws(()=>productSchema.parse({name:'Invalid',description:'Test',category:'Food',priceKobo:10000,stock:1,affiliateCommissionPercent:n}));
});
test('cart groups by original seller; one fee per seller; funded commissions enter the existing escrow ledger',()=>{
 const first=putCartV2('buyer',null,selection('product-a',true));
 const second=putCartV2('buyer',null,selection('product-b',true));
 const third=putCartV2('buyer',null,selection('product-c'));
 assert.equal(first.separateShipment,false);
 assert.equal(second.separateShipment,false);
 assert.equal(third.separateShipment,true);
 const checkout=beginCheckout('buyer',{cartLineIds:[first.lineId,second.lineId,third.lineId],address,method:'wallet'},'cart-stage3-test');
 assert.equal(checkout.shipments.length,2);
 const sellerA=checkout.shipments.find(s=>s.sellerId==='seller-a');
 assert.equal(sellerA.items.length,2);
 assert.equal(sellerA.deliveryKobo,900);
 assert.equal(checkout.shipments.find(s=>s.sellerId==='seller-b').deliveryKobo,700);
 assert.equal(checkout.amountKobo,checkout.shipments.reduce((n,s)=>n+s.totalKobo,0));
 transaction(()=>completeCheckout(checkout.id));
 assert.equal(db.prepare('SELECT COUNT(*) n FROM shared_orders WHERE checkout_id=?').get(checkout.id).n,2);
 assert.equal(walletView('promoter').heldKobo,1800);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM shared_order_bundles WHERE order_id IN (SELECT id FROM shared_orders WHERE checkout_id=?)').get(checkout.id).n,1);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM shared_packages WHERE line_id IN (SELECT id FROM shared_order_lines WHERE order_id IN (SELECT id FROM shared_orders WHERE checkout_id=? AND seller_id='seller-b'))").get(checkout.id).n,1);
});
test('video menu reserves stock for ten minutes and expiry restores all inventory',()=>{
 const start=Date.now();
 const checkout=beginCheckout('buyer',{items:[{productId:'menu-video',components:[{id:'rice',quantity:2}]}],address,method:'wallet'},'video-menu-test');
 assert.ok(Date.parse(checkout.expiresAt)-start>=600000 && Date.parse(checkout.expiresAt)-start<601000);
 const stock=()=>db.prepare('SELECT stock FROM products WHERE id=?').get('menu-video').stock;
 assert.equal(stock(),9);
 const componentStock=()=>JSON.parse(db.prepare('SELECT data_json FROM shared_products WHERE product_id=?').get('menu-video').data_json).ordering.components[0].stock;
 assert.equal(componentStock(),8);
 transaction(()=>releaseCheckoutStock(db.prepare('SELECT * FROM shared_checkouts WHERE id=?').get(checkout.id),'expired'));
 assert.equal(stock(),10);
 assert.equal(componentStock(),10);
 assert.equal(cancelCheckout('buyer',checkout.id).status,'expired');
});
