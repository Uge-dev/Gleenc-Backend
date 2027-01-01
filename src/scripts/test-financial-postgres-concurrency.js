// Optional real, two-process PostgreSQL test. Requires a NEW EMPTY local
// database; never connects to Neon, Render, or a non-loopback host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
const raw=process.env.GLEENC_FINANCE_CONCURRENCY_DATABASE_URL;
let url;
try{url=new URL(raw);}catch{throw Error('Set GLEENC_FINANCE_CONCURRENCY_DATABASE_URL to a disposable loopback PostgreSQL database.');}
const dbName=decodeURIComponent(url.pathname.slice(1));
if(!['postgresql:','postgres:'].includes(url.protocol)||!['localhost','127.0.0.1','[::1]'].includes(url.hostname)||!/^gleenc_finance_concurrency_[a-z0-9_]+$/.test(dbName)||url.hash||[...url.searchParams.keys()].some(k=>k!=='sslmode')||(url.searchParams.has('sslmode')&&url.searchParams.get('sslmode')!=='disable'))
  throw Error('Refusing connection: use a NEW EMPTY local database named gleenc_finance_concurrency_<suffix>, without custom connection options.');
url.searchParams.set('sslmode','disable');
const worker=process.argv[2]==='--worker';
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-real-pg-finance-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'postgres',DATABASE_URL:url.toString(),DATABASE_PATH:path.join(scratch,'unused.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(scratch,'private'),JWT_SECRET:'finance-concurrency-fixture-secret-not-for-deployment',PAYMENT_PROVIDER:'paystack',PAYSTACK_MODE:'test',PAYSTACK_SECRET_KEY:'sk_test_concurrency_fixture',PAYSTACK_BASE_URL:'https://api.paystack.co',FRONTEND_URL:'http://localhost:5173'});
const client=new pg.Client({connectionString:url.toString(),ssl:false});
try{
  await client.connect();
  const identity=await client.query('SELECT current_database() AS db');
  assert.equal(identity.rows[0].db,dbName);
  if(!worker){
    const count=await client.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='public'");
    if(Number(count.rows[0].n)!==0)throw Error('Refusing non-empty database. Create a new disposable local database.');
  }else{
    const marker=await client.query("SELECT 1 FROM shared_ledger WHERE event_key='finance-concurrency-fixture-credit'");
    if(marker.rowCount!==1)throw Error('Missing isolated test fixture.');
  }
}finally{await client.end();}
let calls=0;
// No external network request can occur in the test.
globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({status:true,data:{status:'pending'}}));};
await import('../app.js');
const {db}=await import('../db/database.js');
const {now}=await import('../shared/core.js');
const {walletChange}=await import('../shared/checkout.js');
const {requestWithdrawal}=await import('../shared/payments.js');
try{
  if(worker){
    const key=process.argv[3];
    let status;
    try{await requestWithdrawal('finance-concurrency-buyer',10000,key);status='reserved';}
    catch(error){if(error.status!==409)throw error;status='blocked';}
    console.log('FINANCE_RESULT '+JSON.stringify({status,calls}));
  }else{
    db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run('finance-concurrency-buyer','Finance fixture','finance-concurrency@example.invalid','fixture-not-a-login','buyer',now(),now());
    db.prepare("INSERT INTO commerce_payout_recipients(user_id,recipient_code,account_name,bank_code,account_last4,updated_at) VALUES(?,?,?,?,?,?)").run('finance-concurrency-buyer','RCP_fixture','Finance fixture','001','0000',now());
    walletChange('finance-concurrency-buyer','available',10000,'finance-concurrency-fixture-credit');
    const run=key=>new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--worker',key],{env:process.env,stdio:['ignore','pipe','pipe']});
      let output='';child.stdout.on('data',chunk=>output+=String(chunk));
      child.stderr.on('data',()=>{}); // don't log connection information
      child.on('error',reject);
      child.on('exit',code=>{
        const result=output.split('\n').find(line=>line.startsWith('FINANCE_RESULT '));
        if(code!==0||!result)return reject(Error('Isolated concurrency worker failed.'));
        resolve(JSON.parse(result.slice('FINANCE_RESULT '.length)));
      });
    });
    const results=await Promise.all([run('finance-race-first'),run('finance-race-second')]);
    assert.equal(results.filter(r=>r.status==='reserved').length,1);
    assert.equal(results.filter(r=>r.status==='blocked').length,1);
    assert.equal(results.reduce((sum,r)=>sum+r.calls,0),1);
    assert.equal(Number(db.prepare("SELECT available_kobo FROM shared_wallet_accounts WHERE user_id='finance-concurrency-buyer'").get().available_kobo),0);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM shared_transfers WHERE user_id='finance-concurrency-buyer'").get().count),1);
    console.log('REAL POSTGRES CONCURRENCY PASSED — one debit, one transfer submission, no overspend. Disposable database retained for inspection; no real payments.');
  }
}finally{await db.close();fs.rmSync(scratch,{recursive:true,force:true});}
