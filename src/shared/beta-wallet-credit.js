import crypto from 'node:crypto';
import { BETA_CREDIT_PREFIX, BETA_CREDIT_KOBO, BETA_DATABASE } from './beta-wallet-guard.js';

/** Transactional, idempotent, auditable test grants for actual mobile accounts.
 * No provider transaction, payout, held-balance change or fabricated payment. */
export async function creditBetaWallets(client, { apply = false } = {}) {
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    const identity = await client.query('SELECT current_database() AS name');
    if (identity.rows[0]?.name !== BETA_DATABASE) throw new Error('Refusing a database other than the isolated mobile beta.');
    const accounts = await client.query("SELECT id FROM users WHERE role IN ('buyer','seller') AND is_active=1 ORDER BY id" + (apply ? ' FOR UPDATE' : ''));
    let credited = 0, alreadyCredited = 0;
    for (const account of accounts.rows) {
      const event = BETA_CREDIT_PREFIX + account.id;
      if (!apply) {
        const existing = await client.query('SELECT 1 FROM shared_ledger WHERE event_key=$1', [event]);
        if (existing.rowCount) alreadyCredited++; else credited++;
        continue;
      }
      const inserted = await client.query("INSERT INTO shared_ledger(id,user_id,event_key,bucket,amount_kobo,order_line_id,created_at) VALUES($1,$2,$3,'available',$4,NULL,$5) ON CONFLICT(event_key) DO NOTHING RETURNING id", ['ledger_' + crypto.randomUUID(), account.id, event, BETA_CREDIT_KOBO, new Date().toISOString()]);
      if (!inserted.rowCount) { alreadyCredited++; continue; }
      await client.query('INSERT INTO shared_wallet_accounts(user_id,available_kobo,held_kobo) VALUES($1,$2,0) ON CONFLICT(user_id) DO UPDATE SET available_kobo=shared_wallet_accounts.available_kobo+EXCLUDED.available_kobo', [account.id, BETA_CREDIT_KOBO]);
      credited++;
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { database: BETA_DATABASE, activeMobileAccounts: accounts.rows.length, [apply ? 'credited' : 'wouldCredit']: credited, alreadyCredited, creditKobo: BETA_CREDIT_KOBO, totalNewCreditKobo: credited * BETA_CREDIT_KOBO };
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
}
