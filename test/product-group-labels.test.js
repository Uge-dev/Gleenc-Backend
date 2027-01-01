import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gleenc-product-labels-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_PROVIDER: 'sqlite', DATABASE_PATH: path.join(directory, 'db.sqlite'),
  STORAGE_PROVIDER: 'local', SHARED_PRIVATE_STORAGE_PATH: path.join(directory, 'private'),
  JWT_SECRET: 'product-group-label-test-secret-at-least-forty-eight-characters',
  PAYMENT_PROVIDER: 'local', PAYSTACK_MODE:'test', FRONTEND_URL: 'http://localhost:5173',
});
await import('../src/app.js');
const { db, transaction } = await import('../src/db/database.js');
const { createProductLabels } = await import('../src/shared/package-labels.js');
const { orderView, updateDeliveryProgress, dispatchV2, confirmV2, confirmOrderBundle, releaseEligible, openIssue } = await import('../src/shared/orders.js');
const { walletChange, walletView, completeCheckout } = await import('../src/shared/checkout.js');
const { physicalEscrowPolicy, payoutHoldHours } = await import('../src/shared/escrow-policy.js');
const stamp = new Date().toISOString();
for (const [id, name, role] of [['buyer', 'Buyer', 'buyer'], ['seller', 'Seller', 'seller'], ['other', 'Other', 'buyer']]) {
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(id, name, `${id}@test.local`, 'hash', role, stamp, stamp);
}
db.prepare('INSERT INTO stores(id,owner_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)')
  .run('store', 'seller', 'store', 'Test store', stamp, stamp);
