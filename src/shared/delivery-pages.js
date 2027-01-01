import { adminMfaRequired } from '../lib/admin-mfa.js';
const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function deliveryPage(res, title, body, status = 200) {
  res.status(status).set({
    'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options':'nosniff',
  });
  return res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} | Gleenc</title><style>body{font:16px system-ui,sans-serif;background:#f6f7f5;color:#202820;margin:0;padding:24px}main{max-width:640px;margin:30px auto}section,form.card{background:white;border:1px solid #d9ded9;border-radius:14px;padding:20px;margin:14px 0}h1{font-size:25px}p{line-height:1.5;overflow-wrap:anywhere}input,button,a.button{box-sizing:border-box;padding:12px;border:1px solid #a9b2ae;border-radius:8px;font:inherit}input{display:block;width:100%;margin:8px 0 18px}button,a.button{background:#176a46;color:white;text-decoration:none;display:inline-block;margin:8px 8px 0 0;cursor:pointer}button.secondary{background:white;color:#26372d}small{color:#53605a}</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`);
}
export function receiptResponsePage(res, token, view) {
  const hidden = `<input type="hidden" name="token" value="${esc(token)}">`;
  return deliveryPage(res, 'Have you received your product?', `<section><p>Order: ${esc(view.orderId)}</p><p>Product: ${esc(view.product)}</p><p>Verify your linked phone ending in ${esc(view.maskedPhone)}. Confirm Yes only when you physically hold the complete product. No opens a non-receipt dispute.</p></section>
    <form class="card" method="post" action="/api/v2/delivery-response/code">${hidden}<p>Send an SMS verification code to your verified linked number.</p><button type="submit">${view.codeSent?'Resend code':'Send code'}</button></form>
    ${view.codeSent?`<form class="card" method="post" action="/api/v2/delivery-response/answer">${hidden}<label>SMS verification code<input name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9]{4,10}" maxlength="10"></label><button name="choice" value="yes">Yes, received</button><button class="secondary" name="choice" value="no">No, not received</button></form>`:''}
    <p><small>Never give this verification code to a seller or a delivery provider. Gleenc will never ask you to pay again for confirmation.</small></p>`);
}
export function followupAdminPage(res, items, offset = 0) {
  return deliveryPage(res,'Delivery follow-up',`<p>Gleenc staff only. These messages are prepared for manual sending. Preparing a message does not send it.</p>
  ${items.length?items.map(item=>`<section><p><strong>${esc(item.product)}</strong></p><p>Order: ${esc(item.orderId)}</p><p>${item.stage==='pickup_denied'?'Buyer denied receipt — dispute review required':item.stage==='awaiting_confirmation'?'Buyer receipt confirmation needed':'Ready for collection'}${item.pickupDeadline?' · collect by '+esc(item.pickupDeadline):''}</p>
    ${item.phone?`<p>${item.phoneVerified?'Verified linked contact':'Unverified optional pickup contact (not valid for receipt confirmation)'}: <a href="tel:${esc(item.phone)}">${esc(item.phone)}</a></p>`:''}
    ${item.alternatePhone?`<p>Alternate pickup contact (unverified, cannot authorize receipt): ${esc(item.alternatePhone)}</p>`:''}<p>Automatic WhatsApp: ${esc(item.autoWhatsAppStatus)}</p>
    ${item.whatsappAllowed?`<form method="post" action="/api/v2/admin/delivery-followups/${encodeURIComponent(item.packageId)}/message"><button type="submit">Prepare WhatsApp message</button></form>`:'<p>WhatsApp is not authorized for this order. Use in-app follow-up; verified telephone review is available only if the buyer has a linked contact.</p>'}
    ${item.reviewIssueId?`<form class="card" method="post" action="/api/v2/admin/delivery-followups/${encodeURIComponent(item.packageId)}/confirm-call"><p>Only use after you have called the verified linked number and the buyer explicitly confirmed receiving the complete product.</p><label>Call notes<input name="note" minlength="20" maxlength="2000" required></label><label><input type="checkbox" name="confirmed" value="yes" required style="display:inline;width:auto;margin-right:8px">Buyer confirmed complete physical receipt</label><button type="submit">Record verified telephone confirmation</button></form>`:''}</section>`).join(''):'<section>No pending collection or receipt follow-ups.</section>'}
  <p>${offset>0?`<a href="/api/v2/admin/delivery-followups/page?offset=${Math.max(0,offset-30)}">Previous orders</a> · `:''}<a href="/api/v2/admin/delivery-followups/page?offset=${offset+30}">More orders</a></p>`);
}
export function preparedAdminPage(res, result) {
  return deliveryPage(res,'Review and send message',`<section><p>Recipient: ${esc(result.phone)}</p><p>${esc(result.message)}</p><a class="button" rel="noopener noreferrer" href="${esc(result.whatsappUrl)}">Open WhatsApp</a><p>Review the recipient and message in Gleenc’s official WhatsApp account, then press Send manually.</p></section><a href="/api/v2/admin/delivery-followups/page">Back to follow-ups</a>`);
}
export function deliveryPageError(res, error, back = '/api/v2/delivery-admin/login') {
  const status = Number(error?.status || 500);
  const message = status >= 500 ? 'This service could not complete the request. Try again later or use the Gleenc app.' : error?.message || 'Please check the request.';
  return deliveryPage(res, 'Could not complete request', `<section><p>${esc(message)}</p><a href="${esc(back)}">Go back</a></section>`, status >= 400 && status <= 599 ? status : 500);
}
export function deliveryAdminLoginPage(res) {
  return deliveryPage(res,'Gleenc staff sign-in',`<form class="card" action="/api/admin/login" method="post"><input type="hidden" name="returnTo" value="delivery-followups"><label>Admin email<input type="email" name="email" required autocomplete="username"></label><label>Password<input type="password" name="password" required autocomplete="current-password"></label>${adminMfaRequired()?'<label>Authenticator code<input name="otp" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="one-time-code"></label>':''}<button type="submit">Sign in</button></form>`);
}
