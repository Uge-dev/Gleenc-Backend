import pg from 'pg';
import { BETA_DATABASE } from '../shared/beta-wallet-guard.js';
import { creditBetaWallets } from '../shared/beta-wallet-credit.js';
const apply = process.argv.includes('--apply');
const applyConfirmed = process.argv.includes('--confirm-test-credit');
const raw = process.env.GLEENC_MIGRATION_DATABASE_URL;
let client;
try {
  if (!raw) throw new Error('Supply the direct isolated beta Neon URL through GLEENC_MIGRATION_DATABASE_URL.');
  const url = new URL(raw);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname.endsWith('.neon.tech') || url.hostname.includes('-pooler') || decodeURIComponent(url.pathname.slice(1)) !== BETA_DATABASE || url.searchParams.get('sslmode') === 'disable') throw new Error('Refusing this connection. Use the direct TLS URL for ' + BETA_DATABASE + '.');
  if (apply && !applyConfirmed) throw new Error('Use --apply --confirm-test-credit only after reading the dry run.');
  if (apply) {
    const response = await fetch('https://gleank.onrender.com/api/v2/capabilities', { signal: AbortSignal.timeout(90_000), redirect: 'error' });
    const capabilities = (await response.json()).data;
    if (!response.ok || capabilities?.paymentMode !== 'test' || capabilities?.betaWalletFundingAvailable !== true) throw new Error('Deploy the new backend safety guard first; the hosted service must explicitly report betaWalletFundingAvailable=true and paymentMode=test.');
  }
  // Replace sslmode flags so pg honors the explicit verified TLS config.
  url.searchParams.delete('sslmode');
  client = new pg.Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
  await client.connect();
  const result = await creditBetaWallets(client, { apply });
  console.log(JSON.stringify(result, null, 2));
  console.log(apply ? 'TEST WALLET CREDIT VERIFIED — not a Paystack deposit or real funds.' : 'DRY RUN — no wallet or ledger was modified.');
} catch (error) {
  // Do not print a driver error, URL, customer ID, or secret.
  const safe = error.message.startsWith('Supply the') || error.message.startsWith('Refusing') || error.message.startsWith('Use --apply') || error.message.startsWith('Deploy the');
  console.error(safe ? error.message : 'Beta funding stopped. Check direct TLS connection, deployed test-mode guard and database schema. No partial credit is committed.');
  process.exitCode = 1;
} finally { await client?.end().catch(() => undefined); }
