import crypto from 'node:crypto';
import { compatibleBrowserOrigins } from './public-mobile-origin.js';
import { z } from 'zod';
import { db, transaction } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { assertAdmin, audit, hash, lockUsers, now, parse, page } from './core.js';
import { orderFollowupContact, orderPickupContacts } from './delivery-contact.js';
import { respondToPickup, resolveIssue, orderBundleFollowup } from './orders.js';
import { arrivalMessage } from './whatsapp-delivery.js';
import { verifyRequest } from './verification.js';

export function deliveryResponseOrigin() {
  const raw = process.env.DELIVERY_RESPONSE_BASE_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.protocol === 'https:') return url.origin;
    if (process.env.NODE_ENV !== 'production' && url.protocol === 'http:' &&
      /^(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.\d{1,3}\.\d{1,3})$/.test(url.hostname))
      return url.origin;
  } catch {}
  return null;
}
export const deliveryResponseOrigins = () => compatibleBrowserOrigins(deliveryResponseOrigin());
const packageRow = packageId => db.prepare(`SELECT p.id,p.status,p.data_json,p.delivery_claimed_at,p.line_id,l.snapshot_json,l.order_id,l.refund_state,l.product_id,o.buyer_id,o.seller_id,c.status AS payment_status
  FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id JOIN shared_orders o ON o.id=l.order_id
  JOIN shared_checkouts c ON c.id=o.checkout_id WHERE p.id=?`).get(packageId);
