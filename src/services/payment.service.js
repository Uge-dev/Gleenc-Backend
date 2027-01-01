import { verifyLegacyTransfer } from './settlement.service.js';
import { isPaystackAuthorizationUrl } from '../shared/paystack-url.js';
import { providerRequest } from '../shared/payments.js';
import { lockUsers, notify } from '../shared/core.js';
import crypto from "node:crypto";
import { db, transaction } from "../db/database.js";
import { env } from "../config/env.js";
import { createId } from "../lib/ids.js";
import { HttpError } from "../lib/http-error.js";
import {
  assertSellerSubscriptionCanStartCheckout,
  renewSellerSubscriptionFromPayment,
} from "./subscription.service.js";
import {
  ensurePayoutForStoreOrder,
  ensurePayoutForUsedOrder,
} from "./payout.service.js";
import { syncOrderReadinessForDispatch } from "./logistics.service.js";

function clean(value, max = 240) {
  return String(value || "").trim().slice(0, max);
}

function nowIso() {
  return new Date().toISOString();
}

function reference(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function parseMetadata(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function stringifyMetadata(row, patch = {}) {
  return JSON.stringify({
    ...parseMetadata(row?.metadata),
    ...patch,
  });
}

function parseProviderMetadata(data = {}) {
  const metadata = data?.metadata;

  if (!metadata) return {};

  if (typeof metadata === "string") {
    return parseMetadata(metadata);
  }

  if (typeof metadata === "object" && !Array.isArray(metadata)) {
    return metadata;
  }

  return {};
}

function expectedTargetIdForPayment(row) {
  if (row.purpose === "store_order") return row.order_id || "";
  if (row.purpose === "used_order") return row.used_order_id || "";
  if (row.purpose === "seller_subscription") {
    return row.subscription_id || row.user_id || "";
  }
  return "";
}

function assertPaystackTransactionMatches(row, data = {}) {
  const metadata = parseProviderMetadata(data);
  const paidAmountKobo = Number(data.amount || 0);
  const currency = data.currency;
  const expectedTargetId = expectedTargetIdForPayment(row);
  const mismatches = [];

  if (String(data.reference || "") !== String(row.reference)) {
    mismatches.push("reference");
  }

  if (!Number.isSafeInteger(paidAmountKobo) || paidAmountKobo <= 0 || (typeof data.amount !== "number" && !(typeof data.amount === "string" && /^\d+$/.test(data.amount))) || paidAmountKobo !== Number(row.amount_kobo)) {
    mismatches.push("amount");
  }

  if (currency !== row.currency || currency !== "NGN") {
    mismatches.push("currency");
  }

  if (!["test","live"].includes(env.paystackMode) || data.domain !== env.paystackMode) mismatches.push("environment");

  if (String(metadata.app || "") !== "gleenc") {
    mismatches.push("app metadata");
  }

  if (String(metadata.purpose || "") !== String(row.purpose || "")) {
    mismatches.push("purpose metadata");
  }

  if (String(metadata.userId || "") !== String(row.user_id || "")) {
    mismatches.push("user metadata");
  }

  if (expectedTargetId && String(metadata.targetId || "") !== String(expectedTargetId)) {
    mismatches.push("target metadata");
  }

  if (mismatches.length) {
    throw new HttpError(
      422,
      `Payment verification mismatch (${mismatches.join(", ")}). Please contact support.`,
    );
  }
}

function getPaymentRedirectPath(row) {
  if (!row) return "/orders";

  if (row.purpose === "used_order" && row.used_order_id) {
    return `/used-orders/${row.used_order_id}`;
  }

  if (row.purpose === "seller_subscription") {
    return "/seller/onboarding";
  }

  if (row.purpose === "store_order" && row.order_id) {
    return `/orders/${row.order_id}`;
  }

  return "/orders";
}

function getPaymentSuccessPath(row) {
  if (!row) return "/orders";

  const referenceParam = encodeURIComponent(row.reference || "");

  if (row.purpose === "store_order") {
    return `/order-success?paymentRef=${referenceParam}`;
  }

  if (row.purpose === "used_order" && row.used_order_id) {
    return `/used-orders/${row.used_order_id}?paymentRef=${referenceParam}`;
  }

  if (row.purpose === "seller_subscription") {
    return `/seller/onboarding?paymentRef=${referenceParam}`;
  }

  return getPaymentRedirectPath(row);
}

function getStoreOrderPaymentSummary(row) {
  if (!row?.order_id) return null;

  const order = db
    .prepare(`
      SELECT orders.id, orders.order_code, orders.status, orders.payment_status,
             orders.total_kobo, orders.created_at, stores.name AS store_name
      FROM orders
      JOIN stores ON stores.id = orders.store_id
      WHERE orders.id = ? AND orders.buyer_id = ?
    `)
    .get(row.order_id, row.user_id);

  if (!order) return null;

  const items = db
    .prepare(`
      SELECT product_id, product_name, product_image_url, quantity, total_kobo
      FROM order_items
      WHERE order_id = ?
      ORDER BY created_at ASC
    `)
    .all(order.id)
    .map((item) => ({
      productId: item.product_id || "",
      name: item.product_name || "",
      imageUrl: item.product_image_url || null,
      quantity: Number(item.quantity || 0),
      totalKobo: Number(item.total_kobo || 0),
      total: Number(item.total_kobo || 0) / 100,
    }));

  return {
    type: "store_order",
    orderId: order.id,
    orderCode: order.order_code,
    status: order.status,
    paymentStatus: order.payment_status,
    storeName: order.store_name || "",
    totalKobo: Number(order.total_kobo || 0),
    total: Number(order.total_kobo || 0) / 100,
    createdAt: order.created_at,
    items,
  };
}

function getUsedOrderPaymentSummary(row) {
  if (!row?.used_order_id) return null;

  const order = db
    .prepare(`
      SELECT used_market_orders.id, used_market_orders.order_code,
             used_market_orders.status, used_market_orders.payment_status,
             used_market_orders.total_kobo, used_market_orders.created_at,
             used_listings.name AS listing_name,
             used_listings.image_urls AS listing_image_urls
      FROM used_market_orders
      JOIN used_listings ON used_listings.id = used_market_orders.listing_id
      WHERE used_market_orders.id = ? AND used_market_orders.buyer_id = ?
    `)
    .get(row.used_order_id, row.user_id);

  if (!order) return null;

  let imageUrl = null;
  try {
    const images = JSON.parse(order.listing_image_urls || "[]");
    imageUrl = Array.isArray(images) ? images[0] || null : null;
  } catch {
    imageUrl = null;
  }

  return {
    type: "used_order",
    orderId: order.id,
    orderCode: order.order_code,
    status: order.status,
    paymentStatus: order.payment_status,
    listingName: order.listing_name || "",
    totalKobo: Number(order.total_kobo || 0),
    total: Number(order.total_kobo || 0) / 100,
    createdAt: order.created_at,
    items: [
      {
        name: order.listing_name || "",
        imageUrl,
        quantity: 1,
        totalKobo: Number(order.total_kobo || 0),
        total: Number(order.total_kobo || 0) / 100,
      },
    ],
  };
}

function getPaymentSummary(row) {
  if (row?.purpose === "store_order") return getStoreOrderPaymentSummary(row);
  if (row?.purpose === "used_order") return getUsedOrderPaymentSummary(row);
  if (row?.purpose === "seller_subscription") {
    return {
      type: "seller_subscription",
      status: row.status,
      totalKobo: Number(row.amount_kobo || 0),
      total: Number(row.amount_kobo || 0) / 100,
      createdAt: row.created_at,
    };
  }
  return null;
}

function serializePayment(row, options = {}) {
  if (!row) return null;

  const metadata = parseMetadata(row.metadata);
  const paymentUnderReview=!!db.prepare("SELECT 1 FROM shared_payment_incidents WHERE reference=?").get(row.reference);
  const payment = {
    id: row.id,
    paymentUnderReview,
    reference: row.reference,
    provider: row.provider,
    purpose: row.purpose,
    orderId: row.order_id || null,
    usedOrderId: row.used_order_id || null,
    subscriptionId: row.subscription_id || null,
    amountKobo: row.amount_kobo,
    amount: row.amount_kobo / 100,
    currency: row.currency,
    status: row.status,
    authorizationUrl: options.publicView || row.status !== "initialized" || paymentUnderReview || (row.provider==="paystack" && !isPaystackAuthorizationUrl(row.authorization_url)) ? "" : row.authorization_url,
    providerReference: options.publicView ? "" : row.provider_reference || "",
    providerStatus: metadata.providerStatus || "",
    redirectPath: getPaymentRedirectPath(row),
    successPath: paymentUnderReview ? "/orders" : getPaymentSuccessPath(row),
    summary: options.includeSummary ? getPaymentSummary(row) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  if (!options.publicView) {
    payment.userId = row.user_id;
  }

  return payment;
}

function findPaymentByReference(paymentReference) {
  return db
    .prepare("SELECT * FROM payment_transactions WHERE reference = ?")
    .get(paymentReference);
}

function findUser(userId) {
  const user = db
    .prepare("SELECT id, name, email, role FROM users WHERE id = ? AND is_active=1")
    .get(userId);

  if (!user) {
    throw new HttpError(404, "User account was not found.");
  }

  if (!user.email) {
    throw new HttpError(422, "Your account email is required before payment.");
  }

  return user;
}

function findStoreForSeller(userId) {
  return db
    .prepare("SELECT id, name, slug FROM stores WHERE owner_id = ?")
    .get(userId);
}

function findRecentPendingSellerSubscriptionPayment(userId) {
  const cutoff = new Date(Date.now() - 45 * 60 * 1_000).toISOString();
  return db
    .prepare(`
      SELECT *
      FROM payment_transactions
      WHERE user_id = ?
        AND purpose = 'seller_subscription'
        AND status = 'initialized'
        AND created_at >= ?
      ORDER BY created_at DESC
      LIMIT 1
    `)
    .get(userId, cutoff);
}

function createLocalAuthorizationUrl(paymentReference) {
  return `${env.frontendUrl}/payment/callback?reference=${encodeURIComponent(paymentReference)}`;
}

async function paystackRequest(path, options = {}) {
  return {data:await providerRequest(path, options.body ? JSON.parse(options.body) : undefined)};
}
function getPaystackCallbackUrl() {
  return (
    env.paystackCallbackUrl ||
    `${env.frontendUrl || "http://localhost:5173"}/payment/callback`
  );
}

async function initializeWithPaystack({
  user,
  paymentReference,
  amountKobo,
  purpose,
  targetId,
}) {
  const response = await paystackRequest("/transaction/initialize", {
    method: "POST",
    body: JSON.stringify({
      email: user.email,
      amount: String(amountKobo),
      currency: "NGN",
      reference: paymentReference,
      callback_url: getPaystackCallbackUrl(),
      metadata: {
        app: "gleenc",
        purpose,
        targetId,
        userId: user.id,
        userName: user.name || "",
      },
    }),
  });

  if (response?.data?.reference !== paymentReference || !isPaystackAuthorizationUrl(response?.data?.authorization_url)) {
    throw new HttpError(502, "Paystack did not return a payment checkout link.");
  }

  return {
    authorizationUrl: response.data.authorization_url,
    accessCode: response.data.access_code || "",
  };
}

function insertPaymentTransaction({
  paymentReference,
  provider,
  purpose,
  orderId,
  usedOrderId,
  subscriptionId,
  userId,
  amountKobo,
  authorizationUrl,
  metadata = {},
}) {
  const now = nowIso();

  db.prepare(`
    INSERT INTO payment_transactions (
      id,
      reference,
      provider,
      purpose,
      order_id,
      used_order_id,
      subscription_id,
      user_id,
      amount_kobo,
      currency,
      status,
      authorization_url,
      provider_reference,
      metadata,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'NGN', 'initialized', ?, '', ?, ?, ?)
  `).run(
    createId("pay"),
    paymentReference,
    provider,
    purpose,
    orderId,
    usedOrderId,
    subscriptionId,
    userId,
    amountKobo,
    authorizationUrl,
    JSON.stringify(metadata),
    now,
    now,
  );
}

function getStoreOrderForPayment(userId, orderId, { payAtDelivery = false } = {}) {
  const order = db
    .prepare("SELECT * FROM orders WHERE id = ? AND buyer_id = ?")
    .get(orderId, userId);

  if (!order) {
    throw new HttpError(404, "Order was not found.");
  }

  if (order.payment_status === "paid") {
    throw new HttpError(422, "This order has already been paid.");
  }

  if (order.payment_method === "pay_on_delivery" && !payAtDelivery) {
    throw new HttpError(422, "Use the Pay at Delivery payment step after the seller confirms this order.");
  }

  if (
    payAtDelivery &&
    (order.payment_method !== "pay_on_delivery" ||
      !["seller_confirmed", "ready_for_delivery", "out_for_delivery"].includes(order.status))
  ) {
    throw new HttpError(422, "Pay at Delivery can only open after seller confirmation or rider pickup.");
  }

  const payableStatuses = new Set([
    "pending_payment",
    "seller_confirmed",
    "processing",
    "ready_for_delivery",
    "out_for_delivery",
  ]);

  if (!payableStatuses.has(order.status)) {
    throw new HttpError(422, "This order is not awaiting payment.");
  }

  if (Number(order.total_kobo || 0) <= 0) {
    throw new HttpError(422, "Payment amount must be greater than zero.");
  }

  return order;
}

function getUsedOrderForPayment(userId, orderId) {
  const order = db
    .prepare("SELECT * FROM used_market_orders WHERE id = ? AND buyer_id = ?")
    .get(orderId, userId);

  if (!order) {
    throw new HttpError(404, "Used Market order was not found.");
  }

  if (order.payment_status === "paid") {
    throw new HttpError(422, "This used order has already been paid.");
  }

  if (order.status !== "pending_payment") {
    throw new HttpError(422, "This protected order is not awaiting payment.");
  }

  if (Number(order.total_kobo || 0) <= 0) {
    throw new HttpError(422, "Payment amount must be greater than zero.");
  }

  return order;
}

function insertOrderEvent(orderId, status, label, note = "") {
  db.prepare(`
    INSERT INTO order_events (id, order_id, status, label, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(createId("evt"), orderId, status, label, note, nowIso());
}

function clearPurchasedCartLines(row) {
  if (!row?.order_id || !row?.user_id) return;

  const productIds = db
    .prepare("SELECT product_id FROM order_items WHERE order_id = ?")
    .all(row.order_id)
    .map((item) => item.product_id)
    .filter(Boolean);

  if (!productIds.length) return;

  const placeholders = productIds.map(() => "?").join(", ");

  db.prepare(`
    DELETE FROM cart_items
    WHERE user_id = ?
      AND product_id IN (${placeholders})
  `).run(row.user_id, ...productIds);
}

function insertUsedOrderEvent(orderId, status, label, note = "") {
  db.prepare(`
    INSERT INTO used_market_order_events (id, order_id, status, label, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(createId("uev"), orderId, status, label, note, nowIso());
}

function markStoreOrderPaid(row) {
  if (!row.order_id) return;

  const order = db
    .prepare("SELECT * FROM orders WHERE id = ? AND buyer_id = ?")
    .get(row.order_id, row.user_id);

  if (!order) {
    throw new HttpError(404, "Order connected to this payment was not found.");
  }

  if (order.payment_status === "paid") {
    return;
  }

  const now = nowIso();
  const nextStatus = order.status === "pending_payment" ? "paid" : order.status;
  const nextStage4Status =
    order.payment_method === "pay_on_delivery"
      ? "pay_at_delivery_paid"
      : "paid";

  db.prepare(`
    UPDATE orders
    SET status = ?,
        payment_status = 'paid',
        stage4_payment_status = 'paid',
        stage4_status = ?,
        delivery_status = CASE
          WHEN delivery_status = 'out_for_delivery' THEN 'buyer_code_unlocked'
          ELSE delivery_status
        END,
        payout_status = 'on_hold',
        updated_at = ?
    WHERE id = ?
  `).run(nextStatus, nextStage4Status, now, order.id);

  db.prepare(`
    UPDATE rider_assignments
    SET payment_status = 'paid',
        payment_confirmed_at = COALESCE(payment_confirmed_at, ?),
        updated_at = ?
    WHERE order_type = 'store_order' AND order_id = ?
  `).run(now, now, order.id);

  insertOrderEvent(
    order.id,
    "paid",
    "Payment confirmed",
    `Paystack payment verified. Reference: ${row.reference}`,
  );
  clearPurchasedCartLines(row);
  ensurePayoutForStoreOrder(order.id);

}

function markUsedOrderPaid(row) {
  if (!row.used_order_id) return;

  const order = db
    .prepare("SELECT * FROM used_market_orders WHERE id = ? AND buyer_id = ?")
    .get(row.used_order_id, row.user_id);

  if (!order) {
    throw new HttpError(404, "Used Market order connected to this payment was not found.");
  }

  if (order.payment_status === "paid") {
    return;
  }

  const now = nowIso();

  db.prepare(`
    UPDATE used_market_orders
    SET status = 'paid',
        payment_status = 'paid',
        stage4_payment_status = 'paid',
        stage4_status = 'paid',
        payout_status = 'on_hold',
        updated_at = ?
    WHERE id = ?
  `).run(now, order.id);

  db.prepare(`
    UPDATE rider_assignments
    SET payment_status = 'paid',
        payment_confirmed_at = COALESCE(payment_confirmed_at, ?),
        updated_at = ?
    WHERE order_type = 'used_order' AND order_id = ?
  `).run(now, now, order.id);

  db.prepare(`
    UPDATE used_listings
    SET status = CASE
          WHEN COALESCE(reserved_quantity, 0) >= COALESCE(quantity, 1) THEN 'sold'
          ELSE 'active'
        END,
        updated_at = ?
    WHERE id = ?
  `).run(now, order.listing_id);

  insertUsedOrderEvent(
    order.id,
    "paid",
    "Payment recorded",
    `Paystack protected payment verified. Reference: ${row.reference}`,
  );
  ensurePayoutForUsedOrder(order.id);
}

function applySuccessfulPayment(row, providerResponse = {}) {
  if (row.purpose === "store_order") {
    markStoreOrderPaid(row);
    return;
  }

  if (row.purpose === "used_order") {
    markUsedOrderPaid(row);
    return;
  }

  if (row.purpose === "seller_subscription") {
    renewSellerSubscriptionFromPayment(row.user_id, row.reference, {
      paidAt: providerResponse?.data?.paid_at || providerResponse?.data?.paidAt || nowIso(),
      amountKobo: row.amount_kobo,
      note: `Paystack seller subscription payment verified. Reference: ${row.reference}`,
    });
    return;
  }

  throw new HttpError(422, "Payment purpose is not supported.");
}

function internalStatusFromPaystackStatus(providerStatus) {
  if (providerStatus === "success") return "paid";
  if (providerStatus === "abandoned") return "cancelled";
  if (providerStatus === "failed" || providerStatus === "reversed") return "failed";
  return "initialized";
}

function updatePaymentFromProvider(row, providerResponse, internalStatus) {
  const data = providerResponse?.data || {};
  const providerStatus = String(data.status || "");
  const providerReference = String(data.id || data.reference || row.provider_reference || "");
  const now = nowIso();

  db.prepare(`
    UPDATE payment_transactions
    SET status = ?,
        provider_reference = ?,
        metadata = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    internalStatus,
    providerReference,
    stringifyMetadata(row, {
      providerStatus,
      gatewayResponse: data.gateway_response || "",
      channel: data.channel || "",
      paidAt: data.paid_at || null,
      verifiedAt: now,
      // Do not persist full provider responses (card authorizations and customer PII).
    }),
    now,
    row.id,
  );
}

function recordPaymentEvent({ row = null, reference = "", eventType, providerStatus = "", payload = {} }) {
  db.prepare(`
    INSERT INTO payment_events (
      id, payment_id, reference, event_type, provider, provider_status, raw_payload, created_at
    ) VALUES (?, ?, ?, ?, 'paystack', ?, ?, ?)
  `).run(
    createId("pev"),
    row?.id || null,
    reference || row?.reference || "",
    eventType,
    providerStatus,
    JSON.stringify({event:eventType,reference:reference || row?.reference || "",status:providerStatus}),
    nowIso(),
  );
}

function rawPayloadHash(rawBody, payload) {
  const body = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(
        typeof rawBody === "string" && rawBody
          ? rawBody
          : JSON.stringify(payload || {}),
        "utf8",
      );

  return crypto.createHash("sha256").update(body).digest("hex");
}

function reserveWebhookEvent({ provider, eventId, reference = "", rawBody = null, payload = {} }) {
  const cleanEventId = clean(eventId, 240);

  if (!cleanEventId) {
    throw new HttpError(422, "Webhook event ID is required.");
  }

  const result = db.prepare(`
    INSERT INTO processed_webhook_events (
      id, provider, event_id, reference, payload_hash, processed_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, event_id) DO NOTHING
  `).run(
    createId("whk"),
    provider,
    cleanEventId,
    clean(reference, 240),
    rawPayloadHash(rawBody, payload),
    nowIso(),
  );

  return result.changes === 0;
}

function verifyPaystackWebhookSignature(rawBody, signature) {
  if (!env.paystackSecretKey) return false;
  const body = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody || ""), "utf8");
  const expected = crypto
    .createHmac("sha512", env.paystackSecretKey)
    .update(body)
    .digest("hex");

  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature || "")));
  } catch {
    return false;
  }
}

function relatedParticipants(row) {
  const order=row.order_id ? db.prepare("SELECT seller_id FROM orders WHERE id=?").get(row.order_id) :
    row.used_order_id ? db.prepare("SELECT seller_id FROM used_market_orders WHERE id=?").get(row.used_order_id) : null;
  const earners=row.order_id ? db.prepare("SELECT seller_id FROM earning_payouts WHERE order_id=?").all(row.order_id).map(x=>x.seller_id) : [];
  return [row.user_id,order?.seller_id,...earners];
}
function legacyIncident(row, kind) {
  const created=db.prepare("INSERT INTO shared_payment_incidents(reference,kind,target_id,created_at) VALUES(?,?,?,?) ON CONFLICT(reference,kind) DO NOTHING").run(row.reference,kind,row.id,nowIso());
  if (!created.changes) return;
  for(const who of new Set(relatedParticipants(row).filter(Boolean))) {
    db.prepare("INSERT INTO shared_wallet_holds(user_id,reason,created_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET reason=excluded.reason WHERE shared_wallet_holds.reason='seller_refund_liability'").run(who,"Legacy payment requires finance reconciliation",nowIso());
    notify(who,"payment",row.id,"",{status:"financial_review"});
  }
  if(row.order_id) {
    db.prepare("UPDATE payouts SET status='blocked',hold_reason='Payment requires financial review',updated_at=? WHERE order_id=? AND status NOT IN ('released','refunded')").run(nowIso(),row.order_id);
    db.prepare("UPDATE earning_payouts SET status='blocked',hold_reason='Payment requires financial review',updated_at=? WHERE order_id=? AND status<>'released'").run(nowIso(),row.order_id);
  }
}
function applyCanonicalPayment(row, response, dispute=false) {
  const data=response.data;
  assertPaystackTransactionMatches(row,data);
  return transaction(()=>{
    lockUsers(relatedParticipants(row));
    const current=findPaymentByReference(row.reference);
    if(!current || current.provider!=="paystack") throw new HttpError(409,"Payment reference changed.");
    if(dispute || data.status==="reversed") {
      legacyIncident(current,dispute?"legacy_charge_disputed":"legacy_charge_reversed");
      return current;
    }
    if(current.status==="paid" || db.prepare("SELECT 1 FROM shared_payment_incidents WHERE reference=?").get(current.reference)) return current;
    if(data.status==="success") {
      // Serialize with cancellation/fulfilment changes, not just competing callbacks.
      if(current.order_id)db.prepare("UPDATE orders SET updated_at=updated_at WHERE id=?").run(current.order_id);
      else if(current.used_order_id)db.prepare("UPDATE used_market_orders SET updated_at=updated_at WHERE id=?").run(current.used_order_id);
      const target=current.order_id ? db.prepare("SELECT payment_status,status,total_kobo FROM orders WHERE id=? AND buyer_id=?").get(current.order_id,current.user_id) :
        current.used_order_id ? db.prepare("SELECT payment_status,status,total_kobo FROM used_market_orders WHERE id=? AND buyer_id=?").get(current.used_order_id,current.user_id) : null;
      const unsafeTarget=current.purpose!=="seller_subscription" && (!target || target.payment_status==="paid" || target.payment_status==="refunded" || ["cancelled","disputed"].includes(target.status) || Number(target.total_kobo)!==Number(current.amount_kobo));
      const newerSubscription=current.purpose==="seller_subscription" && db.prepare("SELECT 1 FROM payment_transactions WHERE user_id=? AND purpose='seller_subscription' AND status='paid' AND id<>? AND created_at>=?").get(current.user_id,current.id,current.created_at);
      if(unsafeTarget || newerSubscription) legacyIncident(current,"legacy_duplicate_or_late_charge");
      else applySuccessfulPayment(current,response);
      updatePaymentFromProvider(current,response,"paid");
    } else if(["failed","abandoned"].includes(data.status)) {
      updatePaymentFromProvider(current,response,internalStatusFromPaystackStatus(data.status));
    }
    return findPaymentByReference(current.reference);
  });
}
async function verifyPaymentRow(row) {
  if (row.provider === "local") {
    if (env.isProduction || env.paymentProvider!=="local") throw new HttpError(403,"Local payment verification is disabled.");
    return transaction(()=>{
      lockUsers(relatedParticipants(row));
      const current=findPaymentByReference(row.reference);
      if(current.status==="paid") return current;
      if(current.status!=="initialized") throw new HttpError(409,"Payment is not payable.");
      applySuccessfulPayment(current,{data:{status:"success",paid_at:nowIso()}});
      updatePaymentFromProvider(current,{data:{status:"success"}},"paid");
      return findPaymentByReference(current.reference);
    });
  }
  if (row.provider !== "paystack") throw new HttpError(422,"Unsupported payment provider.");
  // A verified historical paid record remains available during an outage.
  let response;
  try {response=await paystackRequest("/transaction/verify/"+encodeURIComponent(row.reference),{method:"GET"});}
  catch(error){if(row.status==="paid")return findPaymentByReference(row.reference);throw error;}
  return applyCanonicalPayment(row,response);
}

export async function initializePayment(userId, input) {
  if(input?.purpose === "used_order") throw new HttpError(410, "Used Market is no longer available.");
  const user = findUser(userId);
  const purpose = clean(input?.purpose, 80);
  const targetId = clean(input?.targetId || input?.orderId || input?.usedOrderId, 160);

  if (!["store_order", "used_order", "seller_subscription"].includes(purpose)) {
    throw new HttpError(422, "Payment purpose is not supported.");
  }

  if (!targetId && purpose !== "seller_subscription") {
    throw new HttpError(422, "Payment target is required.");
  }

  let amountKobo = 0;
  let orderId = null;
  let usedOrderId = null;
  let subscriptionId = null;
  let prefix = "GLK-PAY";

  if (purpose === "store_order") {
    const order = getStoreOrderForPayment(userId, targetId, {
      payAtDelivery: Boolean(input?.payAtDelivery),
    });
    orderId = order.id;
    amountKobo = order.total_kobo;
    prefix = "GLK-PAY";
  }

  if (purpose === "used_order") {
    const order = getUsedOrderForPayment(userId, targetId);
    usedOrderId = order.id;
    amountKobo = order.total_kobo;
    prefix = "GUM-PAY";
  }

  if (purpose === "seller_subscription") {
    if (user.role !== "seller") {
      throw new HttpError(403, "Only seller accounts can activate seller subscriptions.");
    }

    const subscription = assertSellerSubscriptionCanStartCheckout(userId);
    const store = findStoreForSeller(userId);
    subscriptionId = subscription.id || null;
    amountKobo = subscription.amountKobo || env.sellerMonthlyFeeKobo;
    prefix = "GLK-SUB";

    if (!store) {
      throw new HttpError(422, "Complete your seller profile before activating a subscription.");
    }
  }

  const provider = env.paymentProvider || "local";
  if (env.isProduction && provider!=="paystack") throw new HttpError(503,"Production payments must use Paystack verification.");
  if (!Number.isSafeInteger(Number(amountKobo)) || Number(amountKobo)<=0) throw new HttpError(422,"Invalid payment amount.");
  const target=targetId || subscriptionId || userId;
  // Claim the local reference before any non-transactional provider request.
  const attempt=transaction(()=>{
    lockUsers([userId]);
    findUser(userId);
    if (purpose==="store_order" && Number(getStoreOrderForPayment(userId,orderId,{payAtDelivery:Boolean(input?.payAtDelivery)}).total_kobo)!==Number(amountKobo))throw new HttpError(409,"Order total changed.");
    else if(purpose==="used_order" && Number(getUsedOrderForPayment(userId,usedOrderId).total_kobo)!==Number(amountKobo))throw new HttpError(409,"Order total changed.");
    if(purpose==="seller_subscription")assertSellerSubscriptionCanStartCheckout(userId);
    const existing=purpose==="seller_subscription" ?
      db.prepare("SELECT * FROM payment_transactions WHERE user_id=? AND purpose=? AND status='initialized' ORDER BY created_at DESC LIMIT 1").get(userId,purpose) :
      db.prepare("SELECT * FROM payment_transactions WHERE user_id=? AND purpose=? AND (order_id=? OR used_order_id=?) AND status IN ('initialized','paid') ORDER BY created_at DESC LIMIT 1").get(userId,purpose,orderId||"",usedOrderId||"");
    if(existing) {
      if(existing.provider!==provider || Number(existing.amount_kobo)!==Number(amountKobo)) throw new HttpError(409,"Existing payment needs financial review.");
      return {row:existing,start:false};
    }
    const paymentReference=reference(prefix);
    insertPaymentTransaction({paymentReference,provider,purpose,orderId,usedOrderId,subscriptionId,userId,amountKobo,authorizationUrl:provider==="local"?createLocalAuthorizationUrl(paymentReference):"",metadata:{targetId:target,expectedAmountKobo:amountKobo,initializedAt:nowIso()}});
    return {row:findPaymentByReference(paymentReference),start:true};
  });
  let row=attempt.row;
  if(provider==="local" || row.status==="paid")return serializePayment(row);
  let start=attempt.start;
  if(!start && !row.authorization_url) {
    // Resume the same reference only after the provider confirms it does not
    // exist and the original request has had time to finish.
    try {return serializePayment(await verifyPaymentRow(row));}
    catch(error) {
      if(!error.providerMissing || Date.now()-Date.parse(row.updated_at)<60_000) throw error;
      start=!!db.prepare("UPDATE payment_transactions SET updated_at=? WHERE id=? AND status='initialized' AND authorization_url='' AND updated_at=?").run(nowIso(),row.id,row.updated_at).changes;
    }
  }
  if(!start)return serializePayment(findPaymentByReference(row.reference));
  const result=await initializeWithPaystack({user,paymentReference:row.reference,amountKobo,purpose,targetId:target});
  db.prepare("UPDATE payment_transactions SET authorization_url=?,updated_at=? WHERE id=? AND status='initialized' AND authorization_url=''").run(result.authorizationUrl,nowIso(),row.id);
  return serializePayment(findPaymentByReference(row.reference));
}

export async function initializePayAtDeliveryPayment(userId, orderId) {
  throw new HttpError(410, "Payment on delivery has been removed. Pay at checkout.");
  const order = db
    .prepare("SELECT * FROM orders WHERE id = ? AND buyer_id = ?")
    .get(clean(orderId, 160), userId);

  if (!order) throw new HttpError(404, "Order was not found.");
  if (order.payment_method !== "pay_on_delivery") {
    throw new HttpError(422, "This order was not created as Pay at Delivery.");
  }
  if (order.payment_status === "paid") {
    throw new HttpError(422, "This order has already been paid.");
  }
  if (!["seller_confirmed", "ready_for_delivery", "out_for_delivery"].includes(order.status)) {
    throw new HttpError(422, "Pay at Delivery can only open after seller confirmation/rider pickup.");
  }

  return initializePayment(userId, {
    purpose: "store_order",
    targetId: order.id,
    payAtDelivery: true,
  });
}

export async function verifyPayment(userId, paymentReference) {
  const row = findPaymentByReference(clean(paymentReference, 200));

  if (!row) {
    throw new HttpError(404, "Payment reference was not found.");
  }

  if (row.user_id !== userId) {
    throw new HttpError(403, "This payment does not belong to your account.");
  }

  if (row.purpose === "seller_subscription") {
    const user = findUser(userId);
    if (user.role !== "seller") {
      throw new HttpError(403, "Seller subscription payments require a seller account.");
    }
  }

  return serializePayment(await verifyPaymentRow(row), { includeSummary: true });
}

export async function verifyPublicPayment(paymentReference, viewerUserId = "") {
  const row = findPaymentByReference(clean(paymentReference, 200));

  if (!row) {
    throw new HttpError(404, "Payment reference was not found.");
  }

  const isOwner = Boolean(viewerUserId && row.user_id === viewerUserId);
  if(row.provider==="local" && !isOwner) throw new HttpError(404,"Payment reference was not found.");
  const payment = await verifyPaymentRow(row);

  const view=serializePayment(payment,{publicView:true,includeSummary:payment.status==="paid"&&isOwner});
  if(!isOwner) return {reference:view.reference,status:view.status,providerStatus:view.providerStatus,paymentUnderReview:view.paymentUnderReview,redirectPath:"/orders",successPath:"/orders"};
  return view;
}

export async function handlePaystackWebhook({ rawBody, body, signature }) {
  if (!Buffer.isBuffer(rawBody) || !/^[a-f0-9]{128}$/i.test(signature || "") || !verifyPaystackWebhookSignature(rawBody,signature))
    throw new HttpError(401,"Invalid Paystack webhook signature.");
  const payload=JSON.parse(rawBody.toString("utf8"));
  const eventType=String(payload?.event||"");
  const data=payload?.data||{};
  if(eventType.startsWith("transfer.")) return verifyLegacyTransfer(String(data.reference||""),eventType);
  const dispute=eventType.startsWith("charge.dispute.");
  const ref=clean(dispute?data.transaction?.reference:data.reference,200);
  const row=ref?findPaymentByReference(ref):null;
  if(!row || row.provider!=="paystack" || (!dispute && !["charge.success","charge.reversed"].includes(eventType))) return {received:true,ignored:true};
  // Verify the remote transaction first. Keep deduplication and effects in the
  // same transaction so temporary errors never permanently consume a webhook.
  const canonical=await paystackRequest("/transaction/verify/"+encodeURIComponent(ref),{method:"GET"});
  assertPaystackTransactionMatches(row,canonical.data);
  if(eventType==="charge.success" && !["success","reversed"].includes(canonical.data.status)) throw new HttpError(409,"Payment is not verified.");
  if(eventType==="charge.reversed" && canonical.data.status!=="reversed")throw new HttpError(409,"Payment reversal is awaiting provider confirmation.");
  return transaction(()=>{
    lockUsers(relatedParticipants(row));
    const eventId=crypto.createHash("sha256").update(eventType+":"+ref+":"+String(payload.id||payload.event_id||data.id||"")).digest("hex");
    const duplicate=reserveWebhookEvent({provider:"paystack",eventId,reference:ref,rawBody,payload});
    const payment=applyCanonicalPayment(row,canonical,dispute);
    if(duplicate)return {received:true,duplicate:true};
    recordPaymentEvent({row,reference:ref,eventType,providerStatus:canonical.data.status,payload});
    return {received:true,payment:serializePayment(payment)};
  });
}
