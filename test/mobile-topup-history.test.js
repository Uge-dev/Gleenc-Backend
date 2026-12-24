import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-topup-history-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(tmp,'data.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(tmp,'private'),JWT_SECRET:'test-only-topup-history-secret-12345678901234567890',PAYMENT_PROVIDER:'paystack',PAYSTACK_SECRET_KEY:'sk_test_mock_not_real',PAYSTACK_MODE:'test',FRONTEND_URL:'http://localhost:5173',AUTO_VERIFY_AUTH:'true'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {now}=await import('../src/shared/core.js');
const {paymentReference}=await import('../src/shared/paystack-reference.js');
const {listTopups,verifyTopup}=await import('../src/shared/payments.js');
const owner='history-buyer',other='history-other';
for(const account of [owner,other]) db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(account,account,account+'@example.test','not-a-real-login','buyer',now(),now());
function attempt(id,account,status,createdAt){const ref=paymentReference('TOP');db.prepare("INSERT INTO shared_topups(id,user_id,amount_kobo,reference,idempotency_key,status,authorization_url,created_at) VALUES(?,?,?,?,?,?,?,?)").run(id,account,10000,ref,id+'-key',status,'https://checkout.paystack.com/private-url',createdAt);return ref;}
const prior=attempt('old-failed',owner,'failed','2026-01-01T00:00:00.000Z');
const pending=attempt('new-pending',owner,'pending','2026-01-02T00:00:00.000Z');
attempt('other-attempt',other,'pending','2026-01-03T00:00:00.000Z');
test('funding history is private, stable, paginated and excludes authorization URLs and request keys',()=>{
  const rows=listTopups(owner);assert.deepEqual(rows.map(v=>v.id),['new-pending','old-failed']);
  assert.deepEqual(Object.keys(rows[0]).sort(),['amountKobo','createdAt','id','reference','status']);
  assert.equal(rows[0].reference,pending);assert.equal(rows[1].reference,prior);
  assert.deepEqual(listTopups(owner,{limit:'1',offset:'1'}).map(v=>v.id),['old-failed']);
  assert.deepEqual(listTopups(other).map(v=>v.id),['other-attempt']);
  assert.throws(()=>listTopups(''),/Sign in/);assert.throws(()=>listTopups(owner,{limit:101}));
});
test('history recovery verifies an existing reference, cannot access another account or duplicate credit',async()=>{
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async(url)=>{calls++;assert.ok(String(url).endsWith('/transaction/verify/'+pending));return new Response(JSON.stringify({status:true,data:{reference:pending,status:'success',currency:'NGN',amount:10000,domain:'test'}}));};
  try{
    await assert.rejects(verifyTopup(other,'new-pending'),/Top-up not found/);assert.equal(calls,0);
    assert.equal((await verifyTopup(owner,'new-pending')).status,'paid');assert.equal(calls,1);
    globalThis.fetch=async()=>{throw new Error('provider offline');};
    assert.equal((await verifyTopup(owner,'new-pending')).status,'paid');
    assert.equal(Number(db.prepare('SELECT available_kobo FROM shared_wallet_accounts WHERE user_id=?').get(owner).available_kobo),10000);
    assert.equal(listTopups(owner)[0].status,'paid');
  }finally{globalThis.fetch=original;}
});
