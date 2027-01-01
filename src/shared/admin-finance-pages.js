import { operationsPage } from './admin-operations-pages.js';
const base='/api/v2/admin/operations/finance';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=value=>new Intl.NumberFormat('en-NG',{style:'currency',currency:'NGN'}).format(Number(value||0)/100);
const date=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString('en-NG',{timeZone:'Africa/Lagos',dateStyle:'medium',timeStyle:'short'}):'—';
const state=value=>esc(String(value||'').replace(/_/g,' '));
const field=(key,value)=>`<div><small class="muted">${esc(key)}</small><div style="overflow-wrap:anywhere">${esc(value)}</div></div>`;
const section=(title,entries,render)=>`<h2>${esc(title)}</h2>${entries.length?entries.map(render).join(''):'<section class="empty">Nothing to review.</section>'}`;
const caseCard=(id,status,body,actions='')=>`<section class="case"><div class="casehead"><strong style="overflow-wrap:anywhere">${esc(id)}</strong><span class="pill">${state(status)}</span></div><div class="info">${body}</div>${actions}</section>`;
const action=(kind,id,link=false)=>`<form method="post" action="${base}/${kind}/${encodeURIComponent(id)}/${link?'link':'verify'}">${link?'<label>Paystack refund ID<input name="providerId" inputmode="numeric" required pattern="[0-9]{1,30}" maxlength="30"></label>':''}<label>Review note<input name="note" required minlength="5" maxlength="2000"></label><label class="check"><input type="checkbox" name="confirmed" value="yes" required> Confirm existing provider record only</label><div class="actions"><button type="submit">${link?'Verify and link refund':'Check provider status'}</button></div></form>`;
function paymentCard(row,kind){
  const pending=row.status==='pending';
  const link=kind!=='withdrawals'&&row.provider!=='wallet'&&['submitting','needs_reconciliation'].includes(row.status)&&!row.provider_id;
  const verify=pending&&(kind==='withdrawals'||!!row.provider_id);
  return caseCard(row.id,row.status,field('Amount',money(row.amount_kobo))+field('Reference',row.reference)+field('Created',date(row.created_at))+field('Last checked',date(row.last_attempt_at))+(row.provider_id?field('Provider refund ID',row.provider_id):'')+(row.last_error?field('Check',state(row.last_error)):'')+(row.provider?field('Payment method',row.provider):''),link?action(kind,row.id,true):verify?action(kind,row.id):'');
}
const totals=(title,rows)=>`<section class="case"><h3>${esc(title)}</h3>${rows.length?rows.map(r=>`<div class="bar"><span>${state(r.status)} · ${esc(r.count)}</span><strong>${money(r.amount_kobo)}</strong></div>`).join(''):'<p class="muted">No transactions</p>'}</section>`;
export function financeDashboard(res,view,user) {
  const b=view.balances;
  return operationsPage(res,'Finance reconciliation',`<div class="shell"><nav aria-label="Operations"><a href="/api/v2/admin/operations/page">Trust &amp; safety</a><a class="active" href="${base}">Finance</a><a href="/api/v2/admin/operations/verifications">Seller verification</a><a href="/api/v2/admin/delivery-followups/page">Delivery follow-ups</a></nav><main class="main"><div class="bar"><div><h1>Finance</h1><p class="muted">Ledger reconciliation · ${date(view.generatedAt)} · Paystack mode: ${esc(view.paymentMode)}</p></div><a class="button" href="${base}">Refresh</a></div><div class="stats"><div class="stat"><small>Available wallet funds</small><strong style="overflow-wrap:anywhere;font-size:clamp(17px,3vw,26px)">${money(b.availableKobo)}</strong></div><div class="stat"><small>Held wallet funds</small><strong style="overflow-wrap:anywhere;font-size:clamp(17px,3vw,26px)">${money(b.heldKobo)}</strong></div><div class="stat"><small>Ledger mismatches</small><strong>${esc(b.mismatchCount)}</strong></div></div><p class="muted">Internal ledger totals, not the Paystack bank balance. Financial actions verify existing references only; no balance adjustments or new payouts can be made here.</p>
    ${section('Wallet discrepancies',view.mismatches,r=>caseCard(r.name||r.user_id,'review required',field('Account ID',r.user_id)+field('Available / ledger',money(r.available_kobo)+' / '+money(r.ledger_available))+field('Held / ledger',money(r.held_kobo)+' / '+money(r.ledger_held))+field('Invalid entries',r.invalid_entries)))}
    ${section('Payment disputes and reversals',view.paymentIncidents || [],r=>caseCard(r.reference,r.kind,field('Record',r.target_id)+field('Recorded',date(r.created_at))))}
    ${section('Settlement exceptions',view.exceptions,r=>caseCard(r.target_id,r.kind,field('Reason',state(r.last_error))+field('Attempts',r.attempts)+field('Last checked',date(r.last_attempt_at))))}
    ${section('Refunds awaiting resolution',view.refunds,r=>paymentCard(r,'refunds'))}
    ${section('Pending withdrawals',view.withdrawals,r=>paymentCard(r,'withdrawals'))}
    ${section('Late-payment recoveries',view.recoveries,r=>paymentCard(r,'recoveries'))}
    ${section('Outstanding seller liabilities',view.liabilities,r=>caseCard(r.id,r.status,field('Seller ID',r.seller_id)+field('Remaining',money(Number(r.due_kobo)-Number(r.recovered_kobo)))+field('Recovered',money(r.recovered_kobo))))}
    ${section('Withdrawal holds',view.holds,r=>caseCard(r.user_id,r.reason,field('Created',date(r.created_at))))}
    <h2>Transaction totals by status</h2>${totals('Refunds',view.totals.refunds)}${totals('Withdrawals',view.totals.withdrawals)}${totals('Late-payment recoveries',view.totals.recoveries)}<p class="muted">Each review list shows up to 100 entries. Totals include all records.</p></main></div>`,{user});
}
