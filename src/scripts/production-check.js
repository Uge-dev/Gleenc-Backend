import 'dotenv/config';
import { assertProductionSecurity } from '../config/infrastructure-security.js';
import { pathToFileURL } from 'node:url';

const canonicalFrontend = 'https://beta.gleenc.com';
const betaDatabase = 'gleenc_mobile_beta_20261222';
const enabled = value => ['true','1','yes','on'].includes(String(value || '').toLowerCase());
const httpsOrigin = value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
};
const normalize = value => String(value || '').trim().replace(/\/+$/, '');

export function deploymentReadiness(config, mode) {
  const errors = [], warnings = [];
  const requireValue = name => { if (!config[name]?.trim()) errors.push(name + ' is required.'); };
  if (!['beta','live'].includes(mode)) return {errors:['Specify --beta or --live explicitly.'],warnings};
  if (config.NODE_ENV !== 'production') errors.push('NODE_ENV must be production on Render.');
  try { assertProductionSecurity(config); } catch (error) { errors.push(error.message); }
  if (normalize(config.FRONTEND_URL) !== canonicalFrontend) errors.push('FRONTEND_URL must be the configured canonical HTTPS web origin.');
  const origins = ['CORS_ORIGINS','FRONTEND_URLS'].flatMap(name => String(config[name] || '').split(',')).map(normalize).filter(Boolean);
  if (origins.some(origin => origin !== canonicalFrontend)) errors.push('Remove unapproved production CORS origins.');
  if (String(config.JWT_SECRET || '').length < 48) warnings.push('Use a persistent randomly generated JWT_SECRET of at least 48 characters; rotating it signs out existing sessions.');
  if (config.DATABASE_PROVIDER !== 'postgres') errors.push('DATABASE_PROVIDER must be postgres.');
  try {
    const url = new URL(config.DATABASE_URL);
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!url.hostname || ['localhost','127.0.0.1','[::1]'].includes(url.hostname)) errors.push('DATABASE_URL must point to the hosted database.');
    if (mode === 'beta' && database !== betaDatabase) errors.push('The funded beta deployment must use the isolated mobile beta database.');
    if (mode === 'live' && database === betaDatabase) errors.push('Never use the synthetic-credit beta database for live payments.');
    if (url.searchParams.get('sslmode') !== 'verify-full') warnings.push('Prefer sslmode=verify-full; runtime enforces certificate verification.');
  } catch { errors.push('DATABASE_URL must be a valid hosted PostgreSQL URL.'); }
  if (config.STORAGE_PROVIDER !== 'cloudinary') errors.push('STORAGE_PROVIDER must be cloudinary.');
  for (const name of ['CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET']) requireValue(name);
  if (!/^[0-9a-f]{64}$/i.test(config.SHARED_MEDIA_ENCRYPTION_KEY || '')) errors.push('SHARED_MEDIA_ENCRYPTION_KEY must be the existing persistent 32-byte hex key. Do not regenerate it for migrated media.');
  if (config.PAYMENT_PROVIDER !== 'paystack' || config.PAYSTACK_MODE !== (mode === 'beta' ? 'test' : 'live') ||
      !String(config.PAYSTACK_SECRET_KEY || '').startsWith(mode === 'beta' ? 'sk_test_' : 'sk_live_'))
    errors.push('Paystack provider, mode and secret key type must match the deployment mode.');
  if (mode === 'beta' && !enabled(config.ALLOW_PAYSTACK_TEST_KEYS_IN_PRODUCTION)) errors.push('Explicitly allow test keys for the hosted beta.');
  if (mode === 'live' && enabled(config.ALLOW_PAYSTACK_TEST_KEYS_IN_PRODUCTION)) errors.push('Disable test payment permission for live deployment.');
  if (config.PAYSTACK_BASE_URL && normalize(config.PAYSTACK_BASE_URL) !== 'https://api.paystack.co') errors.push('Use the official Paystack API origin.');
  if (normalize(config.PAYSTACK_CALLBACK_URL) !== canonicalFrontend + '/payment/callback') errors.push('PAYSTACK_CALLBACK_URL must match the configured web payment callback.');
  for (const name of ['MOBILE_PAYMENT_RETURN_ORIGIN','ADMIN_OPERATIONS_ORIGIN']) {
    if (!httpsOrigin(config[name] || config.RENDER_EXTERNAL_URL || '')) errors.push(name + ' must be a valid HTTPS origin (or use RENDER_EXTERNAL_URL).');
  }
  if (!config.CLAMAV_HOST) {
    if (mode === 'beta' && config.MEDIA_SECURITY_MODE === 'beta') warnings.push('Restricted beta media mode has no full malware scanner. Not ready for public live uploads.');
    else errors.push('Configure a reachable CLAMAV_HOST before unrestricted uploads.');
  }
  if (mode === 'live' && config.MEDIA_SECURITY_MODE === 'beta') errors.push('Disable limited beta media mode before going live.');
  if (!(config.BREVO_API_KEY || (config.SMTP_HOST && config.SMTP_USER && config.SMTP_PASS)) ||
      !(config.EMAIL_FROM || config.SMTP_FROM_EMAIL)) errors.push('Configure a real email provider and sender.');
  try {
    const mfa = JSON.parse(config.ADMIN_MFA_TOTP_SECRETS || '{}');
    if (!mfa || Array.isArray(mfa) || !Object.keys(mfa).length || Object.values(mfa).some(v => typeof v !== 'string' || !/^[A-Z2-7]{32}$/.test(v)) || new Set(Object.values(mfa)).size !== Object.keys(mfa).length || Object.keys(mfa).some(key => key !== key.toLowerCase() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key))) errors.push('Configure staff authenticator secrets.');
  } catch { errors.push('ADMIN_MFA_TOTP_SECRETS must be a valid staff mapping.'); }
  warnings.push('Confirm actual ingress/proxy behavior, DB role privileges, backup restore, provider delivery, and MFA enrollment in staging. This check never connects to any service.');
  return {errors,warnings};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv.length === 3 ? {'--beta':'beta','--live':'live'}[process.argv[2]] : undefined;
  const {errors,warnings} = deploymentReadiness(process.env, mode);
  warnings.forEach(message => console.warn('WARNING: ' + message));
  errors.forEach(message => console.error('FAIL: ' + message));
  if (errors.length) process.exitCode = 1;
  else console.log('CONFIGURATION CHECK PASSED — no provider or database connection was tested.');
}
