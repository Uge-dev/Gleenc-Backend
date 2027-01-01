import crypto from "node:crypto";
import { z } from "zod";
import { db, transaction } from "../db/database.js";
import { HttpError } from "../lib/http-error.js";
import {
  id,
  now,
  hash,
  json,
  parse,
  lockUsers,
  notify,
  audit,
  page,
} from "./core.js";
import { walletChange, releaseCheckoutStock, changeStock } from "./checkout.js";
import { ownedMedia } from "./media.js";
import { providerRequest } from "./payments.js";
import { verifyProviderRefundRecord } from "./provider-refunds.js";
import { createProductLabels, decryptLabel, hashDeliveryPin } from './package-labels.js';
import { attachPreparationEvidence } from './delivery-evidence.js';
import { payoutEligibleAt } from './escrow-policy.js';
import { assertWalletBalanced, assertEscrowCredit, recordFinanceAttempt, financeRetryBefore, claimProviderRefund } from './finance.js';
import { orderFollowupContact } from './delivery-contact.js';
import { queueWhatsAppArrival } from './whatsapp-delivery.js';
export function ownedOrderV2(userId, orderId, side = "either") {
  const o = db.prepare("SELECT * FROM shared_orders WHERE id=?").get(orderId);
  if (
    !o ||
    (side === "buyer"
      ? o.buyer_id !== userId
      : side === "seller"
        ? o.seller_id !== userId
        : ![o.buyer_id, o.seller_id].includes(userId))
  )
    throw new HttpError(404, "Order not found.");
  return o;
}
const deliveryContactSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(30).regex(/^\+?[\d ()-]+$/).refine(value => {
    const count = value.replace(/\D/g, '').length;
    return count >= 7 && count <= 15;
  }),
}).strict();

function packageProgressView(p, buyer, paid) {
  const details = parse(p.data_json);
  const progressStage = p.status === 'confirmed' ? 'confirmed' :
    details.progressStage || (p.status === 'dispatched' ? 'dispatched' : 'awaiting_availability');
  const contact = details.deliveryContact;
  delete details.deliveryContact;
  // Transport receipts may themselves contain carrier phone numbers.
  if (buyer && !['arrived', 'confirmed'].includes(progressStage)) delete details.receiptId;
  const unlockContact = paid && (!buyer || (progressStage === 'arrived' && p.status === 'dispatched'));
  return {
    progressStage,
    progressEvents: Array.isArray(details.progressEvents) ? details.progressEvents : [],
    ...(unlockContact && contact ? { deliveryContact: contact } : {}),
    details: paid ? details : {},
  };
}

function progressUpdate(details, stage, at = now()) {
  return { ...details, progressStage: stage, progressEvents: [...(details.progressEvents || []), { stage, at }] };
}