for (const product of ['meal', 'drink']) {
  db.prepare('INSERT INTO products(id,store_id,name,slug,category,price_kobo,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(product, 'store', product, product, 'Food', 100, stamp, stamp);
}
db.prepare('INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
  .run('checkout', 'buyer', 'key', 'hash', '{"quotes":[]}', 600, 'paid', 'wallet', 'reference', stamp, stamp);
db.prepare('INSERT INTO shared_orders(id,checkout_id,buyer_id,seller_id,total_kobo,delivery_kobo,status,address_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
  .run('order', 'checkout', 'buyer', 'seller', 600, 0, 'paid', '{}', stamp);
for (const [id, product, quantity] of [['rice', 'meal', 2], ['meat', 'meal', 3], ['water', 'drink', 1]]) {
  db.prepare('INSERT INTO shared_order_lines(id,order_id,product_id,quantity,snapshot_json,seller_kobo,commission_kobo,platform_kobo) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, 'order', product, quantity, JSON.stringify({ kind: 'physical', product: { id: product, name: product }, quantity, returnDays: 0, ...physicalEscrowPolicy(product === 'meal' ? 'perishable' : 'standard', 2) }), quantity * 100, 0, 0);
}

test('one checkout QR covers all products from one seller and only its buyer can confirm', () => {
  createProductLabels('order');
  createProductLabels('order');
  const sellerOrder=orderView('seller','order'), buyerOrder=orderView('buyer','order');
  const labels=sellerOrder.items.flatMap(line=>line.packages);
  const code=sellerOrder.deliveryBundle.code;
  assert.equal(labels.length,2); // product progress remains separate
  assert.equal(labels[0].groupQuantity,5);
  assert.ok(code);
  assert.equal(buyerOrder.deliveryBundle.code,undefined);
  assert.equal(labels[0].code,undefined);
  assert.equal(labels[1].code,undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shared_order_bundles').get().n,1);
  const first=labels[0], second=labels[1];
  const contact={name:'External delivery contact',phone:'08012345678'};
  const dispatchBody={method:'personal',expectedArrival:new Date(Date.now()+86400000).toISOString(),deliveryContact:contact};
  const getPackage=(user,pkgId)=>orderView(user,'order').items.flatMap(line=>line.packages).find(pkg=>pkg.id===pkgId);
  assert.throws(()=>confirmOrderBundle('seller','order',{code,confirmReceived:true}),{status:404});
  assert.throws(()=>confirmOrderBundle('other','order',{code,confirmReceived:true}),{status:404});
  assert.throws(()=>confirmOrderBundle('buyer','order',{code,confirmReceived:true}),{status:409});
  assert.throws(()=>confirmV2('buyer','order',first.id,{code,confirmReceived:true}),{status:409});
  assert.throws(()=>updateDeliveryProgress('buyer','order',first.id,{stage:'available'}),{status:404});
  assert.throws(()=>dispatchV2('seller','order',first.id,dispatchBody),{status:409});
  assert.throws(()=>updateDeliveryProgress('seller','order',first.id,{stage:'packed'}),{status:409});
  updateDeliveryProgress('seller','order',first.id,{stage:'unavailable'});
  assert.equal(getPackage('buyer',first.id).progressStage,'unavailable');
  updateDeliveryProgress('seller','order',first.id,{stage:'available'});
  updateDeliveryProgress('seller','order',first.id,{stage:'packed'});
  updateDeliveryProgress('seller','order',first.id,{stage:'packed'});
  assert.equal(getPackage('buyer',first.id).progressEvents.filter(event=>event.stage==='packed').length,1);
  dispatchV2('seller','order',first.id,dispatchBody);
  assert.equal(getPackage('buyer',first.id).deliveryContact,undefined);
  assert.deepEqual(getPackage('seller',first.id).deliveryContact,contact);
  updateDeliveryProgress('seller','order',first.id,{stage:'arrived',destination:'Buyer destination'});
  assert.deepEqual(getPackage('buyer',first.id).deliveryContact,contact);
  assert.equal(getPackage('buyer',first.id).deliveryPin,undefined);
  assert.equal(orderView('buyer','order').deliveryBundle.ready,false);
  assert.throws(()=>confirmOrderBundle('buyer','order',{code,confirmReceived:true}),{status:409});
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shared_order_lines WHERE fulfilled_at IS NOT NULL").get().n,0);
  updateDeliveryProgress('seller','order',second.id,{stage:'available'});
  updateDeliveryProgress('seller','order',second.id,{stage:'packed'});
  db.prepare('INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('receipt','seller','receipt','image/png','receipt.png',10,'receipt.png','','clean',stamp);
  dispatchV2('seller','order',second.id,{...dispatchBody,method:'transport',transportName:'Transport company',trackingReference:'REF123',receiptId:'receipt'});
  assert.equal(getPackage('buyer',second.id).details.receiptId,undefined);
  assert.throws(()=>updateDeliveryProgress('seller','order',second.id,{stage:'arrived',destination:'Pickup station'}),{status:422});
  const pickupDeadline=new Date(Date.now()+2*86400000).toISOString();
  updateDeliveryProgress('seller','order',second.id,{stage:'arrived',destination:'Pickup station',pickupInstructions:'Bring order receipt',pickupDeadline});
  assert.equal(getPackage('buyer',second.id).details.pickupDeadline,pickupDeadline);
  assert.equal(orderView('buyer','order').deliveryBundle.ready,true);
  assert.throws(()=>confirmOrderBundle('buyer','order',{code:'WRONG',confirmReceived:true}),{status:422});
  confirmOrderBundle('buyer','order',{code,confirmReceived:true});
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shared_order_lines WHERE fulfilled_at IS NOT NULL").get().n,3);
  for(const line of db.prepare("SELECT product_id,fulfilled_at,eligible_at FROM shared_order_lines").all()){
    assert.equal(Date.parse(line.eligible_at)-Date.parse(line.fulfilled_at),(line.product_id==='meal'?1:168)*3600000);
  }
  assert.equal(orderView('buyer','order').deliveryBundle.confirmed,true);
  assert.equal(orderView('seller','order').deliveryBundle.code,undefined);
  assert.throws(()=>confirmOrderBundle('buyer','order',{code,confirmReceived:true}),{status:409});
  assert.equal(db.prepare("SELECT status FROM shared_orders WHERE id='order'").get().status,'completed');
});
test('escrow policy uses paid-order category and tier and preserves existing physical and digital holds', () => {
  assert.equal(physicalEscrowPolicy('perishable', 1).payoutHoldHours, 1);
  assert.equal(physicalEscrowPolicy('perishable', 3).payoutHoldHours, 1);
  assert.equal(physicalEscrowPolicy('standard', 1).payoutHoldHours, 168);
  assert.equal(physicalEscrowPolicy('standard', 2).payoutHoldHours, 168);
  assert.equal(physicalEscrowPolicy('standard', 3).payoutHoldHours, 168);
  assert.equal(payoutHoldHours({ kind: 'physical' }), 168);
  assert.equal(payoutHoldHours({ kind: 'physical', returnPolicyType:'standard', payoutHoldHours:24 }), 168);
  assert.equal(payoutHoldHours({ kind: 'physical', returnPolicyType:'perishable', payoutHoldHours:6 }), 6);
  assert.equal(payoutHoldHours({ kind: 'digital', payoutHoldHours: 6 }), 168);
});

test('escrow worker observes persisted deadlines, disputes, and idempotent release', () => {
  for(const [id,amount] of [['rice',200],['meat',300],['water',100]])walletChange('seller','held',amount,'sale:'+id,id);
  releaseEligible();
  assert.equal(walletView('seller').availableKobo, 0);
  // Advance the meal fulfilment timestamps to seven hours ago.
  const fulfilledAt = new Date(Date.now() - 7 * 3600000).toISOString();
  const eligibleAt = new Date(Date.now() - 3600000).toISOString();
  db.prepare("UPDATE shared_order_lines SET fulfilled_at=?,eligible_at=? WHERE product_id='meal'").run(fulfilledAt, eligibleAt);
  const issue = openIssue('buyer', 'rice', { kind: 'dispute', reason: 'Missing portion', evidenceIds: [] });
  releaseEligible();
  assert.equal(walletView('seller').availableKobo, 300);
  assert.equal(walletView('seller').heldKobo, 300);
  assert.ok(db.prepare("SELECT 1 FROM shared_ledger WHERE event_key='release:meat'").get());
  assert.equal(db.prepare("SELECT 1 FROM shared_ledger WHERE event_key='release:rice'").get(), undefined);
  db.prepare("UPDATE shared_issues SET status='rejected' WHERE id=?").run(issue.id);
  releaseEligible();
  releaseEligible();
  assert.equal(walletView('seller').availableKobo, 500);
  assert.equal(walletView('seller').heldKobo, 100);
});

test('paid order snapshots persist the escrow policy and leave seller return terms separate', () => {
  const q = { input: {}, productId: 'drink', ownerId: 'seller', product: { id: 'drink', name: 'drink' }, quantity: 1,
    kind: 'physical', returnPolicyType: 'standard', returnDays: 14, sellerKobo: 100,
    commissionKobo: 0, platformKobo: 0, promoterId: null, totalKobo: 100 };
  const snapshot = { quotes: [q], deliveries: { seller: 0 }, address: {}, cartLineIds: [], cartInputs: [] };
  db.prepare('INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('new-checkout', 'buyer', 'second-key', 'hash', JSON.stringify(snapshot), 100, 'ready', 'wallet', 'reference2', stamp, stamp);
  transaction(() => completeCheckout('new-checkout'));
  const line = db.prepare('SELECT l.snapshot_json FROM shared_order_lines l JOIN shared_orders o ON o.id=l.order_id WHERE o.checkout_id=?').get('new-checkout');
  const saved = JSON.parse(line.snapshot_json);
  assert.equal(saved.sellerTier, 1);
  assert.equal(saved.payoutHoldHours, 168);
  assert.equal(saved.returnDays, 14);
});

test('private checkout contact, manual admin WhatsApp links, and buyer Yes/No preserve payment protection', async () => {
  const { checkoutContact } = await import('../src/shared/delivery-contact.js');
  const { markDeliveredV2, respondToPickup, stopOrderWhatsApp } = await import('../src/shared/orders.js');
  const { prepareDeliveryMessage, listDeliveryFollowups, recordReceiptByCall, deliveryResponseView, requestDeliveryResponseCode, submitDeliveryResponse } = await import('../src/shared/delivery-followups.js');
  const { hash } = await import('../src/shared/core.js');
  const phone = '+2348012345678';
  assert.deepEqual(checkoutContact('buyer', phone, true), {phone,verifiedAt:null,whatsappOptIn:false});
  db.prepare('UPDATE users SET phone=?,phone_verified=1,phone_verified_at=? WHERE id=?').run(phone,stamp,'buyer');
  assert.equal(checkoutContact('buyer','+2348012345679',true).whatsappOptIn,false);
  const deliveryContact = checkoutContact('buyer','08012345678',true,'08098765432');
  assert.equal(deliveryContact.phone,phone);
  assert.equal(deliveryContact.alternatePhone,'+2348098765432');
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run('admin','Admin','admin@test.local','hash','admin',stamp,stamp);

  const makeDelivery = (suffix, optedIn=true) => {
    const checkoutId = 'receipt-checkout-' + suffix;
    const q = { input:{},productId:'drink',ownerId:'seller',product:{id:'drink',name:'Water'},quantity:1,kind:'physical',returnPolicyType:'standard',returnDays:14,sellerKobo:100,commissionKobo:0,platformKobo:0,promoterId:null,totalKobo:100 };
    const snapshot = { quotes:[q],deliveries:{seller:0},address:{name:'Buyer',phone,address:'Test address'},deliveryContact:{...deliveryContact,whatsappOptIn:optedIn},cartLineIds:[],cartInputs:[] };
    db.prepare('INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(checkoutId,'buyer','key-'+suffix,'hash',JSON.stringify(snapshot),100,'ready','wallet','ref-'+suffix,stamp,stamp);
    transaction(()=>completeCheckout(checkoutId));
    const order = db.prepare('SELECT id FROM shared_orders WHERE checkout_id=?').get(checkoutId).id;
    const pkg = orderView('seller',order).items[0].packages[0].id;
    updateDeliveryProgress('seller',order,pkg,{stage:'available'});
    updateDeliveryProgress('seller',order,pkg,{stage:'packed'});
    dispatchV2('seller',order,pkg,{method:'personal',expectedArrival:new Date(Date.now()+3600000).toISOString(),deliveryContact:{name:'External delivery contact',phone:'08099999999'}});
    updateDeliveryProgress('seller',order,pkg,{stage:'arrived',destination:'Buyer destination'});
    return { order,pkg };
  };

  const yes = makeDelivery('yes');
  assert.equal(orderView('buyer',yes.order).address.phone,phone);
  assert.equal(orderView('seller',yes.order).address.phone,undefined);
  assert.equal(orderView('buyer',yes.order).alternatePhone,'+2348098765432');
  assert.equal(orderView('seller',yes.order).alternatePhone,undefined);
  assert.equal(JSON.stringify(orderView('seller',yes.order)).includes(phone),false);
  assert.throws(()=>respondToPickup('buyer',yes.order,yes.pkg,{received:true}),{status:409});
  assert.throws(()=>prepareDeliveryMessage('seller',yes.pkg),{status:403});
  assert.throws(()=>listDeliveryFollowups('seller'),{status:403});
  assert.ok(listDeliveryFollowups('admin').some(row=>row.packageId===yes.pkg && row.phone===phone && row.whatsappAllowed));
  const arrival = prepareDeliveryMessage('admin',yes.pkg);
  assert.match(arrival.message,/arrived/);
  assert.match(arrival.message,/ID: drink/);
  assert.match(arrival.message,/08099999999/);
  assert.match(arrival.message,/Buyer destination/);
  assert.ok(arrival.whatsappUrl.startsWith('https://wa.me/2348012345678'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shared_delivery_response_links WHERE package_id=?').get(yes.pkg).n,0);
  markDeliveredV2('seller',yes.order,yes.pkg,{});
  assert.equal(orderView('buyer',yes.order).items[0].fulfilledAt,null);
  assert.throws(()=>respondToPickup('seller',yes.order,yes.pkg,{received:true}),{status:404});

  const prevFetch = globalThis.fetch;
  const envBackup = Object.fromEntries(['DELIVERY_RESPONSE_BASE_URL','TWILIO_ACCOUNT_SID','TWILIO_AUTH_TOKEN','TWILIO_VERIFY_SERVICE_SID'].map(k=>[k,process.env[k]]));
  Object.assign(process.env,{DELIVERY_RESPONSE_BASE_URL:'http://127.0.0.1:4000',TWILIO_ACCOUNT_SID:'AC'+'a'.repeat(32),TWILIO_AUTH_TOKEN:'test-only',TWILIO_VERIFY_SERVICE_SID:'VA'+'a'.repeat(32)});
  const verificationSid = 'VE'+'b'.repeat(32);
  globalThis.fetch = async (url,options) => {
    const body = options.body;
    if (String(url).endsWith('/Verifications')) {
      assert.equal(body.get('To'),phone);
      return new Response(JSON.stringify({sid:verificationSid,status:'pending'}),{status:200});
    }
    assert.ok(String(url).endsWith('/VerificationCheck'));
    assert.equal(body.get('VerificationSid'),verificationSid);
    return new Response(JSON.stringify({sid:verificationSid,status:body.get('Code')==='123456'?'approved':'pending'}),{status:200});
  };
  try {
    const message = prepareDeliveryMessage('admin',yes.pkg);
    const token = new URL(message.message.match(/http:\/\/[^ ]+/)[0]).searchParams.get('token');
    assert.ok(token);
    assert.equal(db.prepare('SELECT token_hash FROM shared_delivery_response_links WHERE package_id=?').get(yes.pkg).token_hash,hash(token));
    assert.equal(deliveryResponseView(token).codeSent,false);
    assert.equal(orderView('buyer',yes.order).items[0].fulfilledAt,null);
    await assert.rejects(()=>submitDeliveryResponse(token,{received:true,code:'123456'}),{status:409});
    await requestDeliveryResponseCode(token);
    await assert.rejects(()=>requestDeliveryResponseCode(token),{status:429});
    await assert.rejects(()=>submitDeliveryResponse(token,{received:true,code:'000000'}),{status:422});
    assert.equal(orderView('buyer',yes.order).items[0].fulfilledAt,null);
    await submitDeliveryResponse(token,{received:true,code:'123456'});
    assert.throws(()=>deliveryResponseView(token),{status:410});
    const line = orderView('buyer',yes.order).items[0];
    assert.ok(line.fulfilledAt);
    assert.equal(new Date(line.inspectionEndsAt)-new Date(line.fulfilledAt),168*3600000);
    assert.equal(line.returnDays,14);
    releaseEligible();
    assert.equal(orderView('buyer',yes.order).items[0].payoutReleased,false);
  } finally {
    globalThis.fetch = prevFetch;
    for(const [key,val] of Object.entries(envBackup)){if(val===undefined)delete process.env[key];else process.env[key]=val;}
  }

  const no = makeDelivery('no');
  markDeliveredV2('seller',no.order,no.pkg,{});
  respondToPickup('buyer',no.order,no.pkg,{received:false});
  const denied = orderView('buyer',no.order).items[0];
  assert.equal(denied.fulfilledAt,null);
  assert.ok(db.prepare("SELECT id FROM shared_issues WHERE line_id=? AND status='open'").get(denied.lineId));
  assert.throws(()=>respondToPickup('buyer',no.order,no.pkg,{received:true}),{status:409});
  assert.throws(()=>prepareDeliveryMessage('admin',no.pkg),{status:409});
  const unconsented = makeDelivery('no-consent',false);
  assert.throws(()=>prepareDeliveryMessage('admin',unconsented.pkg),{status:409});
  const revoked = makeDelivery('revoked');
  assert.throws(()=>stopOrderWhatsApp('seller',revoked.order),{status:404});
  stopOrderWhatsApp('buyer',revoked.order);
  assert.equal(orderView('buyer',revoked.order).whatsappOptIn,false);
  assert.throws(()=>prepareDeliveryMessage('admin',revoked.pkg),{status:409});
  const call = makeDelivery('call');
  markDeliveredV2('seller',call.order,call.pkg,{});
  assert.throws(()=>recordReceiptByCall('admin',call.pkg,{confirmed:true,note:'Buyer confirmed receipt in telephone call.'}),{status:409});
  db.prepare('UPDATE shared_packages SET delivery_claimed_at=? WHERE id=?').run(new Date(Date.now()-25*3600000).toISOString(),call.pkg);
  const { flagUnconfirmedDeliveries } = await import('../src/shared/orders.js');
  flagUnconfirmedDeliveries();
  assert.throws(()=>recordReceiptByCall('seller',call.pkg,{confirmed:true,note:'Buyer confirmed receipt in telephone call.'}),{status:403});
  recordReceiptByCall('admin',call.pkg,{confirmed:true,note:'Buyer confirmed full receipt on verified checkout telephone.'});
  assert.ok(orderView('buyer',call.order).items[0].fulfilledAt);
  assert.equal(orderView('buyer',call.order).items[0].payoutReleased,false);
  const { sendWhatsAppDeliveryJobs } = await import('../src/shared/whatsapp-delivery.js');
  const automaticKeys=['WHATSAPP_AUTO_DELIVERY_ENABLED','WHATSAPP_PHONE_NUMBER_ID','WHATSAPP_ACCESS_TOKEN','WHATSAPP_GRAPH_API_VERSION','WHATSAPP_ARRIVAL_TEMPLATE'];
  const automaticBackup=Object.fromEntries(automaticKeys.map(k=>[k,process.env[k]]));
  const originalFetch=globalThis.fetch;
  try{
    Object.assign(process.env,{WHATSAPP_AUTO_DELIVERY_ENABLED:'true',WHATSAPP_PHONE_NUMBER_ID:'12345',WHATSAPP_ACCESS_TOKEN:'test-only',WHATSAPP_GRAPH_API_VERSION:'v27.0',WHATSAPP_ARRIVAL_TEMPLATE:'gleenc_arrival'});
    const auto=makeDelivery('automatic');
    const optedOut=makeDelivery('auto-opt-out',false);
    const revokedBeforeSend=makeDelivery('auto-revoked');
    stopOrderWhatsApp('buyer',revokedBeforeSend.order);
    assert.equal(db.prepare('SELECT status FROM shared_whatsapp_delivery_jobs WHERE package_id=?').get(auto.pkg).status,'queued');
    assert.equal(db.prepare('SELECT status FROM shared_whatsapp_delivery_jobs WHERE package_id=?').get(optedOut.pkg),undefined);
    let sends=0;
    globalThis.fetch=async(url,options)=>{
      assert.equal(String(url),'https://graph.facebook.com/v27.0/12345/messages');
      const body=JSON.parse(options.body);
      assert.equal(body.to,phone.slice(1));
      assert.equal(body.template.components[0].parameters.length,8);
      assert.ok(body.template.components[0].parameters.some(p=>p.text==='08099999999'));
      sends++;
      return new Response(JSON.stringify({messages:[{id:'wamid.test'}]}),{status:200});
    };
    await sendWhatsAppDeliveryJobs();await sendWhatsAppDeliveryJobs();
    assert.equal(sends,1);
    assert.equal(db.prepare('SELECT status FROM shared_whatsapp_delivery_jobs WHERE package_id=?').get(revokedBeforeSend.pkg).status,'cancelled');
    assert.equal(db.prepare('SELECT status FROM shared_whatsapp_delivery_jobs WHERE package_id=?').get(auto.pkg).status,'accepted');
  }finally{globalThis.fetch=originalFetch;for(const [k,v] of Object.entries(automaticBackup)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
  for (const received of [true,false]) {
    const suffix = 'bulk-fallback-' + received;
    const quotes = ['drink','meal'].map(productId=>({input:{},productId,ownerId:'seller',product:{id:productId,name:productId},quantity:2,kind:'physical',returnPolicyType:'standard',returnDays:7,sellerKobo:200,commissionKobo:0,platformKobo:0,promoterId:null,totalKobo:200}));
    db.prepare('INSERT INTO shared_checkouts(id,buyer_id,idempotency_key,request_hash,snapshot_json,total_kobo,status,provider,reference,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(suffix,'buyer',suffix,'hash',JSON.stringify({quotes,deliveries:{seller:0},address:{},deliveryContact,cartLineIds:[],cartInputs:[]}),400,'ready','wallet',suffix,stamp,stamp);
    transaction(()=>completeCheckout(suffix));
    const order=db.prepare('SELECT id FROM shared_orders WHERE checkout_id=?').get(suffix).id;
    const view=orderView('seller',order), packages=view.items.flatMap(line=>line.packages);
    assert.ok(view.deliveryBundle.code);
    assert.equal(packages.every(p=>!p.code),true);
    for(const pkg of packages){
      updateDeliveryProgress('seller',order,pkg.id,{stage:'available'});
      updateDeliveryProgress('seller',order,pkg.id,{stage:'packed'});
      dispatchV2('seller',order,pkg.id,{method:'personal',expectedArrival:new Date(Date.now()+3600000).toISOString(),deliveryContact:{name:'External delivery contact',phone:'08099999999'}});
      updateDeliveryProgress('seller',order,pkg.id,{stage:'arrived',destination:'Buyer destination'});
    }
    const wrongCode=orderView('seller',yes.order).items[0].packages[0].code;
    assert.ok(wrongCode);
    assert.throws(()=>confirmOrderBundle('buyer',order,{code:wrongCode,confirmReceived:true}),{status:422});
    markDeliveredV2('seller',order,packages[0].id,{});
    assert.throws(()=>respondToPickup('buyer',order,packages[0].id,{received}),{status:409});
    markDeliveredV2('seller',order,packages[1].id,{});
    respondToPickup('buyer',order,packages[0].id,{received});
    assert.equal(orderView('buyer',order).items.every(l=>!!l.fulfilledAt===received),true);
    if(!received) assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shared_issues i JOIN shared_order_lines l ON l.id=i.line_id WHERE l.order_id=? AND i.status='open'").get(order).n,2);
  }
  const { assertListingTier } = await import('../src/shared/verification.js');
  assert.throws(()=>assertListingTier('seller',20_000_001),{status:403});
});


test('physical checkout, wallet and Paystack payment, QR and Yes/No work with no linked phone', async () => {
  const {beginCheckout,payFromWallet}=await import('../src/shared/checkout.js');
  const {markDeliveredV2,respondToPickup}=await import('../src/shared/orders.js');
  const {initializeCheckout,applyCharge}=await import('../src/shared/payments.js');
  const {listDeliveryFollowups,prepareDeliveryMessage}=await import('../src/shared/delivery-followups.js');
  const {saveAddress}=await import('../src/shared/account.js');
  const {env}=await import('../src/config/env.js');
  db.prepare("INSERT INTO products(id,store_id,name,slug,category,price_kobo,stock,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'active',?,?)").run('no-phone-product','store','Pickup product','pickup-product','General',1000,8,stamp,stamp);
  db.prepare("INSERT INTO shared_product_delivery_areas(product_id,country,state,city,delivery_fee_kobo,created_at) VALUES(?,?,?,?,?,?)").run('no-phone-product','Nigeria','Edo','Benin City',0,stamp);
  const address={name:'Other Buyer',address:'123 Test Street',city:'Benin City',state:'Edo',country:'Nigeria'};
  assert.equal(saveAddress('other',null,address).phone,'');
  assert.equal(db.prepare('SELECT phone_verified FROM users WHERE id=?').get('other').phone_verified,0);
  walletChange('other','available',10000,'optional-contact-test-credit');
  const common={items:[{productId:'no-phone-product',quantity:1}],address,method:'wallet'};
  const missing=beginCheckout('other',common,'no-phone-checkout');
  assert.equal(missing.status,'ready');
  assert.equal(payFromWallet('other',missing.id).status,'paid');
  const unverified=beginCheckout('other',{...common,address:{...address,phone:'08011111111'},alternatePhone:'08022222222',whatsappOptIn:true},'unverified-checkout');
  assert.equal(payFromWallet('other',unverified.id).status,'paid');
  const snapshot=JSON.parse(db.prepare('SELECT snapshot_json FROM shared_checkouts WHERE id=?').get(unverified.id).snapshot_json);
  assert.equal(snapshot.deliveryContact.verifiedAt,null);
  assert.equal(snapshot.deliveryContact.whatsappOptIn,false);
  // Paystack initialization must not require a phone. Mock the official provider,
  // then reconcile the matching successful charge.
  const external=beginCheckout('other',{...common,address:{...address,phone:''},method:'paystack'},'no-phone-paystack');
  const old={paymentProvider:env.paymentProvider,paystackSecretKey:env.paystackSecretKey};
  const originalFetch=globalThis.fetch;
  try {
    Object.assign(env,{paymentProvider:'paystack',paystackSecretKey:'sk_test_mock'});
    globalThis.fetch=async(url,options)=>{
      assert.match(String(url),/transaction\/initialize$/);
      const body=JSON.parse(options.body);
      assert.equal(body.email,'other@test.local');
      assert.equal(body.phone,undefined);
      return new Response(JSON.stringify({status:true,data:{reference:body.reference,authorization_url:'https://checkout.paystack.com/test'}}),{status:200});
    };
    assert.equal((await initializeCheckout('other',external.id)).status,'pending');
    const pay=db.prepare('SELECT * FROM shared_checkouts WHERE id=?').get(external.id);
    assert.equal(applyCharge({reference:pay.reference,status:'success',currency:'NGN',domain:'test',amount:pay.total_kobo}),true);
    assert.equal(db.prepare('SELECT status FROM shared_checkouts WHERE id=?').get(external.id).status,'paid');
  }finally{Object.assign(env,old);globalThis.fetch=originalFetch;}
  for(const [c,method] of [[missing,'qr'],[unverified,'yes-no'],[external,'qr']]){
    const order=db.prepare('SELECT id FROM shared_orders WHERE checkout_id=?').get(c.id).id;
    const pkg=orderView('seller',order).items[0].packages[0];
    assert.equal(orderView('seller',order).address.phone,undefined);
    assert.equal(orderView('seller',order).alternatePhone,undefined);
    updateDeliveryProgress('seller',order,pkg.id,{stage:'available'});
    updateDeliveryProgress('seller',order,pkg.id,{stage:'packed'});
    dispatchV2('seller',order,pkg.id,{method:'personal',expectedArrival:new Date(Date.now()+3600000).toISOString(),deliveryContact:{name:'External delivery contact',phone:'08099999999'}});
    updateDeliveryProgress('seller',order,pkg.id,{stage:'arrived',destination:'Buyer destination'});
    assert.ok(db.prepare("SELECT id FROM shared_notifications WHERE user_id='other' AND kind='delivery'").get());
    const admin=listDeliveryFollowups('admin').find(item=>item.packageId===pkg.id);
    assert.ok(admin);
    assert.equal(admin.phoneVerified,false);
    assert.equal(admin.whatsappAllowed,false);
    assert.equal(admin.phone,c===unverified?'+2348011111111':null);
    assert.equal(admin.alternatePhone,c===unverified?'+2348022222222':null);
    assert.throws(()=>prepareDeliveryMessage('admin',pkg.id),{status:409});
    if(method==='qr'){
      assert.throws(()=>confirmV2('buyer',order,pkg.id,{code:pkg.code,confirmReceived:true}),{status:404});
      confirmV2('other',order,pkg.id,{code:pkg.code,confirmReceived:true});
    }else{
      markDeliveredV2('seller',order,pkg.id,{});
      assert.throws(()=>respondToPickup('seller',order,pkg.id,{received:true}),{status:404});
      respondToPickup('other',order,pkg.id,{received:true});
    }
    const line=orderView('other',order).items[0];
    assert.ok(line.fulfilledAt);
    assert.equal(Date.parse(line.inspectionEndsAt)-Date.parse(line.fulfilledAt),168*3600000);
  }
});
