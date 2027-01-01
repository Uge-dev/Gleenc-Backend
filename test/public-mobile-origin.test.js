import test from 'node:test';
import assert from 'node:assert/strict';
import { mobilePublicOrigin, compatibleBrowserOrigins } from '../src/shared/public-mobile-origin.js';
import { androidAssociation, iosAssociation } from '../src/routes/app-link-association.routes.js';
test('legacy Render alias normalizes, canonical host stays, and production refuses another host', () => {
  const previous = {...process.env};
  try {
    process.env.NODE_ENV='production'; process.env.RENDER_EXTERNAL_URL='https://gleank.onrender.com'; delete process.env.SHARE_PUBLIC_ORIGIN;
    assert.equal(mobilePublicOrigin('SHARE_PUBLIC_ORIGIN'),'https://api.gleenc.com');
    process.env.SHARE_PUBLIC_ORIGIN='https://api.gleenc.com'; assert.equal(mobilePublicOrigin('SHARE_PUBLIC_ORIGIN'),'https://api.gleenc.com');
    process.env.SHARE_PUBLIC_ORIGIN='https://api.gleencit.com'; assert.equal(mobilePublicOrigin('SHARE_PUBLIC_ORIGIN'),'https://api.gleencit.com');
    for (const setting of ['MOBILE_PAYMENT_RETURN_ORIGIN','AUTH_LINK_ORIGIN']) {process.env[setting]='https://api.gleencit.com';assert.equal(mobilePublicOrigin(setting),'https://api.gleencit.com');}
    for (const value of ['https://api.gleencit.com.evil.test','https://api.gleencit.com@evil.test','https://api.gleencit.com/extra','https://evil.test','https://api.gleenc.com/extra','https://user@api.gleenc.com','http://api.gleenc.com']) {process.env.SHARE_PUBLIC_ORIGIN=value; assert.equal(mobilePublicOrigin('SHARE_PUBLIC_ORIGIN'),null);}
    process.env.NODE_ENV='test'; process.env.AUTH_LINK_ORIGIN='http://localhost:4000'; assert.equal(mobilePublicOrigin('AUTH_LINK_ORIGIN',{allowLocal:true}),'http://localhost:4000');
  } finally { for(const key of Object.keys(process.env)) if(!(key in previous)) delete process.env[key]; Object.assign(process.env,previous); }
});
test('browser forms preserve only exact owned origins during domain migration',()=>{
  const allowed=compatibleBrowserOrigins('https://api.gleencit.com');
  assert.ok(allowed.includes('https://api.gleenc.com'));
  assert.ok(allowed.includes('https://api.gleencit.com'));
  assert.ok(!allowed.includes('https://api.gleencit.com.evil.test'));
  assert.deepEqual(compatibleBrowserOrigins(null),[]);
  assert.deepEqual(compatibleBrowserOrigins('https://other.example.test'),['https://other.example.test']);
});
test('association documents only identify the real standalone app when explicitly configured', () => {
  assert.equal(androidAssociation(''),null); assert.equal(androidAssociation('fake-fingerprint'),null); assert.equal(iosAssociation(''),null);
  const fingerprint=Array(32).fill('ab').join(':');
  assert.equal(androidAssociation(fingerprint)[0].target.package_name,'com.gleenc.app');
  assert.deepEqual(androidAssociation(fingerprint)[0].target.sha256_cert_fingerprints,[fingerprint.toUpperCase()]);
  assert.deepEqual(iosAssociation('ABC123DEF4').applinks.details,[{appID:'ABC123DEF4.com.gleenc.app',paths:['/share/social/*','/share/product/*','/share/profile/*']}]);
});
