export const BETA_DATABASE = 'gleenc_mobile_beta_20261222';
export const BETA_CREDIT_PREFIX = 'mobile-beta-test-credit-v1:';
export const BETA_CREDIT_KOBO = 40_000_000;
export function betaWalletFundingAvailable(env) {
  try {
    const url = new URL(env.databaseUrl);
    return env.databaseProvider === 'postgres' && decodeURIComponent(url.pathname.slice(1)) === BETA_DATABASE &&
      env.paymentProvider === 'paystack' && env.paystackMode === 'test' && env.paystackSecretKey.startsWith('sk_test_') &&
      (!env.isProduction || env.allowPaystackTestKeysInProduction === true);
  } catch { return false; }
}
export function assertBetaWalletIsolation(db, env) {
  if (db.prepare('SELECT 1 FROM shared_ledger WHERE event_key LIKE ? LIMIT 1').get(BETA_CREDIT_PREFIX + '%') && !betaWalletFundingAvailable(env))
    throw new Error('This database contains synthetic mobile beta wallet credits. Use a clean database before enabling live payments.');
}
