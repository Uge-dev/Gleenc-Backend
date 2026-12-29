import { operationsPage } from './admin-operations-pages.js';
const base='/api/v2/admin/operations/verifications';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString('en-NG',{timeZone:'Africa/Lagos',dateStyle:'medium',timeStyle:'short'}):'—';
const label=value=>String(value||'').replace(/_/g,' ');
const href=(...parts)=>base+'/'+parts.map(p=>encodeURIComponent(String(p))).join('/');
const field=(name,value)=>`<div><small>${esc(name)}</small><p>${esc(value||'—')}</p></div>`;
const wrapped=body=>`<div class="shell"><nav aria-label="Operations"><a href="/api/v2/admin/operations/page">Trust &amp; safety</a><a class="active" href="${base}">Seller verification</a><a href="/api/v2/admin/operations/finance">Finance</a><a href="/api/v2/admin/delivery-followups/page">Delivery follow-ups</a></nav><main class="main">${body}</main></div>`;
export function verificationQueuePage(res,view,user) {
  const {filter,pending,entries,limit,offset}=view;
  const link=(f,o=0)=>`${base}?filter=${f}&amp;offset=${o}`;
  return operationsPage(res,'Seller verification',wrapped(`<div class="bar"><div><h1>Seller verification</h1><p class="muted">${pending} awaiting review</p></div><div class="tabs"><a class="${filter==='pending'?'active':''}" href="${link('pending')}">Pending</a><a class="${filter==='all'?'active':''}" href="${link('all')}">All cases</a></div></div>
    ${entries.length?entries.map(row=>`<article class="case"><div class="casehead"><div><h3>${esc(row.name)} · Tier ${esc(row.requested_tier)}</h3><small>${esc(date(row.updated_at))}</small></div><span class="pill">${esc(label(row.status))}</span></div><div class="bar"><span class="muted">Current Tier ${esc(row.approved_tier)}${row.is_active?'':' · Account inactive'}</span><a class="button primary" href="${href(row.user_id)}">Open case</a></div></article>`).join(''):'<section class="empty"><h3>No verification cases here</h3></section>'}
    <div class="pager">${offset?`<a class="button" href="${link(filter,Math.max(0,offset-limit))}">Previous</a>`:'<span></span>'}${entries.length===limit?`<a class="button" href="${link(filter,offset+limit)}">Next</a>`:''}</div>`),{user});
}
export function verificationCasePage(res,v,user) {
  const s=v.submission,p=v.payout,canApprove=v.active&&v.emailVerified&&p.linked&&p.nameMatches&&v.evidenceComplete;
  const preview=v.files.map(f=>`<div class="bar"><span>${esc(f.purpose==='identity'?'Identity document':'Address / business evidence')}${f.name?' · '+esc(f.name):''}</span>${f.available?`<a class="button" href="${href(v.userId,'media',f.id)}">Download private file</a>`:'<span class="notice">Unavailable</span>'}</div>`).join('');
  const decision=v.status==='under_review'&&v.active?`<form method="post" action="${href(v.userId,'review')}">
    <input type="hidden" name="revision" value="${esc(v.revision)}">
    <label>Review notes (visible to seller)<textarea name="reason" required minlength="5" maxlength="1000" placeholder="Explain the decision without including private document numbers."></textarea></label>
    <label class="check"><input type="checkbox" name="confirmed" value="yes" required>I reviewed the case and understand this decision will notify the seller.</label>
    ${canApprove?'<label class="check"><input type="checkbox" name="payoutOwnershipConfirmed" value="yes">I checked the identity documents and confirmed payout-account ownership.</label>':'<p class="notice">Approval unavailable until the linked payout account matches and all required evidence is available.</p>'}
    <div class="actions">${canApprove?'<button type="submit" class="primary" name="decision" value="approve">Approve tier</button>':''}<button type="submit" name="decision" value="needs_changes">Request corrections</button><button type="submit" class="danger" name="decision" value="reject">Reject submission</button></div>
  </form>`:'';
  return operationsPage(res,'Review seller verification',wrapped(`<a href="${base}">Back to verification queue</a><div class="bar"><div><h1>${esc(v.name)} · Tier ${v.requestedTier}</h1><p class="muted">Updated ${esc(date(v.updatedAt))}</p></div><span class="pill">${esc(label(v.status))}</span></div>
    <article class="case"><h2>Identity details</h2><div class="info">${field('Current approved tier',String(v.approvedTier))}${field('Email',v.emailVerified?'Verified':'Not verified')}${field('Name on document',s.legalName)}${field('Document type',label(s.documentType))}${field('Business name',s.businessName)}${field('Account status',v.active?'Active':'Inactive')}</div><div class="subject">${field('Residential / business address',s.address)}${s.sourceOfGoods?field('Source of goods',s.sourceOfGoods):''}</div></article>
    <article class="case"><h2>Submitted documents</h2><p class="muted">Private identity evidence. Download only on an authorised device.</p>${preview||'<p>No documents are available.</p>'}</article>
    <article class="case"><h2>Payout account</h2><div class="info">${field('Linked account',p.linked?'Linked':'Not linked')}${field('Name comparison',p.nameMatches?'Matches submitted name':'Not matched')}${field('Account name',p.accountName)}${field('Account ending',p.last4?'•••• '+p.last4:'—')}${field('Bank code',p.bankCode)}</div><p class="muted">A matching name is not proof of document authenticity; review the actual identity evidence before approving.</p></article>
    <article class="case"><h2>Review decision</h2>${v.reason?field('Previous decision note',v.reason):''}${decision||'<p>This case is not awaiting an active review.</p>'}</article>`),{user});
}
