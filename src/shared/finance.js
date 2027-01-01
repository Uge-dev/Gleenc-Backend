import { db, transaction } from '../db/database.js';
import { assertAdmin, now, lockUsers } from './core.js';
import { HttpError } from '../lib/http-error.js';
import { env } from '../config/env.js';

// All amounts are integer kobo. Ledger and balance are checked in a single
// statement so concurrent commits cannot make a healthy account look inconsistent.
const ledgerSums = `SELECT user_id,
 COALESCE(SUM(CASE WHEN bucket='available' THEN amount_kobo ELSE 0 END),0) AS ledger_available,
 COALESCE(SUM(CASE WHEN bucket='held' THEN amount_kobo ELSE 0 END),0) AS ledger_held,
 SUM(CASE WHEN bucket NOT IN ('available','held') THEN 1 ELSE 0 END) AS invalid_entries
 FROM shared_ledger GROUP BY user_id`;
const comparisons = `WITH totals AS (${ledgerSums}),
 balances AS (
 SELECT a.user_id,a.available_kobo,a.held_kobo,COALESCE(t.ledger_available,0) AS ledger_available,COALESCE(t.ledger_held,0) AS ledger_held,COALESCE(t.invalid_entries,0) AS invalid_entries FROM shared_wallet_accounts a LEFT JOIN totals t ON t.user_id=a.user_id
 UNION ALL SELECT t.user_id,0,0,t.ledger_available,t.ledger_held,t.invalid_entries FROM totals t LEFT JOIN shared_wallet_accounts a ON a.user_id=t.user_id WHERE a.user_id IS NULL
 )`;
const discrepant = '(available_kobo<>ledger_available OR held_kobo<>ledger_held OR invalid_entries<>0)';
const number = v => Number(v || 0);

export function assertWalletBalanced(userId) {
  const row = db.prepare(`WITH totals AS (
    SELECT COALESCE(SUM(CASE WHEN bucket='available' THEN amount_kobo ELSE 0 END),0) AS ledger_available,
    COALESCE(SUM(CASE WHEN bucket='held' THEN amount_kobo ELSE 0 END),0) AS ledger_held,
    COALESCE(SUM(CASE WHEN bucket NOT IN ('available','held') THEN 1 ELSE 0 END),0) AS invalid_entries
    FROM shared_ledger WHERE user_id=?
  ) SELECT COALESCE(a.available_kobo,0) AS available_kobo,COALESCE(a.held_kobo,0) AS held_kobo,t.* FROM totals t LEFT JOIN shared_wallet_accounts a ON a.user_id=?`).get(userId,userId);
  if (number(row.invalid_entries) || number(row.available_kobo)!==number(row.ledger_available) || number(row.held_kobo)!==number(row.ledger_held) ||
      !Number.isSafeInteger(number(row.available_kobo)) || !Number.isSafeInteger(number(row.held_kobo)) || number(row.available_kobo)<0 || number(row.held_kobo)<0) {
    const e=new HttpError(409,'Wallet is under financial review.');
    e.financeReason='ledger_mismatch';
    throw e;
  }
}

export function assertEscrowCredit(userId, eventKey, amount, lineId=null) {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid settlement amount');
  if (!amount) return;
  const row=db.prepare('SELECT user_id,bucket,amount_kobo,order_line_id FROM shared_ledger WHERE event_key=?').get(eventKey);
  if (!row || row.user_id!==userId || row.bucket!=='held' || Number(row.amount_kobo)!==amount || (row.order_line_id||null)!==lineId) {
    const e=new HttpError(409,'Original escrow credit is missing or inconsistent.');
    e.financeReason='escrow_credit_mismatch';
    throw e;
  }
}

// A durable last-attempt record prevents bad or slow jobs monopolising a
// bounded batch. No financial amount or provider response is stored here.
export function recordFinanceAttempt(kind, targetId, error=null) {
  const reason=error ? (['ledger_mismatch','escrow_credit_mismatch'].includes(error.financeReason)?error.financeReason:'check_failed') : '';
  db.prepare(`INSERT INTO shared_finance_attempts(kind,target_id,last_attempt_at,attempts,last_error)
    VALUES(?,?,?,1,?) ON CONFLICT(kind,target_id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,attempts=shared_finance_attempts.attempts+1,last_error=excluded.last_error`).run(kind,targetId,now(),reason);
}
export function financeRetryBefore() {return new Date(Date.now()-5*60_000).toISOString();}

