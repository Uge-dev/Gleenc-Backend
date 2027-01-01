import crypto from "node:crypto";
import { isPaystackAuthorizationUrl } from "./paystack-url.js";
import { verifyFinancialPassword, assertFinancialPasswordCurrent } from "./financial-password.js";
import { assertWalletBalanced } from "./finance.js";
import { paymentCallbackUrl, validateMobileReturnTarget } from "./mobile-payment-return.js";
import { paymentReference, validPaystackReference } from "./paystack-reference.js";
import { z } from "zod";
import { db, transaction } from "../db/database.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/http-error.js";
import { id, now, json, parse, lockUsers, money, notify, page } from "./core.js";
import {
  ownedCheckout,
  checkoutView,
  completeCheckout,
  checkoutParticipants,
  walletChange,
} from "./checkout.js";
import { queueLatePayment } from "./recovery.js";
function assertProviderConfiguration() {
  if (env.paymentProvider !== "paystack" || !env.paystackSecretKey)
    throw new HttpError(503, "Payments are temporarily unavailable. Try again later.");
  if (!["test", "live"].includes(env.paystackMode) ||
      !env.paystackSecretKey.startsWith("sk_" + env.paystackMode + "_") ||
      (env.isProduction && env.paystackMode === "test" && !env.allowPaystackTestKeysInProduction))
    throw new HttpError(503, "Payment credentials do not match the configured environment.");
  // Never forward payment secrets to an arbitrary domain, or follow redirects.
  const base = env.paystackBaseUrl || "https://api.paystack.co";
  if (base.replace(/\/$/, "") !== "https://api.paystack.co")
    throw new HttpError(503, "Payment provider configuration is invalid.");
  return base;
}
export async function providerRequest(route, body) {
  const base=assertProviderConfiguration();
  let response;
  try {
    response = await fetch(base.replace(/\/$/, "") + route, {
      redirect: "error",
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + env.paystackSecretKey, "Content-Type": "application/json" },
      ...(body ? { body: json(body) } : {}), signal: AbortSignal.timeout(15000),
    });
  } catch { throw new HttpError(503, "Paystack could not be reached. Check the payment status before retrying."); }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.status !== true) {
    const message = String(payload.message || '');
    const missing = route.startsWith('/transaction/verify/') && (response.status === 404 || ([400, 422].includes(response.status) && /(?:transaction reference not found|invalid (?:transaction )?reference|transaction not found)/i.test(message)));
    const invalidReference = /invalid (?:transaction )?reference|reference.*(?:alphanumeric|characters)/i.test(message);
    const authError = [401, 403].includes(response.status);
    // Never expose the provider's raw body (it may contain customer information).
    const error = new HttpError(502, authError ? 'Paystack rejected the server credentials. Contact support.' : invalidReference ? 'Paystack rejected the payment reference. Retry with a new checkout.' : missing ? 'Paystack has no record of this reference.' : 'Paystack could not complete this request. Check payment status before retrying.');
    error.providerMissing = missing;
    error.providerRejected = authError || invalidReference;
    throw error;
  }
  return payload.data;
}
function matchesMoney(data, amount) {
  const value = data?.amount;
  return (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) &&
    Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) === Number(amount) &&
    data.currency === "NGN" && ["test","live"].includes(env.paystackMode) && data.domain === env.paystackMode;
}
function knownCharge(reference) {
  const c = db.prepare("SELECT * FROM shared_checkouts WHERE reference=?").get(reference);
  const topup = db.prepare("SELECT * FROM shared_topups WHERE reference=?").get(reference);
  if (c && topup) throw new HttpError(409, "Payment reference is ambiguous.");
  if (c && c.provider !== "paystack") throw new HttpError(409, "Reference is not a Paystack checkout.");
  return { c, topup };
}
function hasChargeIncident(reference) {
  return !!db.prepare("SELECT 1 FROM shared_payment_incidents WHERE reference=? AND kind IN ('charge_reversed','charge_disputed')").get(reference);
}
// Keep an auditable exception, freeze outgoing funds, and never blindly debit
// a previously credited wallet: the money may already have been spent.
function recordIncident(reference, kind, targetId, users) {
  const fresh = db.prepare("INSERT INTO shared_payment_incidents(reference,kind,target_id,created_at) VALUES(?,?,?,?) ON CONFLICT(reference,kind) DO NOTHING").run(reference,kind,targetId,now());
  if (!fresh.changes) return;
  for (const userId of new Set(users.filter(Boolean))) {
    db.prepare("INSERT INTO shared_wallet_holds(user_id,reason,created_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET reason=excluded.reason WHERE shared_wallet_holds.reason='seller_refund_liability'").run(userId,"Payment reversal or dispute requires finance reconciliation",now());
    notify(userId,"payment",targetId,"",{status:"financial_review"});
  }
}
function flagCharge(data, kind) {
  const {c,topup}=knownCharge(String(data?.reference || ""));
  if (!c && !topup) return false;
  if (!matchesMoney(data,c ? c.total_kobo : topup.amount_kobo))
    throw new HttpError(409,"Verified payment amount, currency or environment does not match.");
  transaction(()=>{
    const users=c ? [...checkoutParticipants(c),
      ...db.prepare("SELECT seller_id AS user_id FROM shared_orders WHERE checkout_id=? UNION SELECT l.promoter_id AS user_id FROM shared_order_lines l JOIN shared_orders o ON o.id=l.order_id WHERE o.checkout_id=? AND l.promoter_id IS NOT NULL").all(c.id,c.id).map(r=>r.user_id)
    ] : [topup.user_id];
    lockUsers(users);
    const current=knownCharge(data.reference);
    if ((c && current.c?.id!==c.id) || (topup && current.topup?.id!==topup.id)) return;
    recordIncident(data.reference,kind,c?.id || topup.id,users);
    if(c) db.prepare("UPDATE shared_entitlements SET revoked_at=? WHERE revoked_at IS NULL AND line_id IN (SELECT l.id FROM shared_order_lines l JOIN shared_orders o ON o.id=l.order_id WHERE o.checkout_id=?)").run(now(),c.id);
  });
  return true;
}
export async function initializeCheckout(userId, checkoutId, returnTarget) {
  const target = validateMobileReturnTarget(returnTarget);
  assertProviderConfiguration();
  const previous = ownedCheckout(userId, checkoutId);
  if (previous.provider === 'paystack' && previous.status === 'initializing' && !previous.authorization_url && !validPaystackReference(previous.reference)) {
    // Only repair an old incompatible reference after Paystack confirms no
    // transaction exists. Never replace an issued authorization or paid reference.
    await verifyCheckout(userId, checkoutId);
  }
  const c = transaction(() => {
    lockUsers([userId]);
    const r = ownedCheckout(userId, checkoutId);
    if (r.provider !== "paystack")
      throw new HttpError(422, "Use wallet payment for this checkout.");
    if (hasChargeIncident(r.reference)) throw new HttpError(409, "Payment is under financial review.");
    if (!["ready","failed","initializing","pending","paid"].includes(r.status)) throw new HttpError(409, "This checkout is no longer payable.");
    if (
      r.authorization_url ||
      r.status === "paid" ||
      r.status === "initializing" ||
      r.status === "pending"
    )
      return r;
    if (!["ready", "failed"].includes(r.status) || r.expires_at <= now())
      throw new HttpError(409, "This checkout is no longer payable.");
    db.prepare(
      "UPDATE shared_checkouts SET status='initializing',reference=?,mobile_return_target=? WHERE id=?",
    ).run(validPaystackReference(r.reference) ? r.reference : paymentReference('PAY'), target, r.id);
    return { ...ownedCheckout(userId, r.id), start: true };
  });
  if (!c.start) return checkoutView(c);
  const user = db.prepare("SELECT email FROM users WHERE id=?").get(userId);
  try {
    const payment = await providerRequest("/transaction/initialize", {
      email: user.email,
      amount: Number(c.total_kobo),
      currency: "NGN",
      reference: c.reference,
      callback_url: paymentCallbackUrl(c.mobile_return_target, "checkout", c.id, c.reference),
      metadata: { checkoutId: c.id },
    });
    if (
      payment.reference !== c.reference ||
      !isPaystackAuthorizationUrl(payment.authorization_url)
    )
      throw new HttpError(502, "Provider checkout response is invalid.");
    db.prepare(
      "UPDATE shared_checkouts SET authorization_url=?,status='pending' WHERE id=? AND reference=? AND status='initializing'",
    ).run(payment.authorization_url, c.id, c.reference);
  } catch (error) {
    // The provider may have initialized before a timeout. Preserve the reference;
    // never release reserved inventory or create a new charge automatically.
    if (error.providerRejected) db.prepare("UPDATE shared_checkouts SET status='failed' WHERE id=? AND reference=? AND status='initializing' AND authorization_url=''").run(c.id, c.reference);
    else notify(userId, "payment", c.id, "", { status: "verification_required" });
    throw error;
  }
  return checkoutView(ownedCheckout(userId, c.id));
}
export function applyCharge(data) {
  const {c,topup}=knownCharge(String(data?.reference || ""));
  if (!c && !topup) return false;
  const expected = Number(c ? c.total_kobo : topup.amount_kobo);
  if (data.status !== "success" || !matchesMoney(data,expected))
    throw new HttpError(409,"Verified payment amount, currency or environment does not match.");
  transaction(() => {
    lockUsers(c ? checkoutParticipants(c) : [topup.user_id]);
    const current=knownCharge(data.reference);
    if ((c && current.c?.id!==c.id) || (topup && current.topup?.id!==topup.id)) return;
    // A reversed or disputed payment cannot be automatically settled by a
    // delayed success notification. Finance must resolve it first.
    if (hasChargeIncident(data.reference)) return;
    if (c) {
      if (["paid","refunded"].includes(current.c.status)) return;
      completeCheckout(c.id);
      const fresh = db.prepare("SELECT * FROM shared_checkouts WHERE id=?").get(c.id);
      if (fresh.status === "refund_required") queueLatePayment(fresh);
    } else {
      if (current.topup.status === "paid") return;
      if (!["pending","initializing","failed"].includes(current.topup.status))
        throw new HttpError(409,"Top-up is not payable.");
      walletChange(topup.user_id, "available", expected, "topup:" + topup.id);
      db.prepare("UPDATE shared_topups SET status='paid',authorization_url='' WHERE id=?").run(topup.id);
      notify(topup.user_id, "wallet", topup.id, "", { amountKobo: expected });
    }
  });
  return true;
}
export async function verifyCheckout(userId, checkoutId) {
  const c = ownedCheckout(userId, checkoutId);
  if (c.provider !== "paystack") throw new HttpError(422,"Use wallet payment for this checkout.");
  let data;
  try { data = await providerRequest('/transaction/verify/' + encodeURIComponent(c.reference)); }
  catch (error) {
    if (error.providerMissing && !validPaystackReference(c.reference) && c.status === 'initializing' && !c.authorization_url) {
      db.prepare("UPDATE shared_checkouts SET status='failed' WHERE id=? AND reference=? AND status='initializing' AND authorization_url=''").run(c.id, c.reference);
      return checkoutView(ownedCheckout(userId, c.id));
    }
    throw error;
  }
  if (data.reference !== c.reference)
    throw new HttpError(409, "Provider reference mismatch.");
  if (data.status === "success") applyCharge(data);
  else if (data.status === "reversed") flagCharge(data,"charge_reversed");
  else if (["failed", "abandoned"].includes(data.status) && matchesMoney(data,c.total_kobo))
    db.prepare(
      "UPDATE shared_checkouts SET status='failed',authorization_url='' WHERE id=? AND reference=? AND status IN ('ready','initializing','pending','failed')",
    ).run(c.id,c.reference);
  return checkoutView(ownedCheckout(userId, c.id));
}
export async function createTopup(userId, amountKobo, key, returnTarget) {
  const target = validateMobileReturnTarget(returnTarget);
  assertProviderConfiguration();
  money.min(10000).parse(amountKobo);
  z.string()
    .min(8)
    .max(100)
    .regex(/^[A-Za-z0-9_-]+$/)
    .parse(key);
  const previous = db.prepare('SELECT * FROM shared_topups WHERE user_id=? AND idempotency_key=?').get(userId, key);
  if (previous?.status === 'initializing' && !previous.authorization_url && !validPaystackReference(previous.reference)) await verifyTopup(userId, previous.id);
  let row = transaction(() => {
    lockUsers([userId]);
    const old = db
      .prepare(
        "SELECT * FROM shared_topups WHERE user_id=? AND idempotency_key=?",
      )
      .get(userId, key);
    if (old) {
      if (Number(old.amount_kobo) !== amountKobo)
        throw new HttpError(409, "This key was used for another amount.");
      if (hasChargeIncident(old.reference)) return old;
      if (old.status === 'failed' && !old.authorization_url) {
        db.prepare("UPDATE shared_topups SET status='initializing',reference=?,mobile_return_target=? WHERE id=?").run(validPaystackReference(old.reference) ? old.reference : paymentReference('TOP'), target, old.id);
        return { ...db.prepare('SELECT * FROM shared_topups WHERE id=?').get(old.id), start: true };
      }
      return old;
    }
    const topupId = id("topup");
    db.prepare(
      "INSERT INTO shared_topups(id,user_id,amount_kobo,reference,idempotency_key,status,created_at,mobile_return_target) VALUES(?,?,?,?,?,'initializing',?,?)",
    ).run(topupId, userId, amountKobo, paymentReference("TOP"), key, now(), target);
    return {
      ...db.prepare("SELECT * FROM shared_topups WHERE id=?").get(topupId),
      start: true,
    };
  });
  if (row.start) {
    const u = db.prepare("SELECT email FROM users WHERE id=?").get(userId);
    let data;
    try { data = await providerRequest("/transaction/initialize", {
      email: u.email,
      amount: amountKobo,
      currency: "NGN",
      reference: row.reference,
      callback_url: paymentCallbackUrl(row.mobile_return_target, "topup", row.id, row.reference),
    }); } catch (error) {
      if (error.providerRejected) db.prepare("UPDATE shared_topups SET status='failed' WHERE id=? AND reference=? AND status='initializing' AND authorization_url=''").run(row.id, row.reference);
      throw error;
    }
    if (data.reference !== row.reference || !isPaystackAuthorizationUrl(data.authorization_url))
      throw new HttpError(502, "Invalid top-up reference.");
    db.prepare(
      "UPDATE shared_topups SET authorization_url=?,status='pending' WHERE id=? AND reference=? AND status='initializing'",
    ).run(data.authorization_url, row.id, row.reference);
    row = db.prepare("SELECT * FROM shared_topups WHERE id=?").get(row.id);
  }
  return {
    id: row.id,
    reference: row.reference,
    amountKobo: Number(row.amount_kobo),
    status: row.status,
    paymentUnderReview: hasChargeIncident(row.reference),
    authorizationUrl: ["initializing","pending"].includes(row.status) && !hasChargeIncident(row.reference) && isPaystackAuthorizationUrl(row.authorization_url) ? row.authorization_url : null,
    mobileReturnTarget: row.mobile_return_target || null,
  };
}
/** Private, paginated history, excluding provider checkout URLs and keys. */
export function listTopups(userId, query = {}) {
  if (!userId) throw new HttpError(401, 'Sign in to view your wallet payments.');
  const {limit,offset}=page(query);
  return db.prepare('SELECT id,reference,amount_kobo,status,created_at FROM shared_topups WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?').all(userId,limit,offset).map(row => ({
    id:row.id, reference:row.reference, amountKobo:Number(row.amount_kobo), status:row.status, createdAt:row.created_at,
  }));
}
export async function verifyTopup(userId, topupId) {
  const row = db
    .prepare("SELECT * FROM shared_topups WHERE id=? AND user_id=?")
    .get(topupId, userId);
  if (!row) throw new HttpError(404, "Top-up not found.");
  // Explicit verification also checks previously credited payments for reversal.
  let data;
  try { data = await providerRequest('/transaction/verify/' + encodeURIComponent(row.reference)); }
  catch (error) {
    if (row.status === "paid") return {id:row.id,status:"paid"};
    if (error.providerMissing && !validPaystackReference(row.reference) && row.status === 'initializing' && !row.authorization_url) {
      db.prepare("UPDATE shared_topups SET status='failed' WHERE id=? AND reference=? AND status='initializing' AND authorization_url=''").run(row.id, row.reference);
      return { id: row.id, status: 'failed' };
    }
    throw error;
  }
  if (data.reference !== row.reference)
    throw new HttpError(409, "Reference mismatch.");
  if (data.status === "success") applyCharge(data);
  else if (data.status === 'reversed') flagCharge(data,'charge_reversed');
  else if (['failed','abandoned'].includes(data.status) && matchesMoney(data,row.amount_kobo)) db.prepare("UPDATE shared_topups SET status='failed',authorization_url='' WHERE id=? AND reference=? AND status IN ('pending','initializing','failed')").run(row.id,row.reference);
  return {
    id: row.id,
    paymentUnderReview: hasChargeIncident(row.reference),
    status: db
      .prepare("SELECT status FROM shared_topups WHERE id=?")
      .get(row.id).status,
  };
}
export async function requestWithdrawal(userId, amountKobo, key, password) {
  assertProviderConfiguration();
  money.min(10000).parse(amountKobo);
  z.string()
    .min(8)
    .max(100)
    .regex(/^[A-Za-z0-9_-]+$/)
    .parse(key);
  // Existing retries are read-only and do not require another password guess.
  const existing=db.prepare("SELECT * FROM shared_transfers WHERE user_id=? AND idempotency_key=?").get(userId,key);
  if(existing) {
    if(Number(existing.amount_kobo)!==amountKobo)throw new HttpError(409,"This key was used for another withdrawal.");
    return withdrawalView(existing);
  }
  const verifiedHash=(env.paystackMode==="live" || password!==undefined) ? await verifyFinancialPassword(userId,password) : null;
  const row = transaction(() => {
    lockUsers([userId]);
    const old = db
      .prepare(
        "SELECT * FROM shared_transfers WHERE user_id=? AND idempotency_key=?",
      )
      .get(userId, key);
    if (old) {
      if (Number(old.amount_kobo) !== amountKobo)
        throw new HttpError(409, "This key was used for another withdrawal.");
      return old;
    }
    if(verifiedHash)assertFinancialPasswordCurrent(userId,verifiedHash);
    else if(!db.prepare("SELECT 1 FROM users WHERE id=? AND is_active=1").get(userId))throw new HttpError(403,"Account not available.");
    const bank = db
      .prepare("SELECT * FROM commerce_payout_recipients WHERE user_id=?")
      .get(userId);
    if (!bank)
      throw new HttpError(
        422,
        "Set up and verify your payout bank account first.",
      );
    if (env.paystackMode !== 'test' && !db.prepare('SELECT 1 FROM shared_verification WHERE user_id=? AND approved_tier>=2').get(userId))
      throw new HttpError(403, 'Identity review must be approved before a live withdrawal.');
    if (
      db
        .prepare("SELECT user_id FROM shared_wallet_holds WHERE user_id=?")
        .get(userId)
    )
      throw new HttpError(403, "Withdrawals are paused for financial review.");
    if(db.prepare("SELECT 1 FROM shared_payout_account_changes WHERE user_id=? AND payout_not_before>?").get(userId,now()))
      throw new HttpError(409,"Payouts are temporarily paused after a bank account change.");
    assertWalletBalanced(userId);
    const transferId = id("withdrawal");
    walletChange(userId, "available", -amountKobo, "withdraw:" + transferId);
    db.prepare(
      "INSERT INTO shared_transfers(id,user_id,idempotency_key,amount_kobo,reference,recipient_code,status,created_at) VALUES(?,?,?,?,?,?,'pending',?)",
    ).run(
      transferId,
      userId,
      key,
      amountKobo,
      paymentReference("TRF"),
      bank.recipient_code,
      now(),
    );
    return {
      ...db
        .prepare("SELECT * FROM shared_transfers WHERE id=?")
        .get(transferId),
      start: true,
    };
  });
  // Reconcile first after retries: the same reference may have reached Paystack.
  if (row.status === "pending" && row.start) {
    try {
      await providerRequest("/transfer", {
        source: "balance",
        currency: "NGN",
        amount: Number(row.amount_kobo),
        reference: row.reference,
        recipient: row.recipient_code,
      });
      // A submission response is not settlement proof. Verify separately.
    } catch {
      /* Unknown provider outcome remains reserved for verification. */
    }
  }
  return withdrawalView(
    db.prepare("SELECT * FROM shared_transfers WHERE id=?").get(row.id),
  );
}
function withdrawalView(row) {
  return {
    id: row.id,
    amountKobo: Number(row.amount_kobo),
    status: row.status,
    reference: row.reference,
  };
}
export function applyWithdrawal(data) {
  const row = db
    .prepare("SELECT * FROM shared_transfers WHERE reference=?")
    .get(String(data?.reference || ""));
  if (!row) return false;
  if (
    !matchesMoney(data,row.amount_kobo) ||
    data.recipient?.recipient_code !== row.recipient_code
  )
    throw new HttpError(409, "Payout beneficiary or amount mismatch.");
  transaction(() => {
    lockUsers([row.user_id]);
    const current = db
      .prepare("SELECT * FROM shared_transfers WHERE id=?")
      .get(row.id);
    if (["failed","reversed"].includes(current.status) && data.status === "success") {
      recordIncident(row.reference,"transfer_conflict",row.id,[row.user_id]);
      return;
    }
    if (
      ["failed", "reversed"].includes(current.status) ||
      (current.status === "success" && data.status !== "reversed")
    )
      return;
    if (data.status === "success") {
      db.prepare("UPDATE shared_transfers SET status='success' WHERE id=?").run(
        row.id,
      );
      notify(row.user_id, "wallet", row.id, "", { status: "withdrawn" });
    } else if (["failed", "reversed"].includes(data.status)) {
      walletChange(
        row.user_id,
        "available",
        Number(row.amount_kobo),
        "withdraw-reversal:" + row.id,
      );
      db.prepare("UPDATE shared_transfers SET status=? WHERE id=?").run(
        data.status,
        row.id,
      );
    }
  });
  return true;
}
export async function verifyWithdrawal(userId, key) {
  const row = db
    .prepare("SELECT * FROM shared_transfers WHERE id=? AND user_id=?")
    .get(key, userId);
  if (!row) throw new HttpError(404, "Withdrawal not found.");
  const data = await providerRequest(
    "/transfer/verify/" + encodeURIComponent(row.reference),
  );
  if (data.reference !== row.reference)
    throw new HttpError(409, "Payout reference mismatch.");
  applyWithdrawal(data);
  return withdrawalView(
    db.prepare("SELECT * FROM shared_transfers WHERE id=?").get(key),
  );
}
export async function sharedWebhook({ rawBody, body, signature }) {
  if (!Buffer.isBuffer(rawBody) || !env.paystackSecretKey || !/^[a-f0-9]{128}$/i.test(signature || ""))
    throw new HttpError(401, "Invalid payment signature.");
  const computed = crypto.createHmac("sha512",env.paystackSecretKey).update(rawBody).digest();
  if (!crypto.timingSafeEqual(computed,Buffer.from(signature,"hex")))
    throw new HttpError(401,"Invalid payment signature.");
  const event=String(body?.event || "");
  const dispute=event.startsWith("charge.dispute.");
  const ref=String((dispute ? body?.data?.transaction?.reference : body?.data?.reference) || "");
  const {c,topup}=knownCharge(ref);
  const transfer=db.prepare("SELECT id FROM shared_transfers WHERE reference=?").get(ref);
  if (!c && !topup && !transfer) return false;
  // Known shared references must never fall through to the legacy handlers.
  if (c || topup) {
    if (!["charge.success","charge.reversed","charge.dispute.create","charge.dispute.remind","charge.dispute.resolve"].includes(event)) return true;
    const data=await providerRequest("/transaction/verify/"+encodeURIComponent(ref));
    if(data.reference!==ref) throw new HttpError(409,"Provider reference mismatch.");
    if(data.status==="reversed") flagCharge(data,"charge_reversed");
    else if(dispute) flagCharge(data,"charge_disputed"); // resolution requires manual finance review
    else if(event==="charge.reversed")throw new HttpError(409,"Payment reversal is awaiting provider confirmation.");
    else if(data.status==="success") applyCharge(data);
    else throw new HttpError(409,"Provider payment is not verified.");
  } else if (event.startsWith("transfer.")) {
    const data=await providerRequest("/transfer/verify/"+encodeURIComponent(ref));
    if(data.reference!==ref) throw new HttpError(409,"Provider reference mismatch.");
    if(event==="transfer.reversed" && data.status!=="reversed")throw new HttpError(409,"Transfer reversal is awaiting provider confirmation.");
    if(event==="transfer.success" && !["success","reversed"].includes(data.status))throw new HttpError(409,"Transfer success is awaiting provider confirmation.");
    applyWithdrawal(data);
  }
  return true;
}
