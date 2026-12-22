import { db } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';
import { assertUser, parse } from './core.js';

export function normalizeDeliveryPhone(value) {
  let phone = String(value || '').trim().replace(/[ ()-]/g, '');
  if (/^0[789]\d{9}$/.test(phone)) phone = '+234' + phone.slice(1);
  if (/^234[789]\d{9}$/.test(phone)) phone = '+' + phone;
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new HttpError(422, 'Enter a valid phone number with its country code.');
  return phone;
}
// A buyer can pay without a phone. Only separately opted-in, already verified
// numbers are eligible for external WhatsApp receipt links or verified phone review.
export function checkoutContact(userId, number, whatsappOptIn, alternateNumber) {
  const user = assertUser(userId);
  const phone = number?.trim() ? normalizeDeliveryPhone(number) : null;
  const alternatePhone = alternateNumber?.trim() ? normalizeDeliveryPhone(alternateNumber) : null;
  const verifiedAt = phone && user.phone_verified && user.phone_verified_at && user.phone === phone ? user.phone_verified_at : null;
  return { phone, verifiedAt, whatsappOptIn: !!verifiedAt && whatsappOptIn === true, ...(alternatePhone && alternatePhone !== phone ? {alternatePhone}: {}) };
}
// Private staff pickup information may include unverified contacts; these are
// never passed to automated messages, signed receipt links or phone confirmation.
export function orderPickupContacts(orderId) {
  const row = db.prepare("SELECT c.snapshot_json,c.status,u.is_active FROM shared_orders o JOIN shared_checkouts c ON c.id=o.checkout_id JOIN users u ON u.id=o.buyer_id WHERE o.id=?").get(orderId);
  if (!row || row.status !== 'paid' || !row.is_active) return null;
  const saved = parse(row.snapshot_json).deliveryContact;
  return { phone:saved?.phone || null, alternatePhone:saved?.alternatePhone || null };
}
export function orderFollowupContact(orderId, requireWhatsAppConsent = true) {
  const row = db.prepare("SELECT o.buyer_id,o.id,c.snapshot_json,c.status,u.phone,u.phone_verified,u.phone_verified_at,u.is_active FROM shared_orders o JOIN shared_checkouts c ON c.id=o.checkout_id JOIN users u ON u.id=o.buyer_id WHERE o.id=?").get(orderId);
  if (!row || row.status !== 'paid' || !row.is_active || !row.phone_verified || !row.phone_verified_at) return null;
  const saved = parse(row.snapshot_json).deliveryContact;
  if (!saved?.verifiedAt || saved.phone !== row.phone || (requireWhatsAppConsent && !saved.whatsappOptIn)) return null;
  return { buyerId: row.buyer_id, phone: saved.phone, alternatePhone: saved.alternatePhone || null };
}
