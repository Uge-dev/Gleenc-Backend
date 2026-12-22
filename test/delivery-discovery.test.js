import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-delivery-discovery-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(dir,'db.sqlite'),STORAGE_PROVIDER:'local',SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),JWT_SECRET:'delivery-discovery-test-secret-at-least-forty-eight-characters',PAYMENT_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173'});
await import('../src/app.js');
const {db,transaction}=await import('../src/db/database.js');
const {productSchema}=await import('../src/shared/schemas.js');
const coverageModule=await import('../src/shared/delivery-coverage.js');
const {saveDeliveryCoverage,deliveryDestination,deliveryMatcher,deliveryPage,assertDeliveryCoverage}=await import('../src/shared/delivery-coverage.js');
const {feed}=await import('../src/shared/social.js');
const {search}=await import('../src/shared/discovery.js');
const {profileCatalogue}=await import('../src/shared/catalogue.js');
const {beginCheckout,cancelCheckout}=await import('../src/shared/checkout.js');
const stamp='2026-12-01T12:00:00.000Z', newer='2026-12-02T12:00:00.000Z';
function seller(id,coverage) {
 db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@test.local','hash','seller',stamp,stamp);
 db.prepare('INSERT INTO stores(id,owner_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id,id,id,id,stamp,stamp);
 if(coverage) db.prepare('INSERT INTO seller_fulfillment_settings(user_id,coverage,delivery_fee_kobo,delivery_days,dispatch_address,phone,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,JSON.stringify(coverage),500,2,'Test','08012345678',stamp);
}
function product(id,sellerId,opts={}) {
 const data=productSchema.parse({name:'Item '+id,description:'Test delivery product',category:opts.category||'Food',priceKobo:10000,stock:10,deliveryKobo:500,publication:'publish',...(opts.catalogueId?{catalogueId:opts.catalogueId}:{})});
 db.prepare('INSERT INTO products(id,store_id,name,slug,category,price_kobo,stock,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,sellerId,data.name,id,data.category,data.priceKobo,10,'active',opts.date||stamp,stamp);
 db.prepare('INSERT INTO shared_products(product_id,data_json,catalogue_id,state,updated_at) VALUES(?,?,?,?,?)').run(id,JSON.stringify(data),opts.catalogueId||null,opts.draft?'draft':'published',stamp);
 db.prepare('INSERT INTO shared_posts(id,product_id,author_id,caption,created_at) VALUES(?,?,?,?,?)').run('post-'+id,id,sellerId,'',opts.date||stamp);
 if(opts.reshare)db.prepare('INSERT INTO shared_posts(id,product_id,author_id,original_id,markup_bps,caption,created_at) VALUES(?,?,?,?,?,?,?)').run('reshare-'+id,id,'promoter','post-'+id,1000,'',opts.date||stamp);
}
function catalogue(id,sellerId) {
 db.prepare('INSERT INTO shared_catalogue(id,owner_id,data_json,created_at,updated_at) VALUES(?,?,?,?,?)').run(id,sellerId,JSON.stringify({name:id,priceKobo:10000,ordering:{format:'single',components:[]}}),stamp,stamp);
}
function exception(productId,state,city,fee) {
 db.prepare('INSERT INTO shared_product_delivery_areas(product_id,country,state,city,delivery_fee_kobo,created_at) VALUES(?,?,?,?,?,?)').run(productId,'Nigeria',state,city,fee,stamp);
}
const area=(state,city='')=>({deliveryCountry:'Nigeria',deliveryState:state,deliveryCity:city});
const address=(state,city='')=>({country:'Nigeria',state,city,name:'Buyer',address:'Test address'});
const policy=(states,localities=[])=>({worldwide:false,countries:['Nigeria'],states,regions:[],localities});
transaction(()=>{
 for(const id of ['buyer','promoter']) db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@test.local','hash','buyer',stamp,stamp);
 seller('seller-edo',policy(['Edo']));
 seller('seller-lagos',policy(['Lagos']));
 seller('seller-fct',policy(['FCT'],[{state:'FCT',city:'Garki'}]));
 seller('seller-world',{worldwide:true,countries:[],states:[],regions:[],localities:[]});
 seller('seller-no-coverage',null);
 seller('seller-region',policy(['Delta']));
 saveDeliveryCoverage('seller-region',{worldwide:false,countries:[],states:[],regions:['South South'],localities:[]});
 catalogue('menu-approved','seller-lagos');catalogue('menu-denied','seller-lagos');catalogue('menu-draft','seller-lagos');catalogue('menu-world','seller-world');
 product('edo','seller-edo');product('approved','seller-lagos',{catalogueId:'menu-approved',reshare:true});product('denied','seller-lagos',{catalogueId:'menu-denied'});
 product('draft','seller-lagos',{catalogueId:'menu-draft',draft:true});product('fct','seller-fct');product('world','seller-world');product('unknown','seller-no-coverage');product('region','seller-region');
 exception('approved','Edo','Benin City',1250);exception('draft','Edo','Benin City',100);exception('fct','Abuja','Wuse',700);
 // More than one database candidate batch is ineligible for Edo. Later results must still appear.
 for(let i=0;i<105;i++)product('later-lagos-'+String(i).padStart(3,'0'),'seller-lagos',{date:newer});
});
test('destination validation, statewide, region, international and city rules match checkout',()=>{
 assert.equal(deliveryDestination({}),null);
 assert.throws(()=>deliveryDestination(area('invalid')));
 assert.throws(()=>deliveryDestination({deliveryCity:'Benin City'}));
 const match=deliveryMatcher(deliveryDestination(area('Edo','Benin City')));
 assert.equal(match('seller-edo','edo'),true);assert.equal(match('seller-region','region'),true);assert.equal(match('seller-world','world'),true);assert.equal(match('seller-no-coverage','unknown'),false);assert.equal(match('seller-lagos','denied'),false);
 assert.equal(match('seller-lagos','approved'),true);
 assert.equal(deliveryMatcher(deliveryDestination(area('Edo','Auchi')))('seller-lagos','approved'),false);
 assert.equal(deliveryMatcher(deliveryDestination(area('Edo')))('seller-lagos','approved'),false);
 assert.equal(assertDeliveryCoverage('seller-lagos',address('Edo','Benin City'),'approved'),1250);
 assert.throws(()=>assertDeliveryCoverage('seller-lagos',address('Edo','Auchi'),'approved'),{status:422});
 assert.equal(deliveryMatcher({country:'Ghana',state:'',city:''})('seller-world','world'),true);
 assert.equal(deliveryMatcher({country:'Ghana',state:'',city:''})('seller-edo','edo'),false);
});
test('Abuja and FCT match the entire territory while negotiated fees remain local',()=>{
 for(const state of ['Abuja','FCT','Federal Capital Territory']){
  const matcher=deliveryMatcher(deliveryDestination(area(state,'Garki')));
  assert.equal(matcher('seller-fct','fct'),true);
  assert.equal(deliveryMatcher(deliveryDestination(area(state)))('seller-fct','fct'),true);
  assert.equal(deliveryMatcher(deliveryDestination(area(state,'Other')))('seller-fct','fct'),true);
  assert.equal(assertDeliveryCoverage('seller-fct',address(state,'Wuse'),'fct'),700);
  assert.equal(assertDeliveryCoverage('seller-fct',address(state,'Other'),'fct'),null);
 }
});
test('feed filters before pagination and reshares follow the original seller',()=>{
 const args={...area('Edo','Benin City'),limit:2};
 const first=feed('buyer',args);assert.equal(first.deliveryFilterApplied,true);assert.equal(first.posts.length,2);assert.equal(first.nextOffset,2);
 let all=first.posts, next=first.nextOffset;
 while(next!=null){const page=feed('buyer',{...args,offset:next});all.push(...page.posts);next=page.nextOffset;}
 assert.deepEqual(new Set(all.map(p=>p.product.id)),new Set(['approved','edo','region','world']));
 assert.equal(new Set(all.map(p=>p.id)).size,all.length);assert.ok(all.some(p=>p.id==='reshare-approved'));
 assert.deepEqual(feed('buyer',{...area('Edo','Auchi'),userId:'promoter',limit:10}).posts,[]);
 assert.equal(feed('buyer',{...area('Edo','Benin City'),userId:'promoter',limit:10}).posts[0].product.ownerId,'seller-lagos');
 assert.equal(feed('buyer',{...area('Edo','Benin City'),category:'Invalid',limit:10}).posts.length,0);
 assert.equal(feed('buyer',{...area('Edo','Benin City'),userId:'seller-edo',productQuery:'edo',limit:10}).posts.length,1);
 assert.equal(feed('buyer',{limit:2}).deliveryFilterApplied,false);
});
test('search uses matched offsets, excludes other products and leaves people/social independent',()=>{
 const args={q:'Item',...area('Edo','Benin City'),limit:2};
 const first=search('buyer',args);assert.equal(first.deliveryFilterApplied,true);assert.equal(first.productsNextOffset,2);
 const second=search('buyer',{...args,offset:first.productsNextOffset});assert.equal(second.productsNextOffset,null);
 assert.deepEqual(new Set([...first.products,...second.products].map(p=>p.id)),new Set(['approved','edo','region','world']));
 assert.equal(first.products.length+second.products.length,4);
 assert.equal(search('buyer',{q:'seller-lagos',...area('Edo','Benin City'),limit:10}).people[0].id,'seller-lagos');
});
test('catalogue includes only approved published linked products outside general coverage',()=>{
 const args={...area('Edo','Benin City'),includePage:'1',limit:2};
 const result=profileCatalogue('seller-lagos',args);
 assert.equal(result.deliveryFilterApplied,true);assert.equal(result.nextOffset,null);
 assert.deepEqual(result.items.map(item=>item.id),['menu-approved']);
 assert.equal(result.items[0].productSpecificDelivery,true);
 assert.deepEqual(result.items[0].matchingProducts.map(p=>p.id),['approved']);
 assert.equal(profileCatalogue('seller-lagos',{...area('Edo','Auchi'),includePage:'1'}).items.length,0);
 assert.equal(profileCatalogue('seller-lagos',area('Lagos')).length,3);
 assert.equal(profileCatalogue('seller-world',{...args}).items[0].productSpecificDelivery,undefined);
 assert.ok(Array.isArray(profileCatalogue('seller-lagos',{})));
});
test('checkout independently rechecks actual address and uses exception fee',()=>{
 const input={items:[{productId:'approved'}],address:address('Edo','Auchi'),method:'wallet'};
 assert.throws(()=>beginCheckout('buyer',input,'bad-delivery-destination'),{status:422});
 const checkout=beginCheckout('buyer',{...input,address:address('Edo','Benin City')},'approved-delivery-destination');
 assert.equal(checkout.shipments[0].deliveryKobo,1250);
 cancelCheckout('buyer',checkout.id);
});
test('matching pagination can skip a full batch and never claims an extra empty page',()=>{
 const candidates=Array.from({length:205},(_,i)=>i);
 const get=(limit,offset)=>candidates.slice(offset,offset+limit);
 const allowed=i=>i>=201;
 const first=deliveryPage(get,{limit:2,offset:0},allowed);
 assert.deepEqual(first,{rows:[201,202],nextOffset:2});
 assert.deepEqual(deliveryPage(get,{limit:2,offset:2},allowed),{rows:[203,204],nextOffset:null});
});

test('multiple whole-state restrictions ignore LGA and override worldwide coverage, including after edits',()=>{
 const { NIGERIA_LGAS, productDeliveryRestrictionSchema } = coverageModule;
 assert.equal(Object.keys(NIGERIA_LGAS).length,37);
 assert.equal(Object.values(NIGERIA_LGAS).flat().length,774);
 assert.equal(productDeliveryRestrictionSchema.safeParse([{state:'Edo',lgas:['Ikeja']}]).success,false);
 assert.equal(productDeliveryRestrictionSchema.safeParse([]).success,false);
 product('restricted','seller-world');
 exception('restricted','Edo','Benin City',750);
 const data=JSON.parse(db.prepare('SELECT data_json FROM shared_products WHERE product_id=?').get('restricted').data_json);
 const update=restriction=>db.prepare('UPDATE shared_products SET data_json=? WHERE product_id=?').run(JSON.stringify({...data,deliveryRestriction:restriction}),'restricted');
 update([{state:'Edo',lgas:['Oredo']},{state:'Lagos',lgas:[]}]);
 const good={...address('Edo','Benin City'),lga:'Oredo'}, bad={...good,lga:'Egor'};
 assert.equal(assertDeliveryCoverage('seller-world',good,'restricted'),750);
 assert.equal(assertDeliveryCoverage('seller-world',bad,'restricted'),750);
 assert.equal(assertDeliveryCoverage('seller-world',address('Edo','Benin City'),'restricted'),750);
 assert.equal(deliveryMatcher(deliveryDestination({...area('Edo','Benin City'),deliveryLga:'Oredo'}))('seller-world','restricted'),true);
 assert.equal(deliveryMatcher(deliveryDestination({...area('Edo','Benin City'),deliveryLga:'Egor'}))('seller-world','restricted'),true);
 assert.equal(assertDeliveryCoverage('seller-world',{...address('Lagos','Ikeja'),lga:'Ikeja'},'restricted'),null);
 const input={items:[{productId:'restricted',quantity:1}],address:address('Delta','Asaba'),method:'wallet'};
 assert.throws(()=>beginCheckout('buyer',input,'outside-state-checkout'),{status:422});
 const checkout=beginCheckout('buyer',{...input,address:good},'within-state-checkout');
 cancelCheckout('buyer',checkout.id);
 update([{state:'Lagos',lgas:[]}]);
 assert.throws(()=>beginCheckout('buyer',{...input,address:good},'old-state-after-update'),{status:422});
 assert.throws(()=>assertDeliveryCoverage('seller-world',bad,'restricted'),{status:422});
 update(null);
 assert.equal(assertDeliveryCoverage('seller-world',good,'restricted'),750);
});

test('anonymous visitor can read active social posts without any viewer reaction',async()=>{
 const {socialFeed,getSocialPost}=await import('../src/shared/community.js');
 db.prepare('INSERT INTO shared_social_posts(id,author_id,caption,media_ids_json,created_at) VALUES(?,?,?,?,?)').run('public-guest-post','seller-edo','A public social post','[]',stamp);
 const feed=socialFeed('',{limit:20});
 assert.ok(feed.posts.some(post=>post.id==='public-guest-post'));
 const post=getSocialPost('','public-guest-post');
 assert.equal(post.saved,false);
 assert.equal(post.counts.liked,false);
 db.prepare('UPDATE shared_social_posts SET active=0 WHERE id=?').run('public-guest-post');
 assert.throws(()=>getSocialPost('','public-guest-post'),{status:404});
});

test('seller product save and edit persist restrictions and preserve them for older clients',async()=>{
 const {saveProduct}=await import('../src/shared/catalogue.js');
 const {TERMS_VERSION}=await import('../src/shared/core.js');
 db.prepare('INSERT INTO shared_profiles(user_id,terms_version,updated_at) VALUES(?,?,?)').run('seller-edo',TERMS_VERSION,stamp);
 const form={name:'Delivery edit test',description:'Test product with precise delivery areas',category:'Food',priceKobo:10000,stock:5,publication:'draft'};
 const created=saveProduct('seller-edo',null,{...form,deliveryRestriction:[{state:'Edo',lgas:['Oredo']}]});
 assert.deepEqual(created.deliveryRestriction,[{state:'Edo',lgas:[]}]);
 const changed=saveProduct('seller-edo',created.id,{...form,deliveryRestriction:[{state:'Lagos',lgas:[]}]});
 assert.deepEqual(changed.deliveryRestriction,[{state:'Lagos',lgas:[]}]);
 const legacy=saveProduct('seller-edo',created.id,{...form,name:'Legacy client edit'});
 assert.deepEqual(legacy.deliveryRestriction,[{state:'Lagos',lgas:[]}]);
 const reset=saveProduct('seller-edo',created.id,{...form,deliveryRestriction:null});
 assert.equal(reset.deliveryRestriction,null);
});

test('whole-state coverage supports all states and strips old locality fields when saved',()=>{
 const {NIGERIA_STATES,productDeliveryRestrictionSchema,deliveryCoverage}=coverageModule;
 const rules=NIGERIA_STATES.map(state=>({state,lgas:[]}));
 assert.equal(rules.length,37);
 assert.equal(productDeliveryRestrictionSchema.parse(rules).length,37);
 assert.deepEqual(productDeliveryRestrictionSchema.parse([{state:'Edo'}]),[{state:'Edo',lgas:[]}]);
 assert.equal(productDeliveryRestrictionSchema.safeParse([...rules,rules[0]]).success,false);
 const saved=saveDeliveryCoverage('seller-edo',{countries:['Nigeria'],states:NIGERIA_STATES,regions:[],localities:[{state:'Edo',city:'Benin City'}]});
 assert.equal(saved.states.length,37);assert.deepEqual(saved.localities,[]);
 assert.equal(deliveryCoverage('seller-edo').states.length,37);
 assert.equal(assertDeliveryCoverage('seller-edo',address('Edo','Auchi'),'edo'),null);
});

test('seller setup saves multiple states atomically and later store edits do not replace coverage',async()=>{
 const {saveFulfillmentSettings}=await import('../src/services/account-profile.service.js');
 const {deliveryCoverage}=coverageModule;
 db.prepare('INSERT INTO account_profiles(user_id,username,completed_at,updated_at) VALUES(?,?,?,?)').run('seller-no-coverage','setup-state-test',stamp,stamp);
 const form={name:'State delivery shop',deliveryFee:500,deliveryDays:2,dispatchAddress:'Test dispatch address',phone:'08000001123'};
 const selected={worldwide:false,countries:['Nigeria'],states:['Edo','Lagos'],regions:[],localities:[]};
 saveFulfillmentSettings('seller-no-coverage',{...form,deliveryCoverage:selected});
 assert.deepEqual(new Set(deliveryCoverage('seller-no-coverage').states),new Set(['Edo','Lagos']));
 saveFulfillmentSettings('seller-no-coverage',{...form,name:'Renamed shop'});
 assert.deepEqual(new Set(deliveryCoverage('seller-no-coverage').states),new Set(['Edo','Lagos']));
 assert.throws(()=>saveFulfillmentSettings('seller-no-coverage',{...form,deliveryCoverage:{...selected,states:[]}}));
 assert.equal(deliveryCoverage('seller-no-coverage').states.length,2);
});
