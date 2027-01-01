import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gleenc-phase6-test-"));
Object.assign(process.env, {
  NODE_ENV:'test', DATABASE_PROVIDER:'sqlite', DATABASE_PATH:path.join(directory,"test.sqlite"),
  UPLOADS_PATH:path.join(directory,"uploads"), SHARED_PRIVATE_STORAGE_PATH:path.join(directory,"private"),
  STORAGE_PROVIDER:'local', PAYMENT_PROVIDER:'local', AUTO_VERIFY_AUTH:'true',
  JWT_SECRET:'phase6-local-test-only-and-never-a-real-secret-0123456789',
});
const { db } = await import("../src/db/database.js");
const { SecurityRateLimitStore, migrateSecurityRateLimits, pruneSecurityRateLimits } =
  await import("../src/lib/security-rate-limit-store.js");
const { operationalErrorRecord } = await import("../src/lib/operational-log.js");
const { persistentRateLimit } = await import("../src/middleware/persistent-rate-limit.js");
const { errorHandler } = await import("../src/middleware/error-handler.js");
const { HttpError } = await import("../src/lib/http-error.js");

migrateSecurityRateLimits(db);
const secret = "ephemeral-phase6-test-key";
let clock = 1_700_000_000_000;
function store(scope, database = db) {
  const instance = new SecurityRateLimitStore({ scope, database, secret, clock:()=>clock });
  instance.init({ windowMs:1000 });
  return instance;
}
test("atomic counters persist across limiter instances, isolate scopes and reset exactly at expiry", () => {
  const a=store("login"), b=store("login"), other=store("register");
  const ip="192.0.2.42";
  assert.equal(a.increment(ip).totalHits,1);
  const next=b.increment(ip);assert.equal(next.totalHits,2);assert.equal(next.resetTime.getTime(),clock+1000);
  assert.equal(other.increment(ip).totalHits,1);
  assert.equal(a.increment("192.0.2.43").totalHits,1);
  const rows=db.prepare("SELECT key_hash,scope,hit_count,reset_at_ms FROM security_rate_limits").all();
  assert.equal(rows.length,3);
  assert(rows.every(row=>/^[a-f0-9]{64}$/.test(row.key_hash)));
  assert(!JSON.stringify(rows).includes(ip));
  clock+=999;assert.equal(b.increment(ip).totalHits,3);
  clock+=1;assert.equal(a.increment(ip).totalHits,1);
  assert.equal(a.get(ip).resetTime.getTime(),clock+1000);
  a.resetKey(ip);assert.equal(a.get(ip),undefined);
  assert.equal(pruneSecurityRateLimits(db,clock,1),1);
  assert.equal(pruneSecurityRateLimits(db,clock,1),1);
  assert.equal(pruneSecurityRateLimits(db,clock,1),0);
});
test("expiry cleanup is bounded and never deletes renewed or active counters", () => {
  const a=store("cleanup");
  a.increment("expired");a.increment("also-expired");
  clock+=1000;a.increment("renewed");a.increment("expired");
  assert.equal(pruneSecurityRateLimits(db,clock,1),1);
  assert.equal(a.get("renewed").totalHits,1);
  assert.equal(a.get("expired").totalHits,1);
  assert.equal(pruneSecurityRateLimits(db,clock,1),0);
  assert.throws(()=>pruneSecurityRateLimits(db,clock,0));
});
test("security middleware refuses configurations that can bypass failed or successful request counting",()=>{
  assert.throws(()=>persistentRateLimit("no-bypass", {windowMs:1000,limit:2,passOnStoreError:true}));
  assert.throws(()=>persistentRateLimit("no-bypass", {windowMs:1000,limit:2,skipFailedRequests:true}));
  assert.throws(()=>persistentRateLimit("no-bypass", {windowMs:1000,limit:2,skipSuccessfulRequests:true}));
});
test("the actual Express middleware returns 429 and Retry-After across limiter instances", async()=>{
  const options={windowMs:60_000,limit:2,legacyHeaders:true,standardHeaders:false,
    keyGenerator:()=> "synthetic-middleware-client",handler:(_req,res)=>{res.finish(429);}};
  const first=persistentRateLimit("middleware-test",options);
  const second=persistentRateLimit("middleware-test",options);
  const invoke=middleware=>new Promise((resolve,reject)=>{
    const headers={};
    const req={headers:{},ip:"192.0.2.44",app:{get:()=>false},socket:{remoteAddress:"192.0.2.44"}};
    const res={headersSent:false,setHeader:(name,value)=>{headers[name.toLowerCase()]=value},
      finish:status=>resolve({status,headers})};
    middleware(req,res,error=>error?reject(error):res.finish(200));
  });
  assert.equal((await invoke(first)).status,200);
  assert.equal((await invoke(second)).status,200);
  const rejected=await invoke(first);
  assert.equal(rejected.status,429);
  assert(Number(rejected.headers["retry-after"])>0);
});
test("counter store failures fail closed with a generic service-unavailable error", () => {
  const bad=store("fail-closed",{prepare(){throw new Error("postgresql://secret:password@example.test/private");}});
  assert.throws(()=>bad.increment("192.0.2.44"), error=>error.status===503 && !error.message.includes("password"));
});
test("structured operational logs exclude raw errors, PII, headers, tokens and arbitrary codes", () => {
  const secret="sk_test_do_not_log";
  const e=new Error("provider returned "+secret);e.code="23505";e.details={email:"private@example.test",key:secret};
  const record=operationalErrorRecord("http-request-failed",e,{status:503,requestId:"7e3fbef0-12c4-4f44-a6c1-5bc2e8e132c1"});
  assert.deepEqual(record,{event:"http-request-failed",category:"technical",status:503,requestId:"7e3fbef0-12c4-4f44-a6c1-5bc2e8e132c1",code:"23505"});
  assert(!JSON.stringify(record).includes(secret));
  e.code=secret;assert(!JSON.stringify(operationalErrorRecord("http-request-failed",e,{requestId:secret})).includes(secret));
});
test("HTTP 5xx responses do not return technical details; controlled 4xx details remain available",()=>{
  const makeRes=()=>({status(n){this.statusCode=n;return this},json(body){this.body=body;return this}});
  const previous=console.error;const logs=[];console.error=(...args)=>logs.push(args);
  try {
    const req={files:[],requestId:"7e3fbef0-12c4-4f44-a6c1-5bc2e8e132c1",originalUrl:"/api/v2/test?token=secret"};
    const bad=new HttpError(500,"database password=secret",{key:"secret"});bad.code="secret";
    const res=makeRes();errorHandler(bad,req,res,()=>{});
    assert.equal(res.statusCode,500);assert.equal(res.body.code,"SERVER_ERROR");
    assert(!JSON.stringify(res.body).includes("secret"));assert(!JSON.stringify(logs).includes("secret"));
    const safe=makeRes();errorHandler(new HttpError(422,"Select a valid area.",{field:"state"}),req,safe,()=>{});
    assert.deepEqual(safe.body.error.details,{field:"state"});
  } finally {console.error=previous;}
});
test.after(()=>{if(process.env.DATABASE_PROVIDER==="sqlite") db.close();fs.rmSync(directory,{recursive:true,force:true});});