function lines(orderId) {
  return db
    .prepare("SELECT * FROM shared_order_lines WHERE order_id=? ORDER BY id")
    .all(orderId);
}
function orderPackages(orderId) {
  return db.prepare("SELECT p.*,l.product_id,l.refund_state FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE l.order_id=? ORDER BY p.id").all(orderId);
}
export function usesOrderBundle(orderId) { return orderPackages(orderId).length > 1; }
function bundleState(orderId) {
  const packages = orderPackages(orderId), orderLines = lines(orderId);
  const required = packages.length > 1;
  const label = required ? db.prepare("SELECT * FROM shared_order_bundles WHERE order_id=?").get(orderId) : null;
  const activeLines = orderLines.filter(l => parse(l.snapshot_json).kind !== 'digital' && l.refund_state !== 'refunded');
  const active = packages.filter(p => activeLines.some(l => p.unit_index === -1 ? l.product_id === p.product_id : l.id === p.line_id));
  const waiting = active.filter(p => p.status !== 'confirmed');
  const covered = activeLines.every(l => active.some(p => p.unit_index === -1 ? p.product_id === l.product_id : p.line_id === l.id));
  const noPendingRefund = activeLines.every(l => !l.refund_state);
  const ready = required && !!label && !label.confirmed_at && covered && noPendingRefund && waiting.length > 0 &&
    waiting.every(p => p.status === 'dispatched' && parse(p.data_json).progressStage === 'arrived' && !parse(p.data_json).pickupDeniedAt);
  return { required,label,activeLines,waiting,ready,allClaimed:ready && waiting.every(p=>!!p.delivery_claimed_at) };
}
export function orderBundleFollowup(orderId) {
  const state = bundleState(orderId);
  return { required:state.required, ready:state.ready, allClaimed:state.allClaimed, products:state.activeLines.map(l=>({id:l.product_id,name:parse(l.snapshot_json).product?.name||'Product',quantity:l.quantity})) };
}
function bundleView(orderId,buyer,paid) {
  const state = bundleState(orderId);
  if (!state.required || !paid) return undefined;
  return { required:true, ready:state.ready, allClaimed:state.allClaimed, generated:!!state.label,
    confirmed:!!state.label?.confirmed_at, products:state.activeLines.map(l=>({id:l.product_id,name:parse(l.snapshot_json).product?.name||'Product',quantity:l.quantity})),
    ...(!buyer && state.label && !state.label.confirmed_at ? {code:decryptLabel(state.label.code_cipher)} : {}) };
}
export function orderView(userId, orderId) {
  const o = ownedOrderV2(userId, orderId),
    buyer = userId === o.buyer_id;
  const orderLines = lines(o.id);
  const bundle = usesOrderBundle(o.id);
  const buyerName = db.prepare("SELECT name FROM users WHERE id=?").get(o.buyer_id)?.name || "Buyer";
  const payment = db.prepare("SELECT status,provider,snapshot_json FROM shared_checkouts WHERE id=?").get(o.checkout_id);
  const address = payment?.status === "paid" ? parse(o.address_json) : {};
  // Buyer contact is private; only Gleenc staff may prepare WhatsApp follow-up.
  if (!buyer) delete address.phone;
  return {
    id: o.id,
    checkoutId: o.checkout_id,
    buyerId: o.buyer_id,
    buyerName,
    sellerId: o.seller_id,
    paymentStatus: payment?.status === "paid" ? "confirmed" : "review_required",
    paymentMethod: payment?.provider === "paystack" ? "Paystack" : "Gleenc wallet",
    amountKobo: Number(o.total_kobo),
    deliveryKobo: Number(o.delivery_kobo),
    status: o.status,
    address,
    deliveryBundle: bundleView(o.id,buyer,payment?.status === "paid"),
    ...(buyer ? { whatsappOptIn: parse(payment?.snapshot_json).deliveryContact?.whatsappOptIn === true, alternatePhone:parse(payment?.snapshot_json).deliveryContact?.alternatePhone || null } : {}),
    createdAt: o.created_at,
    items: orderLines.map((l) => {
      const snapshot = parse(l.snapshot_json);
      delete snapshot.fileIds;
      return {
        lineId: l.id,
        ...snapshot,
        fulfilledAt: l.fulfilled_at,
        inspectionEndsAt: snapshot.kind === 'physical' && l.fulfilled_at ? new Date(Math.max(Date.parse(l.eligible_at || l.fulfilled_at), Date.parse(payoutEligibleAt(snapshot, l.fulfilled_at)))).toISOString() : null,
        payoutReleased: !!db.prepare("SELECT 1 FROM shared_ledger WHERE event_key=?").get("release:" + l.id),
        refundState: l.refund_state,
        packages: db
          .prepare(
            "SELECT * FROM shared_packages WHERE line_id=? ORDER BY unit_index",
          )
          .all(l.id)
          .map((p) => ({
            id: p.id,
            unitIndex: p.unit_index,
            groupQuantity: p.unit_index === -1
              ? orderLines.filter((item) => item.product_id === l.product_id && item.refund_state !== "refunded").reduce((sum, item) => sum + item.quantity, 0)
              : 1,
            coversProduct: p.unit_index === -1,
            status: p.status,
            ...packageProgressView(p, buyer, payment?.status === "paid"),
            confirmedAt: p.confirmed_at,
            ...(!bundle && !buyer && payment?.status === 'paid' ? { code: decryptLabel(p.code_cipher) } : {}),
            ...(!bundle && buyer && payment?.status === 'paid' && p.pin_cipher && p.status === 'dispatched' && parse(p.data_json).progressStage === 'arrived' ? { deliveryPin: decryptLabel(p.pin_cipher) } : {}),
          })),
      };
    }),
  };
}
export function listOrdersV2(userId, query = {}) {
  const p = page(query),
    seller = query.side === "sales";
  return db
    .prepare(
      `SELECT id FROM shared_orders WHERE ${seller ? "seller_id" : "buyer_id"}=? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(userId, p.limit, p.offset)
    .map((o) => orderView(userId, o.id));
}
export function stopOrderWhatsApp(userId, orderId) {
  return transaction(() => {
    const order = ownedOrderV2(userId, orderId, 'buyer');
    lockUsers([order.buyer_id, order.seller_id]);
    const checkout = db.prepare('SELECT snapshot_json FROM shared_checkouts WHERE id=?').get(order.checkout_id);
    const snapshot = parse(checkout.snapshot_json);
    if (snapshot.deliveryContact?.whatsappOptIn) {
      snapshot.deliveryContact.whatsappOptIn = false;
      db.prepare('UPDATE shared_checkouts SET snapshot_json=? WHERE id=?').run(json(snapshot),order.checkout_id);
      db.prepare("UPDATE shared_delivery_response_links SET used_at=?,result='opted_out' WHERE order_id IN (SELECT id FROM shared_orders WHERE checkout_id=?) AND used_at IS NULL").run(now(),order.checkout_id);
      audit(userId,'delivery-whatsapp-opt-out',order.checkout_id);
    }
    return orderView(userId,orderId);
  });
}
export function prepareOrder(userId, orderId) {
  return transaction(() => {
    let o = ownedOrderV2(userId, orderId, "seller");
    lockUsers([o.buyer_id, o.seller_id]);
    o = ownedOrderV2(userId, orderId, "seller");
    if (!["paid", "processing", "dispatched"].includes(o.status))
      throw new HttpError(409, "Only a paid active order can be prepared.");
    createProductLabels(o.id);
    db.prepare(
      "UPDATE shared_orders SET status='processing' WHERE id=? AND status='paid'",
    ).run(o.id);
    audit(userId, "prepare-order", o.id);
    return orderView(userId, o.id);
  });
}
export function updateDeliveryProgress(userId, orderId, packageId, body) {
  const data = z.object({
    stage: z.enum(['available', 'unavailable', 'packed', 'arrived']),
    preparationEvidence:z.object({unboxedPhotoId:z.string().max(140).optional(),boxedPhotoId:z.string().max(140).optional(),packingVideoId:z.string().max(140).optional()}).strict().optional(),
    destination: z.string().trim().max(500).optional(),
    pickupInstructions: z.string().trim().max(500).optional(),
    pickupDeadline: z.string().datetime({ offset: true }).optional(),
    deliveryContact: deliveryContactSchema.optional(),
  }).strict().parse(body);
  return transaction(() => {
    const order = ownedOrderV2(userId, orderId, 'seller');
    lockUsers([order.buyer_id, order.seller_id]);
    if (db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(order.checkout_id)?.status !== 'paid')
      throw new HttpError(409, 'Payment must be confirmed before updating delivery.');
    const pkg = db.prepare("SELECT p.*,l.product_id,l.refund_state FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE p.id=? AND l.order_id=?").get(packageId, orderId);
    if (!pkg || !['prepared', 'dispatched'].includes(pkg.status))
      throw new HttpError(409, 'This delivery cannot be updated.');
    const active = pkg.unit_index === -1
      ? lines(orderId).some(line => line.product_id === pkg.product_id && !line.refund_state)
      : !pkg.refund_state;
    if (!active) throw new HttpError(409, 'No active items remain in this shipment.');
    const details = parse(pkg.data_json);
    const current = details.progressStage || (pkg.status === 'dispatched' ? 'dispatched' : 'awaiting_availability');
    if (current === data.stage) return orderView(userId, orderId);
    const allowed = {
      awaiting_availability: ['available', 'unavailable'],
      unavailable: ['available'],
      available: ['packed', 'unavailable'],
      packed: ['unavailable'],
      dispatched: ['arrived'],
    };
    if (!(allowed[current] || []).includes(data.stage))
      throw new HttpError(409, 'Complete the preceding delivery step first.');
    if (data.stage === 'arrived') {
      if (pkg.status !== 'dispatched' || !data.destination)
        throw new HttpError(422, 'Enter the actual arrival location.');
      if (!details.deliveryContact && !data.deliveryContact)
        throw new HttpError(422, 'Add a delivery contact before recording arrival.');
      if (details.method === 'transport' && (!data.pickupInstructions || !data.pickupDeadline || Date.parse(data.pickupDeadline) <= Date.now()))
        throw new HttpError(422, 'Add collection instructions and a future pickup deadline.');
    } else if (data.destination || data.pickupInstructions || data.pickupDeadline || data.deliveryContact) {
      throw new HttpError(422, 'Arrival details can only be recorded at arrival.');
    }
    const { stage, preparationEvidence, ...arrival } = data;
    const proofs=attachPreparationEvidence(userId,pkg.id,stage,details.preparationEvidence||{},preparationEvidence||{});
    const updated = progressUpdate({ ...details, ...arrival, preparationEvidence:stage==='unavailable'?{}:proofs }, stage);
    db.prepare("UPDATE shared_packages SET data_json=? WHERE id=?").run(json(updated), pkg.id);
    if (stage === 'available' || stage === 'packed')
      db.prepare("UPDATE shared_orders SET status='processing' WHERE id=? AND status='paid'").run(order.id);
    notify(order.buyer_id, 'delivery', pkg.id + ':' + stage, userId, { orderId, packageId, status: stage });
    if (stage === 'arrived') queueWhatsAppArrival(orderId,pkg.id);
    audit(userId, 'delivery-progress-' + stage, pkg.id);
    return orderView(userId, orderId);
  });
}

export function dispatchV2(userId, orderId, packageId, body) {
  const data = z
    .object({
      method: z.enum(["personal", "transport"]),
      transportName: z.string().trim().max(120).default(""),
      trackingReference: z.string().trim().max(120).default(""),
      expectedArrival: z.string().datetime({ offset: true }),
      receiptId: z.string().max(140).optional(),
      deliveryContact: deliveryContactSchema.optional(),
    })
    .strict()
    .parse(body);
  if (Date.parse(data.expectedArrival) <= Date.now()) throw new HttpError(422, 'Expected arrival must be in the future.');
  if (data.receiptId) ownedMedia(userId, [data.receiptId], ["receipt"]);
  if (
    data.method === "transport" &&
    (!data.receiptId || !data.trackingReference || !data.transportName)
  )
    throw new HttpError(
      422,
      "Add transport details and private receipt proof.",
    );
  return transaction(() => {
    let o = ownedOrderV2(userId, orderId, "seller");
    lockUsers([o.buyer_id, o.seller_id]);
    o = ownedOrderV2(userId, orderId, "seller");
    const p = db
      .prepare(
        "SELECT p.*,l.refund_state,l.product_id FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE p.id=? AND l.order_id=?",
      )
      .get(packageId, o.id);
    const activeGroup = p?.unit_index === -1 && lines(o.id).some((line) => line.product_id === p.product_id && line.refund_state !== "refunded");
    if (
      !p ||
      p.status !== "prepared" ||
      (p.unit_index === -1 ? !activeGroup : !!p.refund_state) ||
      !["paid", "processing", "dispatched"].includes(o.status)
    )
      throw new HttpError(409, "This package cannot be dispatched.");
    if (db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(o.checkout_id)?.status !== 'paid')
      throw new HttpError(409, 'Payment must be confirmed before dispatch.');
    const details = parse(p.data_json);
    if (details.progressStage !== 'packed')
      throw new HttpError(409, 'Confirm availability and packing before dispatch.');
    if (!data.deliveryContact)
      throw new HttpError(422, 'Add the rider or transport contact before dispatch.');
    const dispatchedAt = now();
    const next = { ...details, ...data, dispatchedAt };
    const updated = progressUpdate(next, 'dispatched', dispatchedAt);
    db.prepare(
      "UPDATE shared_packages SET status='dispatched',data_json=? WHERE id=? AND status='prepared'",
    ).run(json(updated), p.id);
    db.prepare("UPDATE shared_orders SET status='dispatched' WHERE id=?").run(
      o.id,
    );
    notify(o.buyer_id, "delivery", p.id + ":dispatched", userId, {
      orderId: o.id,
      packageId: p.id,
      status: "dispatched",
    });
    audit(userId, "dispatch", p.id);
    return orderView(userId, o.id);
  });
}
export function markDeliveredV2(userId, orderId, packageId, body) {
  const data = z.object({ proofId: z.string().min(1).max(140).optional() }).strict().parse(body);
  if (data.proofId) ownedMedia(userId, [data.proofId], ['evidence', 'receipt']);
  return transaction(() => {
    const order = ownedOrderV2(userId, orderId, 'seller');
    lockUsers([order.buyer_id, order.seller_id]);
    const pkg = db.prepare('SELECT p.*,l.product_id,l.refund_state FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE p.id=? AND l.order_id=?').get(packageId, orderId);
    if (!pkg || pkg.status !== 'dispatched') throw new HttpError(409, 'Dispatch this product before marking it delivered.');
    if (db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(order.checkout_id)?.status !== 'paid' ||
        !(pkg.unit_index === -1 ? lines(orderId).some(l => l.product_id === pkg.product_id && !l.refund_state) : !pkg.refund_state))
      throw new HttpError(409, 'This product is not an active paid delivery.');
    const details = parse(pkg.data_json);
    if (details.deliveryClaimedAt) return orderView(userId, orderId);
    if (details.progressStage && details.progressStage !== 'arrived')
      throw new HttpError(409, 'Record arrival before reporting delivery.');
    const claimedAt = now();
    db.prepare('UPDATE shared_packages SET data_json=?,delivery_claimed_at=? WHERE id=?').run(json({ ...details, deliveryClaimedAt: claimedAt, proofId: data.proofId || null }), claimedAt, pkg.id);
    notify(order.buyer_id, 'delivery', pkg.id + ':awaiting_confirmation', userId, { orderId, packageId, status: 'awaiting_confirmation' });
    audit(userId, 'delivery-claimed', pkg.id);
    return orderView(userId, orderId);
  });
}

export function flagUnconfirmedDeliveries() {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const pending = db.prepare("SELECT p.id,p.line_id,p.data_json,o.buyer_id,o.seller_id,o.id AS order_id FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id JOIN shared_orders o ON o.id=l.order_id WHERE p.status='dispatched' AND p.confirmed_at IS NULL AND p.delivery_claimed_at IS NOT NULL AND p.delivery_claimed_at<=? AND NOT EXISTS (SELECT 1 FROM shared_issues i WHERE i.line_id=p.line_id AND i.kind='delivery_review') ORDER BY p.delivery_claimed_at LIMIT 100").all(cutoff);
  for (const pkg of pending) {
    transaction(() => {
      if (parse(pkg.data_json).pickupDeniedAt || db.prepare('SELECT id FROM shared_issues WHERE line_id=? AND kind=?').get(pkg.line_id, 'delivery_review')) return;
      const issueId = id('issue');
      const proofId = parse(pkg.data_json).proofId;
      db.prepare('INSERT INTO shared_issues(id,line_id,buyer_id,kind,reason,evidence_json,status,resolution,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(issueId, pkg.line_id, pkg.buyer_id, 'delivery_review', `Seller reported delivery for package ${pkg.id}; buyer has not confirmed within 24 hours.`, json(proofId ? [proofId] : []), 'open', '', now());
      notify(pkg.seller_id, 'delivery-review', issueId, pkg.buyer_id, { orderId: pkg.order_id, packageId: pkg.id });
      audit(pkg.seller_id, 'delivery-manual-review', pkg.id);
    });
  }
}
// Internal transition: callers must already have authorized the package, buyer and payment.
function completePackageReceipt(userId, o, p, details, method) {
    const fulfilledAt = now();
    db.prepare(
      "UPDATE shared_packages SET status='confirmed',confirmed_by=?,confirmed_at=?,data_json=? WHERE id=? AND status='dispatched'",
    ).run(userId, fulfilledAt, json(progressUpdate(details, 'confirmed', fulfilledAt)), p.id);
    db.prepare("UPDATE shared_issues SET status='resolved',resolution=? WHERE line_id=? AND kind='delivery_review' AND status='open'").run(json({ decision: 'buyer_confirmed', method }), p.line_id);
    if (p.unit_index === -1) {
      for (const line of lines(o.id).filter((item) => item.product_id === p.product_id && item.refund_state !== "refunded")) {
        db.prepare("UPDATE shared_order_lines SET fulfilled_at=?,eligible_at=? WHERE id=? AND fulfilled_at IS NULL").run(
          fulfilledAt,
          payoutEligibleAt(parse(line.snapshot_json), fulfilledAt),
          line.id,
        );
      }
    } else {
      const siblings = db.prepare("SELECT status FROM shared_packages WHERE line_id=?").all(p.line_id);
      const line = db.prepare("SELECT quantity,snapshot_json FROM shared_order_lines WHERE id=?").get(p.line_id);
      if (siblings.length === line.quantity && siblings.every((s) => s.status === "confirmed"))
        db.prepare("UPDATE shared_order_lines SET fulfilled_at=?,eligible_at=? WHERE id=?").run(
          fulfilledAt,
          payoutEligibleAt(parse(line.snapshot_json), fulfilledAt),
          p.line_id,
        );
    }
    if (
      lines(o.id).every((l) => l.fulfilled_at || l.refund_state === "refunded")
    )
      db.prepare("UPDATE shared_orders SET status='completed' WHERE id=?").run(
        o.id,
      );
    notify(o.seller_id, "delivery-confirmed", p.id, userId, { orderId: o.id, packageId: p.id });
    if (method !== "qr") notify(o.buyer_id, "delivery", p.id + ":confirmed", userId, { orderId: o.id, packageId: p.id, status: "confirmed" });
    audit(userId, 'receipt-verified-' + method, p.id);
}

export function respondToPickup(userId, orderId, packageId, body, method = 'app') {
  const { received } = z.object({ received: z.boolean() }).strict().parse(body);
  return transaction(() => {
    const o = ownedOrderV2(userId, orderId, 'buyer');
    lockUsers([o.buyer_id, o.seller_id]);
    const p = db.prepare("SELECT p.*,l.refund_state,l.product_id FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE p.id=? AND l.order_id=?").get(packageId, o.id);
    if (!p || p.status !== 'dispatched' || !p.delivery_claimed_at || p.confirmed_at)
      throw new HttpError(409, 'There is no pending pickup confirmation for this product.');
    const details = parse(p.data_json);
    if (details.progressStage !== 'arrived' || db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(o.checkout_id)?.status !== 'paid')
      throw new HttpError(409, 'The seller must record arrival and pickup first.');
    const active = lines(o.id).filter(l => (p.unit_index === -1 ? l.product_id === p.product_id : l.id === p.line_id) && !l.refund_state);
    if (!active.length) throw new HttpError(409, 'No active products remain.');
    const bundle = bundleState(o.id);
    if (bundle.required) {
      if (!bundle.allClaimed) throw new HttpError(409,'Confirm collection of all products in the seller order first.');
      if (received) completeBundleReceipt(userId,o,bundle,method+'-order');
      else {
        for (const item of bundle.waiting) {
          db.prepare("UPDATE shared_packages SET data_json=? WHERE id=?").run(json({...parse(item.data_json),pickupDeniedAt:now()}),item.id);
          notify(o.seller_id,'delivery',item.id+':pickup_denied',userId,{orderId,packageId:item.id,status:'pickup_denied'});
        }
        for (const line of bundle.activeLines.filter(l=>!l.fulfilled_at)) openIssue(userId,line.id,{kind:'dispute',reason:'Buyer reported incomplete or missing receipt of the seller order.',evidenceIds:[]});
        audit(userId,'order-receipt-denied-'+method,o.id);
      }
      return orderView(userId,o.id);
    }
    if (received) {
      // A previous negative response requires resolution before receipt can be asserted through this shortcut.
      if (details.pickupDeniedAt) throw new HttpError(409, 'You reported non-receipt. Resolve that issue with Gleenc before confirming.');
      completePackageReceipt(userId, o, p, details, method);
    } else {
      if (details.pickupDeniedAt) return orderView(userId, orderId);
      db.prepare("UPDATE shared_packages SET data_json=? WHERE id=?").run(json({ ...details, pickupDeniedAt: now() }), p.id);
      for (const line of active)
        openIssue(userId, line.id, { kind: 'dispute', reason: 'Buyer responded that the product has not been received.', evidenceIds: [] });
      notify(o.seller_id, 'delivery', p.id + ':pickup_denied', userId, { orderId, packageId, status: 'pickup_denied' });
      audit(userId, 'receipt-denied-' + method, p.id);
    }
    return orderView(userId, orderId);
  });
}

function completeBundleReceipt(userId,o,state,method) {
  for (const p of state.waiting) completePackageReceipt(userId,o,p,parse(p.data_json),method);
  db.prepare("UPDATE shared_order_bundles SET confirmed_at=? WHERE order_id=? AND confirmed_at IS NULL").run(now(),o.id);
  audit(userId,'order-receipt-verified-'+method,o.id);
}
export function confirmOrderBundle(userId, orderId, body) {
  const data = z.object({code:z.string().trim().min(1).max(80),confirmReceived:z.literal(true)}).strict().parse(body);
  const result = transaction(()=>{
    const o = ownedOrderV2(userId,orderId,'buyer');
    lockUsers([o.buyer_id,o.seller_id]);
    if (db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(o.checkout_id)?.status!=='paid') throw new HttpError(409,'Payment must be confirmed.');
    const state = bundleState(o.id);
    if (!state.ready) throw new HttpError(409,'Every active product must arrive before the complete seller order can be verified.');
    const label=state.label;
    if (label.locked_until && label.locked_until>now()) return {error:429};
    const actual=hash(data.code.replace(/[\s-]/g,'').toUpperCase());
    if (!crypto.timingSafeEqual(Buffer.from(actual,'hex'),Buffer.from(label.code_hash,'hex'))) {
      const failures=label.locked_until?1:Number(label.failures)+1;
      db.prepare("UPDATE shared_order_bundles SET failures=?,locked_until=? WHERE order_id=?").run(failures,failures>=5?new Date(Date.now()+15*60000).toISOString():null,o.id);
      return {error:422};
    }
    completeBundleReceipt(userId,o,state,'order-qr');
    return orderView(userId,o.id);
  });
  if (result.error) throw new HttpError(result.error,result.error===429?'Too many attempts. Try again in 15 minutes.':'Incorrect complete-order QR.');
  return result;
}
export function confirmV2(userId, orderId, packageId, body) {
  const data = z
    .object({
      code: z.string().trim().min(1).max(80).optional(),
      pin: z.string().regex(/^\d{6}$/).optional(),
      confirmReceived: z.literal(true),
    })
    .strict()
    .parse(body);
  if (Boolean(data.code) === Boolean(data.pin))
    throw new HttpError(422, "Provide exactly one delivery QR code or buyer PIN.");
  const result = transaction(() => {
    const o = ownedOrderV2(userId, orderId, data.pin ? 'seller' : 'buyer');
    lockUsers([o.buyer_id, o.seller_id]);
    if (usesOrderBundle(o.id)) throw new HttpError(409,'Scan the single QR for this complete seller order.');
    const p = db
      .prepare(
        "SELECT p.*,l.refund_state,l.product_id FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE p.id=? AND l.order_id=?",
      )
      .get(packageId, o.id);
    const activeGroup = p?.unit_index === -1 && lines(o.id).some((line) => line.product_id === p.product_id && line.refund_state !== "refunded");
    if (!p || p.status !== "dispatched" || p.confirmed_at || (p.unit_index === -1 ? !activeGroup : !!p.refund_state))
      throw new HttpError(409, "This package cannot be confirmed.");
    if (db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(o.checkout_id)?.status !== 'paid')
      throw new HttpError(409, "Payment confirmation is required before delivery verification.");
    const details = parse(p.data_json);
    if (details.progressStage && details.progressStage !== 'arrived')
      throw new HttpError(409, 'The seller must record arrival before verifying handover.');
    if (data.pin && details.pickupDeniedAt) throw new HttpError(409, 'The buyer reported non-receipt. The seller cannot override that report with a PIN.');
    if (p.locked_until && p.locked_until > now()) return { error: 429 };
    const actual = data.pin ? hashDeliveryPin(p.id, data.pin) : hash(data.code.replace(/[\s-]/g, "").toUpperCase());
    const expected = data.pin ? p.pin_hash : p.code_hash;
    if (!expected || !crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))) {
      const failures = p.locked_until ? 1 : Number(p.failures) + 1;
      db.prepare(
        "UPDATE shared_packages SET failures=?,locked_until=? WHERE id=?",
      ).run(
        failures,
        failures >= 5 ? new Date(Date.now() + 15 * 60000).toISOString() : null,
        p.id,
      );
      return { error: 422 };
    }
    completePackageReceipt(userId, o, p, details, data.pin ? 'pin' : 'qr');
    return orderView(userId, o.id);
  });
  if (result.error)
    throw new HttpError(
      result.error,
      result.error === 429
        ? "Too many attempts. Try again in 15 minutes."
        : "Incorrect delivery code.",
    );
  return result;
}
function settlementHold(sellerId, promoterId) {
  return db.prepare("SELECT user_id FROM shared_wallet_holds WHERE user_id IN (?,?) AND reason<>'seller_refund_liability'").get(sellerId,promoterId||sellerId);
}
const openDispute = lineId => db.prepare("SELECT id FROM shared_issues WHERE line_id=? AND status IN ('open','refund_pending')").get(lineId);
const released = lineId => db.prepare("SELECT id FROM shared_ledger WHERE event_key=?").get("release:"+lineId);
function releaseLine(id) {
  return transaction(() => {
    const select="SELECT l.*,o.seller_id,o.buyer_id,o.status AS order_status,c.status AS checkout_status FROM shared_order_lines l JOIN shared_orders o ON o.id=l.order_id JOIN shared_checkouts c ON c.id=o.checkout_id WHERE l.id=?";
    let row=db.prepare(select).get(id);
    if(!row)return false;
    lockUsers([row.seller_id,row.promoter_id,row.buyer_id]);
    row=db.prepare(select).get(id);
    if(row.checkout_status!=='paid' || !['paid','processing','dispatched','completed'].includes(row.order_status) ||
       !row.fulfilled_at || !row.eligible_at || row.refund_state || released(id) ||
       settlementHold(row.seller_id,row.promoter_id) || openDispute(id))return false;
    const cutoff=Math.max(Date.parse(row.eligible_at),Date.parse(payoutEligibleAt(parse(row.snapshot_json),row.fulfilled_at)));
    if(!Number.isFinite(cutoff))throw new Error('Invalid escrow deadline');
    if(cutoff>Date.parse(row.eligible_at))db.prepare("UPDATE shared_order_lines SET eligible_at=? WHERE id=?").run(new Date(cutoff).toISOString(),row.id);
    if(cutoff>Date.now())return false;
    assertWalletBalanced(row.seller_id);
    assertEscrowCredit(row.seller_id,'sale:'+id,Number(row.seller_kobo),id);
    if(row.promoter_id){
      assertWalletBalanced(row.promoter_id);
      assertEscrowCredit(row.promoter_id,'commission:'+id,Number(row.commission_kobo),id);
    }
    walletChange(row.seller_id,'held',-Number(row.seller_kobo),'release-held:'+id,id);
    walletChange(row.seller_id,'available',Number(row.seller_kobo),'release:'+id,id);
    if(row.promoter_id){
      walletChange(row.promoter_id,'held',-Number(row.commission_kobo),'commission-release-held:'+id,id);
      walletChange(row.promoter_id,'available',Number(row.commission_kobo),'commission-release:'+id,id);
    }
    return true;
  });
}
function releaseOrderDelivery(id) {
  return transaction(()=>{
    const select="SELECT o.*,c.status AS checkout_status FROM shared_orders o JOIN shared_checkouts c ON c.id=o.checkout_id WHERE o.id=?";
    let order=db.prepare(select).get(id);
    if(!order)return false;
    lockUsers([order.buyer_id,order.seller_id]);
    order=db.prepare(select).get(id);
    if(order.checkout_status!=='paid'||!['paid','processing','dispatched','completed'].includes(order.status)||!Number(order.delivery_kobo)||settlementHold(order.seller_id))return false;
    if(db.prepare("SELECT id FROM shared_ledger WHERE event_key IN (?,?)").get('delivery-release:'+id,'delivery-refund-held:'+id))return false;
    const items=lines(id);
    if(!items.length || !items.some(l=>l.refund_state!=='refunded') ||
       !items.every(l=>!openDispute(l.id) && (l.refund_state==='refunded' || (!l.refund_state && released(l.id)))))return false;
    assertWalletBalanced(order.seller_id);
    assertEscrowCredit(order.seller_id,'delivery:'+id,Number(order.delivery_kobo));
    walletChange(order.seller_id,'held',-Number(order.delivery_kobo),'delivery-release-held:'+id);
    walletChange(order.seller_id,'available',Number(order.delivery_kobo),'delivery-release:'+id);
    return true;
  });
}
export function releaseEligible() {
  const batch = {linesReleased:0,deliveryReleased:0,failed:0};
  const candidates=db.prepare(`SELECT l.id FROM shared_order_lines l JOIN shared_orders o ON o.id=l.order_id JOIN shared_checkouts c ON c.id=o.checkout_id
    LEFT JOIN shared_finance_attempts a ON a.kind='line' AND a.target_id=l.id
    WHERE c.status='paid' AND o.status IN ('paid','processing','dispatched','completed') AND l.fulfilled_at IS NOT NULL AND l.eligible_at<=? AND l.refund_state=''
    AND NOT EXISTS(SELECT 1 FROM shared_issues i WHERE i.line_id=l.id AND i.status IN ('open','refund_pending'))
    AND NOT EXISTS(SELECT 1 FROM shared_ledger x WHERE x.event_key='release:'||l.id)
    AND NOT EXISTS(SELECT 1 FROM shared_wallet_holds h WHERE h.user_id IN (o.seller_id,COALESCE(l.promoter_id,o.seller_id)) AND h.reason<>'seller_refund_liability')
    AND (a.last_attempt_at IS NULL OR a.last_error='' OR a.last_attempt_at<=?) ORDER BY l.eligible_at,l.id LIMIT 100`).all(now(),financeRetryBefore());
  for(const row of candidates){
    try {if(releaseLine(row.id)){batch.linesReleased++;recordFinanceAttempt('line',row.id);}}
    catch(error){batch.failed++;recordFinanceAttempt('line',row.id,error);}
  }
  // Revisit delivery independently: the final outstanding item may have been
  // refunded after the other items were released on an earlier worker pass.
  const deliveries=db.prepare(`SELECT o.id FROM shared_orders o JOIN shared_checkouts c ON c.id=o.checkout_id
    LEFT JOIN shared_finance_attempts a ON a.kind='delivery' AND a.target_id=o.id
    WHERE c.status='paid' AND o.status IN ('paid','processing','dispatched','completed') AND o.delivery_kobo>0
    AND NOT EXISTS(SELECT 1 FROM shared_ledger x WHERE x.event_key IN ('delivery-release:'||o.id,'delivery-refund-held:'||o.id))
    AND EXISTS(SELECT 1 FROM shared_order_lines l WHERE l.order_id=o.id AND l.refund_state<>'refunded')
    AND NOT EXISTS(SELECT 1 FROM shared_order_lines l WHERE l.order_id=o.id AND (EXISTS(SELECT 1 FROM shared_issues i WHERE i.line_id=l.id AND i.status IN ('open','refund_pending')) OR (l.refund_state<>'refunded' AND (l.refund_state<>'' OR NOT EXISTS(SELECT 1 FROM shared_ledger x WHERE x.event_key='release:'||l.id)))))
    AND NOT EXISTS(SELECT 1 FROM shared_wallet_holds h WHERE h.user_id=o.seller_id AND h.reason<>'seller_refund_liability')
    AND (a.last_attempt_at IS NULL OR a.last_error='' OR a.last_attempt_at<=?) ORDER BY o.created_at,o.id LIMIT 100`).all(financeRetryBefore());
  for(const row of deliveries){
    try {if(releaseOrderDelivery(row.id)){batch.deliveryReleased++;recordFinanceAttempt('delivery',row.id);}}
    catch(error){batch.failed++;recordFinanceAttempt('delivery',row.id,error);}
  }
  // Withdrawals stay blocked by the existing liability hold. Sweep from newly
  // released or otherwise available funds, even when no new line settles.
  for(const row of db.prepare(`SELECT l.seller_id FROM shared_seller_liabilities l
    LEFT JOIN shared_finance_attempts a ON a.kind='liability' AND a.target_id=l.seller_id WHERE l.status='open'
    AND NOT EXISTS(SELECT 1 FROM shared_wallet_holds h WHERE h.user_id=l.seller_id AND h.reason<>'seller_refund_liability')
    AND (a.last_attempt_at IS NULL OR a.last_error='' OR a.last_attempt_at<=?)
    GROUP BY l.seller_id,a.last_attempt_at ORDER BY COALESCE(a.last_attempt_at,''),l.seller_id LIMIT 100`).all(financeRetryBefore())){
    try {transaction(()=>{lockUsers([row.seller_id,...db.prepare("SELECT promoter_id FROM shared_seller_liabilities WHERE seller_id=? AND status='open'").all(row.seller_id).map(x=>x.promoter_id)]);if(settlementHold(row.seller_id))return;assertWalletBalanced(row.seller_id);sweepSellerLiabilities(row.seller_id);});recordFinanceAttempt('liability',row.seller_id);}
    catch(error){batch.failed++;recordFinanceAttempt('liability',row.seller_id,error);}
  }
  return batch;
}
export function openIssue(userId, lineId, body) {
  const input = z
    .object({
      kind: z.enum(["return", "dispute", "cancellation"]),
      reason: z.string().trim().min(5).max(2000),
      evidenceIds: z.array(z.string().max(140)).max(5).default([]),
    })
    .strict()
    .parse(body);
  ownedMedia(userId, input.evidenceIds, ["receipt", "evidence", "document"]);
  return transaction(() => {
    const row = db
      .prepare(
        "SELECT l.*,o.buyer_id,o.seller_id,o.status FROM shared_order_lines l JOIN shared_orders o ON o.id=l.order_id WHERE l.id=? AND o.buyer_id=?",
      )
      .get(lineId, userId);
    if (!row) throw new HttpError(404, "Purchased item not found.");
    lockUsers([row.buyer_id, row.seller_id]);
    if (row.refund_state === "refunded")
      throw new HttpError(409, "Already refunded.");
    const q = parse(row.snapshot_json);
    if (
      input.kind === "return" &&
      (!row.fulfilled_at ||
        q.returnPolicyType === "perishable" ||
        Date.now() > Date.parse(row.fulfilled_at) + q.returnDays * 86400000)
    )
      throw new HttpError(409, "This return window is closed.");
    if (
      input.kind === "cancellation" &&
      db
        .prepare(
          "SELECT id FROM shared_packages WHERE line_id=? AND status<>'prepared'",
        )
        .get(lineId)
    )
      throw new HttpError(
        409,
        "Use a return or dispute for dispatched products.",
      );
    const old = db
      .prepare(
        "SELECT * FROM shared_issues WHERE line_id=? AND status IN ('open','refund_pending')",
      )
      .get(lineId);
    if (old && old.kind !== 'delivery_review') return old;
    if (old) db.prepare("UPDATE shared_issues SET status='superseded',resolution=? WHERE id=?").run('Buyer opened a direct dispute about delivery.', old.id);
    const key = id("issue");
    db.prepare(
      "INSERT INTO shared_issues(id,line_id,buyer_id,kind,reason,evidence_json,status,created_at) VALUES(?,?,?,?,?,?,?,?)",
    ).run(
      key,
      lineId,
      userId,
      input.kind,
      input.reason,
      json(input.evidenceIds),
      "open",
      now(),
    );
    notify(row.seller_id, "issue", key, userId, { lineId, kind: input.kind });
    return { id: key, status: "open" };
  });
}
export function resolveIssue(adminId, issueId, body) {
  if (
    db.prepare("SELECT role FROM users WHERE id=? AND is_active=1").get(adminId)
      ?.role !== "admin"
  )
    throw new HttpError(403, "Admin review is required.");
  const data = z
    .object({
      decision: z.enum(["reject", "refund", "confirm_delivery"]),
      note: z.string().trim().min(5).max(2000),
      buyerConfirmedByPhone: z.literal(true).optional(),
    })
    .strict()
    .parse(body);
  return transaction(() => {
    const issue = db
      .prepare(
        "SELECT i.*,l.order_id FROM shared_issues i JOIN shared_order_lines l ON l.id=i.line_id WHERE i.id=?",
      )
      .get(issueId);
    if (!issue) throw new HttpError(404, "Issue not found.");
    const o = db
      .prepare("SELECT * FROM shared_orders WHERE id=?")
      .get(issue.order_id);
    lockUsers([o.buyer_id, o.seller_id]);
    if (db.prepare("SELECT status FROM shared_issues WHERE id=?").get(issueId)?.status !== "open")
      throw new HttpError(409, "This issue is already resolved.");
    if (data.decision === 'confirm_delivery') {
      if (!data.buyerConfirmedByPhone || data.note.length < 20 || !orderFollowupContact(o.id, false)) throw new HttpError(422, 'Record explicit receipt confirmation from the verified checkout contact and detailed call notes.');
      if (issue.kind !== 'delivery_review') throw new HttpError(422, 'Only delivery reviews can confirm receipt.');
      const pkg = db.prepare("SELECT p.*,l.product_id FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE p.line_id=? AND p.status='dispatched' AND p.delivery_claimed_at IS NOT NULL").get(issue.line_id);
      if (!pkg) throw new HttpError(409, 'There is no dispatched delivery claim to confirm.');
      if (parse(pkg.data_json).pickupDeniedAt) throw new HttpError(409, 'The buyer denied receipt. Resolve the dispute before further confirmation.');
      const bundle = bundleState(o.id);
      if (bundle.required) {
        if (!bundle.allClaimed) throw new HttpError(409,'All products must have arrived and been collected for telephone confirmation.');
        if (bundle.activeLines.some(line=>db.prepare("SELECT id FROM shared_issues WHERE line_id=? AND kind<>'delivery_review' AND status IN ('open','refund_pending')").get(line.id))) throw new HttpError(409,'Resolve buyer disputes before confirming the complete order.');
        if (db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(o.checkout_id)?.status!=='paid') throw new HttpError(409,'Payment confirmation is required.');
        completeBundleReceipt(adminId,o,bundle,'admin-phone-order');
        audit(adminId,'admin-delivery-order-confirmed',o.id,{note:data.note});
        return {id:issueId,status:'resolved'};
      }
      const group = lines(o.id).filter(line => line.product_id === pkg.product_id && line.refund_state !== 'refunded');
      if (group.some(line => db.prepare("SELECT id FROM shared_issues WHERE line_id=? AND id<>? AND status IN ('open','refund_pending')").get(line.id, issue.id))) throw new HttpError(409, 'Resolve the buyer dispute before confirming delivery.');
      if (db.prepare("SELECT status FROM shared_checkouts WHERE id=?").get(o.checkout_id)?.status !== 'paid')
        throw new HttpError(409, "Payment confirmation is required before delivery verification.");
      const fulfilledAt = now();
      db.prepare("UPDATE shared_packages SET status='confirmed',confirmed_by=?,confirmed_at=?,data_json=? WHERE id=? AND status='dispatched'").run(adminId, fulfilledAt, json(progressUpdate(parse(pkg.data_json), 'confirmed', fulfilledAt)), pkg.id);
      for (const line of group) db.prepare('UPDATE shared_order_lines SET fulfilled_at=?,eligible_at=? WHERE id=? AND fulfilled_at IS NULL').run(fulfilledAt, payoutEligibleAt(parse(line.snapshot_json), fulfilledAt), line.id);
      db.prepare("UPDATE shared_issues SET status='resolved',resolution=? WHERE id=?").run(data.note, issue.id);
      if (lines(o.id).every(line => line.fulfilled_at || line.refund_state === 'refunded')) db.prepare("UPDATE shared_orders SET status='completed' WHERE id=?").run(o.id);
      notify(o.seller_id, 'delivery-confirmed', pkg.id, adminId, { orderId: o.id, packageId: pkg.id, reviewed: true });
      notify(o.buyer_id, 'delivery', pkg.id + ':confirmed', adminId, { orderId: o.id, packageId: pkg.id, status: 'confirmed' });
      audit(adminId, 'admin-delivery-confirmed', pkg.id);
    } else if (data.decision === "reject") {
      db.prepare(
        "UPDATE shared_issues SET status='rejected',resolution=? WHERE id=?",
      ).run(data.note, issueId);
    } else {
      const released = !!db.prepare("SELECT id FROM shared_ledger WHERE event_key=?").get("release:" + issue.line_id);
      const line = db.prepare("SELECT * FROM shared_order_lines WHERE id=?").get(issue.line_id);
      if (line.refund_state || db.prepare("SELECT id FROM shared_refunds WHERE line_id=?").get(issue.line_id)) throw new HttpError(409, "A refund is already recorded for this order item.");
      db.prepare(
        "UPDATE shared_issues SET status='refund_pending',resolution=? WHERE id=?",
      ).run(data.note, issueId);
      db.prepare(
        "UPDATE shared_order_lines SET refund_state=? WHERE id=?",
      ).run(released ? 'recovery_required' : 'pending', issue.line_id);
      const delivery = lines(o.id).every(
        (l) =>
          l.id === issue.line_id ||
          ["pending", "refunded"].includes(l.refund_state),
      )
        ? Number(o.delivery_kobo)
        : 0;
      db.prepare(
        "INSERT INTO shared_refunds(id,issue_id,line_id,status,amount_kobo,delivery_kobo,created_at) VALUES(?,?,?,?,?,?,?)",
      ).run(
        id("refund"),
        issueId,
        issue.line_id,
        released ? 'recovery_required' : 'queued',
        Number(
          db
            .prepare(
              "SELECT seller_kobo+commission_kobo+platform_kobo AS amount FROM shared_order_lines WHERE id=?",
            )
            .get(issue.line_id).amount,
        ) + delivery,
        delivery,
        now(),
      );
      if (released) {
        const deliveryReleased = delivery > 0 && !!db.prepare("SELECT id FROM shared_ledger WHERE event_key=?").get("delivery-release:" + o.id);
        db.prepare("INSERT INTO shared_seller_liabilities(id,issue_id,line_id,seller_id,promoter_id,seller_kobo,promoter_kobo,delivery_kobo,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .run(id('liability'), issueId, issue.line_id, o.seller_id, line.promoter_id, Number(line.seller_kobo), line.promoter_id ? Number(line.commission_kobo) : 0, deliveryReleased ? delivery : 0, 'open', now());
        db.prepare("INSERT INTO shared_wallet_holds(user_id,reason,created_at) VALUES(?,'seller_refund_liability',?) ON CONFLICT(user_id) DO NOTHING").run(o.seller_id, now());
        sweepSellerLiabilities(o.seller_id);
        notify(o.seller_id, 'refund-recovery', issueId, adminId, { lineId: issue.line_id });
      }
    }
    audit(adminId, "resolve-issue", issueId, data);
    return {
      id: issueId,
      status: data.decision === 'confirm_delivery' ? 'resolved' : data.decision === "reject" ? "rejected" : "refund_pending",
    };
  });
}
export function listSellerLiabilities() {
  return db.prepare(`SELECT l.*,i.reason,i.status AS issue_status,r.id AS refund_id,r.status AS refund_status,
    s.name AS seller_name,p.name AS promoter_name
    FROM shared_seller_liabilities l
    JOIN shared_issues i ON i.id=l.issue_id
    JOIN shared_refunds r ON r.issue_id=l.issue_id
    JOIN users s ON s.id=l.seller_id
    LEFT JOIN users p ON p.id=l.promoter_id
    ORDER BY l.created_at DESC LIMIT 200`).all();
}
function sweepSellerLiabilities(sellerId) {
  const liabilities = db.prepare("SELECT * FROM shared_seller_liabilities WHERE seller_id=? AND status='open' ORDER BY created_at,id").all(sellerId);
  for (const liability of liabilities) {
    lockUsers([sellerId, liability.promoter_id]);
    if(settlementHold(sellerId))continue;
    assertWalletBalanced(sellerId);
    if(liability.promoter_id)assertWalletBalanced(liability.promoter_id);
    const due = Number(liability.seller_kobo) + Number(liability.promoter_kobo) + Number(liability.delivery_kobo);
    const recovered = Number(liability.recovered_kobo);
    const available = Number(db.prepare('SELECT available_kobo FROM shared_wallet_accounts WHERE user_id=?').get(sellerId)?.available_kobo || 0);
    const take = Math.max(0, Math.min(due - recovered, available));
    if (take) {
      walletChange(sellerId, 'available', -take, `liability-sweep:${liability.id}:${recovered}`, liability.line_id);
      walletChange(sellerId, 'held', take, `liability-reserve:${liability.id}:${recovered}`, liability.line_id);
      db.prepare("UPDATE shared_seller_liabilities SET recovered_kobo=recovered_kobo+? WHERE id=? AND status='open'").run(take, liability.id);
    }
    if (recovered + take !== due) continue;
    if (liability.promoter_id && Number(liability.promoter_kobo)) {
      walletChange(sellerId, 'held', -Number(liability.promoter_kobo), 'liability-promoter-debit:' + liability.id, liability.line_id);
      walletChange(liability.promoter_id, 'held', Number(liability.promoter_kobo), 'liability-promoter-credit:' + liability.id, liability.line_id);
    }
    db.prepare("UPDATE shared_seller_liabilities SET status='recovered',recovered_at=? WHERE id=? AND status='open'").run(now(), liability.id);
    db.prepare("UPDATE shared_refunds SET status='queued' WHERE issue_id=? AND status='recovery_required'").run(liability.issue_id);
    db.prepare("UPDATE shared_order_lines SET refund_state='pending' WHERE id=? AND refund_state='recovery_required'").run(liability.line_id);
    notify(sellerId, 'refund-recovery', liability.issue_id, null, { lineId: liability.line_id, status: 'recovered' });
  }
  if (!db.prepare("SELECT id FROM shared_seller_liabilities WHERE seller_id=? AND status='open' LIMIT 1").get(sellerId))
    db.prepare("DELETE FROM shared_wallet_holds WHERE user_id=? AND reason='seller_refund_liability'").run(sellerId);
}
export function recoverSellerLiability(adminId, liabilityId) {
  if (db.prepare("SELECT role FROM users WHERE id=? AND is_active=1").get(adminId)?.role !== 'admin')
    throw new HttpError(403, 'Admin review is required.');
  return transaction(() => {
    const liability = db.prepare('SELECT * FROM shared_seller_liabilities WHERE id=?').get(liabilityId);
    if (!liability) throw new HttpError(404, 'Seller liability not found.');
    if (liability.status === 'recovered') return { id: liability.id, status: 'recovered' };
    sweepSellerLiabilities(liability.seller_id);
    const current = db.prepare('SELECT * FROM shared_seller_liabilities WHERE id=?').get(liabilityId);
    audit(adminId, 'recover-seller-liability', liability.id, { issueId: liability.issue_id, recoveredKobo: current.recovered_kobo, status: current.status });
    return { id: liability.id, status: current.status, recoveredKobo: Number(current.recovered_kobo), remainingKobo: Math.max(0, Number(current.seller_kobo) + Number(current.promoter_kobo) + Number(current.delivery_kobo) - Number(current.recovered_kobo)), refundQueued: current.status === 'recovered' };
  });
}
const verifiedProviderRefund = Symbol("verified provider refund");
export function applyRefund(refundId, proof) {
  transaction(() => {
    const refund = db
      .prepare("SELECT * FROM shared_refunds WHERE id=?")
      .get(refundId);
    if (!refund || refund.status === "processed" || refund.status === 'recovery_required') return;
    const l = db
        .prepare("SELECT * FROM shared_order_lines WHERE id=?")
        .get(refund.line_id),
      o = db.prepare("SELECT * FROM shared_orders WHERE id=?").get(l.order_id);
    lockUsers([o.buyer_id, o.seller_id, l.promoter_id]);
    const fresh=db.prepare("SELECT * FROM shared_refunds WHERE id=?").get(refundId);
    if (["processed","recovery_required"].includes(fresh.status)) return;
    const c = db.prepare("SELECT * FROM shared_checkouts WHERE id=?").get(o.checkout_id);
    if (c.provider === "wallet" ? fresh.status !== "queued" :
        c.provider !== "paystack" || fresh.status !== "pending" || !fresh.provider_id || proof !== verifiedProviderRefund)
      throw new HttpError(409,"Refund requires confirmed settlement.");
    if (!Number.isSafeInteger(Number(fresh.amount_kobo)) || Number(fresh.amount_kobo)<=0)
      throw new HttpError(409,"Invalid refund amount.");
    walletChange(
      o.seller_id,
      "held",
      -Number(l.seller_kobo),
      "refund-seller:" + l.id,
      l.id,
    );
    if (l.promoter_id)
      walletChange(
        l.promoter_id,
        "held",
        -Number(l.commission_kobo),
        "refund-commission:" + l.id,
        l.id,
      );
    if (c.provider === "wallet")
      walletChange(
        o.buyer_id,
        "available",
        Number(refund.amount_kobo),
        "refund-buyer:" + l.id,
        l.id,
      );
    db.prepare(
      "UPDATE shared_order_lines SET refund_state='refunded' WHERE id=?",
    ).run(l.id);
    db.prepare(
      "UPDATE shared_entitlements SET revoked_at=? WHERE line_id=?",
    ).run(now(), l.id);
    const wasDispatched = !!db
      .prepare(
        "SELECT id FROM shared_packages WHERE line_id=? AND status IN ('dispatched','confirmed')",
      )
      .get(l.id);
    db.prepare(
      "UPDATE shared_packages SET status='cancelled' WHERE line_id=? AND confirmed_at IS NULL",
    ).run(l.id);
    // Restock only undelivered cancellations; damaged/returned units require seller inspection.
    if (!l.fulfilled_at && !wasDispatched)
      changeStock(parse(l.snapshot_json), 1);
    if (Number(refund.delivery_kobo))
      walletChange(
        o.seller_id,
        "held",
        -Number(refund.delivery_kobo),
        "delivery-refund-held:" + o.id,
      );
    const remaining = lines(o.id).filter((x) => x.refund_state !== "refunded");
    if (!remaining.length) {
      db.prepare("UPDATE shared_orders SET status='refunded' WHERE id=?").run(
        o.id,
      );
    }
    db.prepare("UPDATE shared_refunds SET status='processed' WHERE id=?").run(
      refundId,
    );
    db.prepare("UPDATE shared_issues SET status='refunded' WHERE id=?").run(
      refund.issue_id,
    );
    notify(o.buyer_id, "refund", refundId, o.seller_id, { lineId: l.id });
  });
}
export async function processRefund(refundId) {
  const r = db
    .prepare(
      `SELECT r.*,l.seller_kobo,l.commission_kobo,l.platform_kobo,c.reference,c.provider FROM shared_refunds r JOIN shared_order_lines l ON l.id=r.line_id JOIN shared_orders o ON o.id=l.order_id JOIN shared_checkouts c ON c.id=o.checkout_id WHERE r.id=?`,
    )
    .get(refundId);
  if (!r || r.status === "processed" || r.status === 'recovery_required') return;
  if (r.provider === "wallet") {
    applyRefund(r.id);
    return;
  }
  // Disputed/reversed charges require a human reconciliation before another
  // refund is submitted (a chargeback may already have returned the money).
  if (db.prepare("SELECT 1 FROM shared_payment_incidents WHERE reference=? AND kind IN ('charge_reversed','charge_disputed')").get(r.reference))
    throw new HttpError(409,"Provider charge is under financial review.");
  if (r.status === "queued") {
    const claim = db
      .prepare(
        "UPDATE shared_refunds SET status='submitting' WHERE id=? AND status='queued'",
      )
      .run(r.id);
    if (claim.changes !== 1) return;
    try {
      const result = await providerRequest("/refund", {
        transaction: r.reference,
        amount: Number(r.amount_kobo),
        merchant_note: r.id,
      });
      claimProviderRefund('refund',r.id,result.id);
    } catch {
      db.prepare(
        "UPDATE shared_refunds SET status='needs_reconciliation' WHERE id=? AND status='submitting'",
      ).run(r.id);
    }
  }
  const fresh = db.prepare("SELECT * FROM shared_refunds WHERE id=?").get(r.id);
  if (fresh.provider_id) {
    const result=await verifyProviderRefundRecord(fresh.provider_id,r.id,r.reference,r.amount_kobo);
    if(result.status==='processed') {
      claimProviderRefund('refund',r.id,fresh.provider_id);
      applyRefund(r.id,verifiedProviderRefund);
    }
  }
}
export function receiptView(userId, orderId) {
  const o = orderView(userId, orderId);
  if (o.buyerId !== userId) throw new HttpError(404, "Receipt not found.");
  return {
    receiptNumber: o.id,
    currency: "NGN",
    paidAt: o.createdAt,
    amountKobo: o.amountKobo,
    deliveryKobo: o.deliveryKobo,
    items: o.items.map((l) => ({
      name: l.product.name,
      quantity: l.quantity,
      unitPriceKobo: l.unitPriceKobo,
      totalKobo: l.totalKobo,
      components: l.components,
      variant: l.variant,
      refundState: l.refundState,
    })),
    sellerId: o.sellerId,
  };
}

export function replyIssue(userId, issueId, body) {
  const data = z
    .object({
      note: z.string().trim().min(5).max(2000),
      acceptRefund: z.boolean().default(false),
    })
    .strict()
    .parse(body);
  return transaction(() => {
    const i = db
      .prepare(
        "SELECT i.*,o.seller_id,o.buyer_id FROM shared_issues i JOIN shared_order_lines l ON l.id=i.line_id JOIN shared_orders o ON o.id=l.order_id WHERE i.id=? AND o.seller_id=?",
      )
      .get(issueId, userId);
    if (!i) throw new HttpError(404, "Issue not found.");
    lockUsers([i.buyer_id, i.seller_id]);
    if (db.prepare("SELECT status FROM shared_issues WHERE id=?").get(issueId)?.status !== "open")
      throw new HttpError(409, "This issue is no longer open.");
    db.prepare("UPDATE shared_issues SET resolution=? WHERE id=?").run(
      json({ sellerNote: data.note, sellerAcceptsRefund: data.acceptRefund }),
      issueId,
    );
    audit(userId, "seller-issue-response", issueId, data);
    notify(i.buyer_id, "issue-reply", issueId, userId, data);
    return { submitted: true, adminReviewRequired: true };
  });
}