// Gross historical releases are not a second balance and do not include top-ups.
// Pending order earnings are based on their original escrow credits and exclude
// already released/refunded lines, including refund-recovery reservations.
export function earningsView(userId) {
  const row=db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN x.event_key LIKE 'sale:%' AND x.bucket='held' AND c.status='paid' AND l.refund_state<>'refunded' AND NOT EXISTS(SELECT 1 FROM shared_ledger y WHERE y.event_key='release:'||l.id) THEN x.amount_kobo ELSE 0 END),0) AS sales_pending,
    COALESCE(SUM(CASE WHEN x.event_key LIKE 'commission:%' AND x.bucket='held' AND c.status='paid' AND l.refund_state<>'refunded' AND NOT EXISTS(SELECT 1 FROM shared_ledger y WHERE y.event_key='commission-release:'||l.id) THEN x.amount_kobo ELSE 0 END),0) AS affiliate_pending,
    COALESCE(SUM(CASE WHEN x.event_key LIKE 'release:%' AND x.bucket='available' THEN x.amount_kobo ELSE 0 END),0) AS sales_released,
    COALESCE(SUM(CASE WHEN x.event_key LIKE 'commission-release:%' AND x.bucket='available' THEN x.amount_kobo ELSE 0 END),0) AS affiliate_released,
    COALESCE(SUM(CASE WHEN x.event_key LIKE 'delivery-release:%' AND x.bucket='available' THEN x.amount_kobo ELSE 0 END),0) AS delivery_released
    FROM shared_ledger x LEFT JOIN shared_order_lines l ON l.id=x.order_line_id LEFT JOIN shared_orders o ON o.id=l.order_id LEFT JOIN shared_checkouts c ON c.id=o.checkout_id WHERE x.user_id=?`).get(userId);
  const pending=db.prepare(`SELECT COALESCE(SUM(o.delivery_kobo),0) AS pending FROM shared_orders o JOIN shared_checkouts c ON c.id=o.checkout_id
    JOIN shared_ledger x ON x.event_key='delivery:'||o.id AND x.user_id=o.seller_id AND x.bucket='held'
    WHERE o.seller_id=? AND c.status='paid' AND NOT EXISTS(SELECT 1 FROM shared_ledger y WHERE y.event_key IN ('delivery-release:'||o.id,'delivery-refund-held:'||o.id))`).get(userId);
  return {salesPendingKobo:number(row.sales_pending),affiliatePendingKobo:number(row.affiliate_pending),deliveryPendingKobo:number(pending.pending),salesReleasedKobo:number(row.sales_released),affiliateReleasedKobo:number(row.affiliate_released),deliveryReleasedKobo:number(row.delivery_released),withdrawalsPaused:!!db.prepare('SELECT user_id FROM shared_wallet_holds WHERE user_id=?').get(userId)};
}

export function financeOverview(adminId) {
  assertAdmin(adminId);
  const balances=db.prepare(comparisons+` SELECT COUNT(*) AS accounts,COALESCE(SUM(available_kobo),0) AS available,COALESCE(SUM(held_kobo),0) AS held,COALESCE(SUM(CASE WHEN ${discrepant} THEN 1 ELSE 0 END),0) AS mismatches FROM balances`).get();
  const mismatches=db.prepare(comparisons+` SELECT b.*,u.name FROM balances b JOIN users u ON u.id=b.user_id WHERE ${discrepant} ORDER BY b.user_id LIMIT 100`).all().map(r=>({...r,available_kobo:number(r.available_kobo),held_kobo:number(r.held_kobo),ledger_available:number(r.ledger_available),ledger_held:number(r.ledger_held),invalid_entries:number(r.invalid_entries)}));
  const groups=(table)=>db.prepare(`SELECT status,COUNT(*) AS count,COALESCE(SUM(amount_kobo),0) AS amount_kobo FROM ${table} GROUP BY status ORDER BY status`).all().map(r=>({...r,count:number(r.count),amount_kobo:number(r.amount_kobo)}));
  const refunds=db.prepare(`SELECT r.id,r.status,r.amount_kobo,r.created_at,r.provider_id,c.reference,c.provider,a.last_attempt_at,a.last_error FROM shared_refunds r JOIN shared_order_lines l ON l.id=r.line_id JOIN shared_orders o ON o.id=l.order_id JOIN shared_checkouts c ON c.id=o.checkout_id LEFT JOIN shared_finance_attempts a ON a.kind='refund' AND a.target_id=r.id WHERE r.status<>'processed' ORDER BY r.created_at,r.id LIMIT 100`).all();
  const withdrawals=db.prepare(`SELECT t.id,t.user_id,t.status,t.amount_kobo,t.reference,t.created_at,a.last_attempt_at,a.last_error FROM shared_transfers t LEFT JOIN shared_finance_attempts a ON a.kind='withdrawal' AND a.target_id=t.id WHERE t.status='pending' ORDER BY t.created_at,t.id LIMIT 100`).all();
  const recoveries=db.prepare(`SELECT r.id,r.status,r.amount_kobo,r.reference,r.provider_id,r.created_at,a.last_attempt_at,a.last_error FROM shared_payment_recoveries r LEFT JOIN shared_finance_attempts a ON a.kind='recovery' AND a.target_id=r.id WHERE r.status<>'processed' ORDER BY r.created_at,r.id LIMIT 100`).all();
  const exceptions=db.prepare(`SELECT a.* FROM shared_finance_attempts a
    WHERE a.last_error<>'' AND (
      (a.kind='line' AND EXISTS(SELECT 1 FROM shared_order_lines l WHERE l.id=a.target_id AND l.refund_state='' AND NOT EXISTS(SELECT 1 FROM shared_ledger x WHERE x.event_key='release:'||l.id))) OR
      (a.kind='delivery' AND EXISTS(SELECT 1 FROM shared_orders o WHERE o.id=a.target_id AND o.status<>'refunded' AND NOT EXISTS(SELECT 1 FROM shared_ledger x WHERE x.event_key IN ('delivery-release:'||o.id,'delivery-refund-held:'||o.id)))) OR
      (a.kind='liability' AND EXISTS(SELECT 1 FROM shared_seller_liabilities l WHERE l.seller_id=a.target_id AND l.status='open'))
    ) ORDER BY a.last_attempt_at DESC LIMIT 100`).all();
  const liabilities=db.prepare(`SELECT l.id,l.seller_id,l.status,l.seller_kobo+l.promoter_kobo+l.delivery_kobo AS due_kobo,l.recovered_kobo,l.created_at FROM shared_seller_liabilities l WHERE l.status='open' ORDER BY l.created_at,l.id LIMIT 100`).all();
  const holds=db.prepare('SELECT user_id,reason,created_at FROM shared_wallet_holds ORDER BY created_at,user_id LIMIT 100').all();
  const paymentIncidents=db.prepare('SELECT reference,kind,target_id,created_at FROM shared_payment_incidents ORDER BY created_at DESC LIMIT 100').all();
  return {paymentIncidents,currency:'NGN',paymentMode:env.paymentProvider==='paystack'?env.paystackMode:'unavailable',generatedAt:now(),balances:{accounts:number(balances.accounts),availableKobo:number(balances.available),heldKobo:number(balances.held),mismatchCount:number(balances.mismatches)},mismatches,refunds,withdrawals,recoveries,exceptions,liabilities,holds,totals:{refunds:groups('shared_refunds'),withdrawals:groups('shared_transfers'),recoveries:groups('shared_payment_recoveries')}};
}

// A provider refund ID represents one remote refund, even if two equal-value
// order lines share the same checkout reference. Never allow a second claim.
export function claimProviderRefund(kind,targetId,providerId) {
  if(!['refund','recovery'].includes(kind)||(typeof providerId==='number'&&!Number.isSafeInteger(providerId))||!/^[0-9]{1,30}$/.test(String(providerId)))throw new HttpError(422,'Invalid provider refund ID.');
  const key=String(providerId),table=kind==='refund'?'shared_refunds':'shared_payment_recoveries';
  return transaction(()=>{
    const buyer=kind==='refund'
      ? db.prepare("SELECT o.buyer_id FROM shared_refunds r JOIN shared_order_lines l ON l.id=r.line_id JOIN shared_orders o ON o.id=l.order_id WHERE r.id=?").get(targetId)
      : db.prepare("SELECT c.buyer_id FROM shared_payment_recoveries r JOIN shared_checkouts c ON c.id=r.checkout_id WHERE r.id=?").get(targetId);
    if(!buyer)throw new HttpError(404,'Refund not found.');
    lockUsers([buyer.buyer_id]);
    const row=db.prepare(`SELECT id,status,provider_id FROM ${table} WHERE id=?`).get(targetId);
    if(row.provider_id && row.provider_id!==key)throw new HttpError(409,'This refund already has a different provider reference.');
    if(!['submitting','needs_reconciliation','pending','processed'].includes(row.status))throw new HttpError(409,'This refund is not awaiting reconciliation.');
    if(db.prepare("SELECT id FROM shared_refunds WHERE provider_id=? AND id<>? UNION ALL SELECT id FROM shared_payment_recoveries WHERE provider_id=? AND id<>?").get(key,kind==='refund'?targetId:'',key,kind==='recovery'?targetId:''))
      throw new HttpError(409,'This provider refund is already linked to another record.');
    db.prepare("INSERT INTO shared_provider_refund_links(provider_id,kind,target_id) VALUES(?,?,?) ON CONFLICT(provider_id) DO NOTHING").run(key,kind,targetId);
    const link=db.prepare("SELECT kind,target_id FROM shared_provider_refund_links WHERE provider_id=?").get(key);
    if(link.kind!==kind||link.target_id!==targetId)throw new HttpError(409,'This provider refund is already linked to another record.');
    if(row.status!=='processed')db.prepare(`UPDATE ${table} SET provider_id=?,status='pending' WHERE id=?`).run(key,targetId);
    return {linked:true};
  });
}