function awaitingArrivalFollowup(row) {
  const d = parse(row?.data_json);
  return row?.status === 'dispatched' && d.progressStage === 'arrived' && !row.refund_state && row.payment_status === 'paid';
}
function pending(row) { return awaitingArrivalFollowup(row) && !parse(row.data_json).pickupDeniedAt; }
export function listDeliveryFollowups(adminId, query = {}) {
  assertAdmin(adminId);
  const { limit, offset } = page(query);
  const result = db.prepare(`SELECT p.id,p.status,p.data_json,p.delivery_claimed_at,p.line_id,l.snapshot_json,l.order_id,l.refund_state,l.product_id,o.buyer_id,o.seller_id,c.status AS payment_status
    FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id JOIN shared_orders o ON o.id=l.order_id JOIN shared_checkouts c ON c.id=o.checkout_id
    WHERE p.status='dispatched' AND c.status='paid' AND l.refund_state='' AND p.data_json LIKE ? ORDER BY p.delivery_claimed_at DESC,p.id LIMIT ? OFFSET ?`).all('%"progressStage":"arrived"%',limit,offset);
  return result.filter(awaitingArrivalFollowup).map(row => {
    const contact = orderFollowupContact(row.order_id, false);
    const pickup = orderPickupContacts(row.order_id);
    const whatsappAllowed = !!orderFollowupContact(row.order_id);
    const details = parse(row.data_json);
    const bundle = orderBundleFollowup(row.order_id);
    const claimed = !!row.delivery_claimed_at && (!bundle.required || bundle.allClaimed);
    const autoJob = db.prepare("SELECT status FROM shared_whatsapp_delivery_jobs WHERE package_id=?").get(row.id);
    const reviewIssue = claimed && !details.pickupDeniedAt && contact ?
      db.prepare("SELECT id FROM shared_issues WHERE line_id=? AND kind='delivery_review' AND status='open'").get(row.line_id) : null;
    return { reviewIssueId:reviewIssue?.id || null, packageId: row.id, orderId: row.order_id, product: parse(row.snapshot_json).product?.name || 'Product', stage: details.pickupDeniedAt ? 'pickup_denied' : claimed ? 'awaiting_confirmation' : 'awaiting_collection', phone: pickup?.phone || null, phoneVerified: !!contact, alternatePhone:pickup?.alternatePhone||null,autoWhatsAppStatus:autoJob?.status||'not_enabled', whatsappAllowed: whatsappAllowed && !details.pickupDeniedAt, pickupDeadline: details.pickupDeadline || null };
  });
}
export function recordReceiptByCall(adminId, packageId, body) {
  assertAdmin(adminId);
  const data = z.object({ confirmed: z.literal(true), note: z.string().trim().min(20).max(2000) }).strict().parse(body);
  return transaction(() => {
    const row = packageRow(packageId);
    if (!row) throw new HttpError(404, 'Delivery not found.');
    lockUsers([row.buyer_id,row.seller_id]);
    const current = packageRow(packageId);
    if (!pending(current) || !current.delivery_claimed_at || !orderFollowupContact(current.order_id,false))
      throw new HttpError(409,'This product is not eligible for verified telephone follow-up.');
    const issue = db.prepare("SELECT id FROM shared_issues WHERE line_id=? AND kind='delivery_review' AND status='open'").get(current.line_id);
    if (!issue) throw new HttpError(409,'Wait for the receipt review to be opened before recording telephone confirmation.');
    return resolveIssue(adminId,issue.id,{decision:'confirm_delivery',note:data.note,buyerConfirmedByPhone:true});
  });
}
export function prepareDeliveryMessage(adminId, packageId) {
  assertAdmin(adminId);
  return transaction(() => {
    const row = packageRow(packageId);
    if (!row) throw new HttpError(404, 'Delivery not found.');
    lockUsers([row.buyer_id, row.seller_id]);
    const current = packageRow(packageId);
    if (!pending(current)) throw new HttpError(409, 'This product is not awaiting delivery follow-up.');
    const contact = orderFollowupContact(current.order_id);
    if (!contact) throw new HttpError(409, 'No matching linked phone with WhatsApp permission. Use in-app follow-up.');
    const orderId = current.order_id;
    const bundle=orderBundleFollowup(orderId);
    const receiptPending=!!current.delivery_claimed_at && (!bundle.required||bundle.allClaimed);
    let message = arrivalMessage(current).message;
    if (receiptPending) {
      const origin = deliveryResponseOrigin();
      if (!origin) throw new HttpError(503, 'Configure DELIVERY_RESPONSE_BASE_URL before preparing receipt links.');
      const token = crypto.randomBytes(32).toString('base64url');
      const issuedAt = now();
      const expiresAt = new Date(Date.now() + 48 * 3600000).toISOString();
      if (bundle.required) db.prepare("UPDATE shared_delivery_response_links SET used_at=?,result='replaced' WHERE order_id=? AND used_at IS NULL").run(issuedAt,orderId);
      else db.prepare("UPDATE shared_delivery_response_links SET used_at=?,result='replaced' WHERE package_id=? AND used_at IS NULL").run(issuedAt, current.id);
      db.prepare("INSERT INTO shared_delivery_response_links(token_hash,order_id,package_id,buyer_id,phone,issued_at,expires_at) VALUES(?,?,?,?,?,?,?)").run(hash(token), orderId, current.id, contact.buyerId, contact.phone, issuedAt, expiresAt);
      const link = new URL('/api/v2/delivery-response', origin);
      link.searchParams.set('token', token);
      message = `Gleenc order ${orderId}: have you physically received ${bundle.required?'every product in this seller order ('+bundle.products.map(p=>p.name+' × '+p.quantity).join(', ')+')':'the complete product'}? Select Yes or No using this secure link: ${link} . Verify with the code sent to your linked phone. Do not share this code with anyone. Link expires in 48 hours.`;
    }
    audit(adminId, 'delivery-whatsapp-prepared', current.id, { orderId, purpose: receiptPending ? 'receipt' : 'collection' });
    // This only prepares a manual click-to-chat message. It does not send anything.
    return { orderId, message, phone: contact.phone, whatsappUrl: 'https://wa.me/' + contact.phone.slice(1) + '?text=' + encodeURIComponent(message) };
  });
}
const linkToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
function activeLink(token) {
  const tokenHash = hash(linkToken.parse(token));
  const link = db.prepare('SELECT * FROM shared_delivery_response_links WHERE token_hash=?').get(tokenHash);
  if (!link || link.used_at || link.expires_at <= now()) throw new HttpError(410, 'This confirmation link is expired or already used. Open Gleenc or contact support.');
  const row = packageRow(link.package_id);
  const contact = orderFollowupContact(link.order_id);
  const bundle=orderBundleFollowup(link.order_id);
  if ((bundle.required&&!bundle.allClaimed) || !pending(row) || !row.delivery_claimed_at || row.order_id !== link.order_id || contact?.buyerId !== link.buyer_id || contact?.phone !== link.phone)
    throw new HttpError(409, 'This link is no longer eligible. Open Gleenc or contact support.');
  return { link, row };
}
export function deliveryResponseView(token) {
  const { link, row } = activeLink(token);
  const bundle=orderBundleFollowup(link.order_id);
  return { orderId: link.order_id, product: bundle.required?bundle.products.map(p=>p.name+' × '+p.quantity+' ('+p.id+')').join(', '):parse(row.snapshot_json).product?.name || 'Product', maskedPhone: '••••' + link.phone.slice(-4), codeSent: !!link.verification_sid };
}
export async function requestDeliveryResponseCode(token) {
  const { link } = transaction(() => {
    const { link } = activeLink(token);
    lockUsers([link.buyer_id]);
    const current = activeLink(token).link;
    if (current.code_sent_at && Date.parse(current.code_sent_at) > Date.now() - 60000)
      throw new HttpError(429, 'Wait one minute before requesting another code.');
    const recent = db.prepare("SELECT COUNT(*) AS n FROM shared_delivery_response_links WHERE phone=? AND code_sent_at>?").get(current.phone, new Date(Date.now()-60000).toISOString());
    if (Number(recent.n) > 0) throw new HttpError(429, 'Wait one minute before requesting another code.');
    if (current.attempts >= 5) throw new HttpError(429, 'Too many attempts. Request a new link from Gleenc.');
    db.prepare("UPDATE shared_delivery_response_links SET code_sent_at=?,verification_sid=NULL WHERE token_hash=?").run(now(), current.token_hash);
    return { link: current };
  });
  const result = await verifyRequest('Verifications', { To: link.phone, Channel: 'sms' });
  if (!/^VE[a-f0-9]{32}$/i.test(result.sid || '') || result.status !== 'pending')
    throw new HttpError(503, 'Could not send the delivery confirmation code.');
  transaction(() => {
    lockUsers([link.buyer_id]);
    const current = activeLink(token).link;
    db.prepare("UPDATE shared_delivery_response_links SET verification_sid=? WHERE token_hash=?").run(result.sid, current.token_hash);
  });
  return deliveryResponseView(token);
}
export async function submitDeliveryResponse(token, body) {
  const { code, received } = z.object({ code: z.string().regex(/^\d{4,10}$/), received: z.boolean() }).strict().parse(body);
  const link = transaction(() => {
    const first = activeLink(token).link;
    lockUsers([first.buyer_id]);
    const link = activeLink(token).link;
    if (!link.verification_sid || !link.code_sent_at || Date.parse(link.code_sent_at) < Date.now()-10*60000)
      throw new HttpError(409, 'Request a new verification code.');
    if (link.attempts >= 5) throw new HttpError(429, 'Too many attempts. Request a new link from Gleenc.');
    db.prepare('UPDATE shared_delivery_response_links SET attempts=attempts+1 WHERE token_hash=?').run(link.token_hash);
    return link;
  });
  const result = await verifyRequest('VerificationCheck', { VerificationSid: link.verification_sid, Code: code });
  if (result.status !== 'approved' || result.sid !== link.verification_sid) throw new HttpError(422, 'The verification code is incorrect or expired.');
  return transaction(() => {
    lockUsers([link.buyer_id]);
    const current = activeLink(token).link;
    if (current.verification_sid !== link.verification_sid) throw new HttpError(409, 'Request a new verification code.');
    respondToPickup(link.buyer_id, link.order_id, link.package_id, { received }, 'whatsapp-verified');
    db.prepare("UPDATE shared_delivery_response_links SET used_at=?,result=? WHERE token_hash=? AND used_at IS NULL").run(now(), received ? 'yes' : 'no', link.token_hash);
    return { received };
  });
}
