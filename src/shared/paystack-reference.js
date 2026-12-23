import crypto from 'node:crypto';
// Paystack allows letters, digits, hyphen, period and equals; database IDs
// intentionally use underscores, so provider references must be separate.
export const validPaystackReference = value => typeof value === 'string' && /^[A-Za-z0-9.=-]+$/.test(value);
export const paymentReference = prefix => `${prefix}-${crypto.randomUUID()}`;
