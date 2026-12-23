import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { HttpError } from '../lib/http-error.js';

const schemes = { development: 'gleencit-dev', standalone: 'gleencexpo' };
const idPattern = /^[A-Za-z0-9_-]{1,140}$/;
export function mobilePaymentReturnAvailable() {
  return Boolean(returnOrigin());
}
function returnOrigin() {
  try {
    const url = new URL(process.env.MOBILE_PAYMENT_RETURN_ORIGIN || process.env.RENDER_EXTERNAL_URL || '');
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}
export function validateMobileReturnTarget(target) {
  if (target === undefined || target === '' || target === null) return '';
  if (!Object.hasOwn(schemes, target)) throw new HttpError(422, 'Invalid payment return target.');
  if (!returnOrigin()) throw new HttpError(503, 'Mobile payment return is not configured.');
  return target;
}
function signature(target, kind, id, reference) {
  return crypto.createHmac('sha256', env.jwtSecret).update(JSON.stringify(['mobile-payment-return-v1',target,kind,id,reference])).digest('hex');
}
export function paymentCallbackUrl(target, kind, id, reference) {
  if (!target) return env.paystackCallbackUrl;
  validateMobileReturnTarget(target);
  if (!['checkout', 'topup'].includes(kind) || !idPattern.test(id)) throw new HttpError(422, 'Invalid payment return.');
  return returnOrigin() + '/payment/mobile-return/' + target + '/' + kind + '/' + encodeURIComponent(id) + '/' + signature(target,kind,id,reference);
}
export function mobilePaymentDeepLink(target, kind, id, reference, token) {
  if (!Object.hasOwn(schemes,target) || !['checkout','topup'].includes(kind) || !idPattern.test(id) || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  const expected = signature(target,kind,id,reference);
  if (!crypto.timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(token,'hex'))) return null;
  return schemes[target] + '://payment-return?kind=' + kind + '&id=' + encodeURIComponent(id);
}
