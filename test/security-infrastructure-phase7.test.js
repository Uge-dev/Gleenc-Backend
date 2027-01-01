import test from 'node:test';
import assert from 'node:assert/strict';
import { proxyTrust, productionDatabaseSecurity, assertProductionSecurity, productionPostgresUrl } from '../src/config/infrastructure-security.js';
import { browserOriginGuard } from '../src/middleware/browser-origin.js';
import { deploymentReadiness } from '../src/scripts/production-check.js';

test('proxy trust is bounded and direct development is not proxy-trusting', () => {
  assert.equal(proxyTrust({NODE_ENV:'development'}),false);
  assert.equal(proxyTrust({NODE_ENV:'production'}),false);
  assert.equal(proxyTrust({RENDER:'true'}),1);
  assert.equal(proxyTrust({NODE_ENV:'test'}),1);
  assert.equal(proxyTrust({RENDER:'true',TRUST_PROXY_HOPS:'0'}),false);
  assert.throws(()=>proxyTrust({TRUST_PROXY_HOPS:'true'}));
  assert.throws(()=>proxyTrust({TRUST_PROXY_HOPS:'2'}));
});

const production = { NODE_ENV:'production', DATABASE_PROVIDER:'postgres', DATABASE_URL:'postgresql://example:example@db.example.invalid/ledger?sslmode=verify-full', JWT_SECRET:'x'.repeat(64) };
test('production PostgreSQL rejects TLS downgrade, duplicate modes, and override parameters', () => {
  assert.doesNotThrow(()=>productionDatabaseSecurity(production));
  for (const suffix of ['sslmode=disable','sslmode=prefer','sslmode=no-verify','sslmode=verify-full&sslmode=disable','sslmode=verify-full&ssl=false','sslmode=verify-full&uselibpqcompat=true','SSLMode=disable','sslmode=verify-full&sslrootcert=file']) {
    assert.throws(()=>productionDatabaseSecurity({...production,DATABASE_URL:'postgresql://example:example@db.example.invalid/ledger?'+suffix}));
  }
  for (const override of [{NODE_TLS_REJECT_UNAUTHORIZED:'0'},{PGSSL_REJECT_UNAUTHORIZED:'false'},{PGSSLMODE:'disable'}])
    assert.throws(()=>productionDatabaseSecurity({...production,...override}));
  assert.doesNotThrow(()=>productionDatabaseSecurity({...production,NODE_ENV:'test',DATABASE_URL:'postgresql://localhost/test?sslmode=disable'}));
});
test('production worker forces verify-full without interpreting password text as a TLS option', () => {
  const url = new URL(productionPostgresUrl('postgresql://example:sslmode%3Ddisable@db.example.invalid/ledger?sslmode=require', production));
  assert.equal(url.searchParams.get('sslmode'),'verify-full');
  assert.equal(decodeURIComponent(url.password),'sslmode=disable');
  assert.throws(()=>productionPostgresUrl('postgresql://example:example@db.example.invalid/ledger?sslmode=disable',production));
});
test('production blocks weak signing secrets and automatic email verification', () => {
  assert.throws(()=>assertProductionSecurity({...production,JWT_SECRET:'short'}));
  assert.throws(()=>assertProductionSecurity({...production,AUTO_VERIFY_AUTH:'YES'}));
  assert.doesNotThrow(()=>assertProductionSecurity(production));
});
const user = 'https://beta.gleenc.com', staff = 'https://api.gleenc.com';
const guard = browserOriginGuard({enabled:true,allowedOrigins:new Set([user,staff]),userOrigins:new Set([user]),sessionCookieName:'test_session'});
function call({method='POST',route='/api/orders',origin,auth={user_id:'test'},mobileAuth=false,body={},cookies={}}={}) {
  let called = false;
  guard({method,originalUrl:route,auth,mobileAuth,body,cookies,get:name=>name==='Origin'?origin:undefined},{},()=>{called=true;});
  assert.equal(called,true);
}
test('cookie mutations require an exact trusted origin; reads and mobile Bearer writes remain available', () => {
  for (const origin of [undefined,'null','https://beta.gleenc.com.attacker.invalid',user+'/','http://beta.gleenc.com'])
    assert.throws(()=>call({origin}),{status:403});
  call({origin:user}); call({origin:staff});
  call({method:'GET'}); call({mobileAuth:true});
  call({auth:null,route:'/api/webhooks/paystack'});
});
test('browser session issuance is protected but native v2 login is unaffected', () => {
  for (const route of ['/api/auth/login','/api/auth/register','/API/AUTH/LOGIN/','/api/v2/auth/login','/api/v2/auth/register','/api/v2/auth/identity']) {
    assert.throws(()=>call({route,auth:null,body:{client:'web'}}),{status:403});
    assert.throws(()=>call({route,auth:null,origin:staff,body:{client:'web'}}),{status:403});
    call({route,auth:null,origin:user,body:{client:'web'}});
  }
  call({route:'/api/v2/auth/login',auth:null,body:{client:'mobile'}});
  assert.throws(()=>call({route:'/api/auth/logout',auth:null,cookies:{test_session:'test'}}),{status:403});
});
test('readiness is explicit, verifies beta database and disallows beta controls in live mode', () => {
  const beta={...production, DATABASE_URL:'postgresql://example:example@db.example.invalid/gleenc_mobile_beta_20261222?sslmode=verify-full', FRONTEND_URL:user,CORS_ORIGINS:user, STORAGE_PROVIDER:'cloudinary', CLOUDINARY_CLOUD_NAME:'example',CLOUDINARY_API_KEY:'example',CLOUDINARY_API_SECRET:'example',SHARED_MEDIA_ENCRYPTION_KEY:'a'.repeat(64),PAYMENT_PROVIDER:'paystack',PAYSTACK_MODE:'test',PAYSTACK_SECRET_KEY:'sk_test_'+'example',ALLOW_PAYSTACK_TEST_KEYS_IN_PRODUCTION:'true',PAYSTACK_CALLBACK_URL:user+'/payment/callback',MOBILE_PAYMENT_RETURN_ORIGIN:staff,ADMIN_OPERATIONS_ORIGIN:staff,MEDIA_SECURITY_MODE:'beta',BREVO_API_KEY:'example',EMAIL_FROM:'test@example.invalid',ADMIN_MFA_TOTP_SECRETS:JSON.stringify({'test@example.invalid':'A'.repeat(32)})};
  assert.deepEqual(deploymentReadiness(beta,'beta').errors,[]);
  assert.ok(deploymentReadiness(beta,'live').errors.length>=3);
  assert.ok(deploymentReadiness(beta).errors.length);
  const live={...beta,DATABASE_URL:production.DATABASE_URL,PAYSTACK_MODE:'live',PAYSTACK_SECRET_KEY:'sk_live_'+'example',ALLOW_PAYSTACK_TEST_KEYS_IN_PRODUCTION:'false',MEDIA_SECURITY_MODE:'strict',CLAMAV_HOST:'scanner.internal'};
  assert.deepEqual(deploymentReadiness(live,'live').errors,[]);
  assert.ok(deploymentReadiness({...live,SHARED_MEDIA_ENCRYPTION_KEY:''},'live').errors.length);
});
