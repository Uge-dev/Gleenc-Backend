import express from 'express';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { db } from '../db/database.js';
import { mobilePaymentDeepLink } from '../shared/mobile-payment-return.js';
export const mobilePaymentReturnRouter = express.Router();
mobilePaymentReturnRouter.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false }));
export function serveMobilePaymentReturn(req,res) {
  res.set('Cache-Control','no-store').set('Referrer-Policy','no-referrer');
  const { target, kind, id, token } = req.params;
  if (!['checkout','topup'].includes(kind) || !/^[A-Za-z0-9_-]{1,140}$/.test(id)) return res.sendStatus(404);
  const row = db.prepare(kind === 'checkout' ? 'SELECT reference,mobile_return_target FROM shared_checkouts WHERE id=?' : 'SELECT reference,mobile_return_target FROM shared_topups WHERE id=?').get(id);
  if (!row || row.mobile_return_target !== target || ['reference','trxref'].some(key => req.query[key] !== undefined && req.query[key] !== row.reference)) return res.sendStatus(404);
  const link = mobilePaymentDeepLink(target,kind,id,row.reference,token);
  if (!link) return res.sendStatus(404);
  // No browser session, customer information, or payment outcome is exposed.
  // The signed link returns to the app; only its authenticated verification API
  // decides whether the transaction succeeded.
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-"+nonce+"'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const escaped = link.replace(/&/g,'&amp;');
  return res.type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Return to GleencIt</title><style>body{font:16px system-ui,sans-serif;background:#fff;color:#191919;margin:0;min-height:100dvh;display:grid;place-items:center}main{max-width:26rem;text-align:center;padding:24px}h1{font-size:25px;margin:0 0 12px}p{line-height:1.55;color:#666}a{display:block;margin-top:24px;padding:15px 20px;border-radius:14px;background:#ff3c00;color:white;text-decoration:none;font-weight:700}</style></head><body><main><h1>Return to GleencIt</h1><p>Open your app to confirm the payment status.</p><a id="return" href="'+escaped+'">Open GleencIt</a></main><script nonce="'+nonce+'">window.location.replace(document.getElementById("return").href);</script></body></html>');
}
mobilePaymentReturnRouter.get('/:target/:kind/:id/:token',serveMobilePaymentReturn);
