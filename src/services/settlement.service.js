import crypto from "node:crypto";
import { z } from "zod";
import { db, transaction } from "../db/database.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/http-error.js";
import { assertSettlementReady } from "./fulfillment.service.js";
import { normalizedPayoutName } from "../shared/verification.js";
import { providerRequest } from "../shared/payments.js";
import { verifyFinancialPassword, assertFinancialPasswordCurrent } from "../shared/financial-password.js";
import { lockUsers, audit, notify } from "../shared/core.js";
const now = () => new Date().toISOString();
async function paystack(route,body) { return providerRequest(route,body); }
function transferMatches(data, amount, recipient) {
  return data && ["test","live"].includes(env.paystackMode) && data.domain===env.paystackMode &&
    data.currency==="NGN" && (typeof data.amount==="number" || (typeof data.amount==="string" && /^\d+$/.test(data.amount))) &&
    Number.isSafeInteger(Number(data.amount)) && Number(data.amount)>0 && Number(data.amount)===Number(amount) &&
    data.recipient?.recipient_code===recipient;
}
export function assertPayoutAccountAvailable(userId) {
  if(db.prepare("SELECT 1 FROM shared_wallet_holds WHERE user_id=?").get(userId))throw new HttpError(403,"Payouts are paused for financial review.");
  if(db.prepare("SELECT 1 FROM shared_payout_account_changes WHERE user_id=? AND payout_not_before>?").get(userId,now()))
    throw new HttpError(409,"Payouts are temporarily paused after a bank account change.");
}
function checkResolvedAccount(account,input) {
  if(account?.account_number!==input.accountNumber || typeof account.account_name!=="string" || !account.account_name.trim())
    throw new HttpError(409,"Bank provider account verification did not match.");
}
export async function banks() {
  const result = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await paystack(`/bank?currency=NGN&perPage=100&page=${page}`);
    result.push(...batch.map((b) => ({ name: b.name, code: b.code })));
    if (batch.length < 100) break;
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}
const payoutInput = z.object({
  accountNumber: z.string().regex(/^\d{10}$/),
  bankCode: z.string().regex(/^\d{2,12}$/),
});
function assertVerifiedPayoutName(userId, accountName) {
  const record = db.prepare("SELECT approved_tier,requested_tier,status,data_json FROM shared_verification WHERE user_id=?").get(userId);
  let identity;
  try { identity = JSON.parse(record?.data_json || "{}"); } catch { identity = {}; }
  const identitySubmitted = Number(record?.requested_tier || 0) >= 2 && record?.status === 'under_review';
  if (!identity.legalName || (Number(record?.approved_tier || 0) < 2 && !identitySubmitted))
    throw new HttpError(403, "Submit identity verification before linking a payout account.");
  if (normalizedPayoutName(identity.legalName) !== normalizedPayoutName(accountName))
    throw new HttpError(422, "The bank account name does not match your verified legal name. Contact support for a business or different-name account.");
}
export async function resolveRecipient(userId, raw) {
  const input = payoutInput.strict().parse(raw);
  const account = await paystack(`/bank/resolve?account_number=${encodeURIComponent(input.accountNumber)}&bank_code=${encodeURIComponent(input.bankCode)}`);
  checkResolvedAccount(account,input);
  assertVerifiedPayoutName(userId, account.account_name);
  return { accountName: account.account_name, bankCode: input.bankCode, last4: input.accountNumber.slice(-4) };
}
export function recipient(userId) {
  const row = db
    .prepare(
      "SELECT account_name,bank_code,account_last4 FROM commerce_payout_recipients WHERE user_id=?",
    )
    .get(userId);
  return row
    ? {
        accountName: row.account_name,
        bankCode: row.bank_code,
        last4: row.account_last4,
      }
    : null;
}
export async function saveRecipient(auth, body) {
  const input = payoutInput.extend({ password: z.string().min(1).max(72) }).strict().parse(body);
  const previous=db.prepare("SELECT recipient_code,updated_at FROM commerce_payout_recipients WHERE user_id=?").get(auth.user_id);
  const verifiedHash=await verifyFinancialPassword(auth.user_id,input.password);
  const account = await paystack(
    `/bank/resolve?account_number=${encodeURIComponent(input.accountNumber)}&bank_code=${encodeURIComponent(input.bankCode)}`,
  );
  checkResolvedAccount(account,input);
  assertVerifiedPayoutName(auth.user_id, account.account_name);
  const created = await paystack("/transferrecipient", {
    type: "nuban",
    name: account.account_name,
    account_number: input.accountNumber,
    bank_code: input.bankCode,
    currency: "NGN",
  });
  if(!/^RCP_[A-Za-z0-9_]+$/.test(created?.recipient_code||"") || created.domain!==env.paystackMode || created.currency!=="NGN" ||
     created.details?.account_number!==input.accountNumber || created.details?.bank_code!==input.bankCode || created.active!==true)
    throw new HttpError(409,"Payout recipient does not match the verified bank account.");
  transaction(() => {
    lockUsers([auth.user_id]);
    const latest=db.prepare("SELECT recipient_code,updated_at FROM commerce_payout_recipients WHERE user_id=?").get(auth.user_id);
    if((previous?.recipient_code||"")!==(latest?.recipient_code||"") || (previous?.updated_at||"")!==(latest?.updated_at||""))
      throw new HttpError(409,"Bank details changed. Please review them again.");
    assertFinancialPasswordCurrent(auth.user_id,verifiedHash);
    assertVerifiedPayoutName(auth.user_id, account.account_name);
    db.prepare(
      `INSERT INTO commerce_payout_recipients(user_id,recipient_code,account_name,bank_code,account_last4,updated_at) VALUES(?,?,?,?,?,?)
 ON CONFLICT(user_id) DO UPDATE SET recipient_code=excluded.recipient_code,account_name=excluded.account_name,bank_code=excluded.bank_code,account_last4=excluded.account_last4,updated_at=excluded.updated_at`,
    ).run(
      auth.user_id,
      created.recipient_code,
      account.account_name,
      input.bankCode,
      input.accountNumber.slice(-4),
      now(),
    );
    if(previous && previous.recipient_code!==created.recipient_code) {
      db.prepare("INSERT INTO shared_payout_account_changes(user_id,changed_at,payout_not_before) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET changed_at=excluded.changed_at,payout_not_before=excluded.payout_not_before").run(auth.user_id,now(),new Date(Date.now()+24*3600000).toISOString());
    }
    audit(auth.user_id,"payout-account-updated",auth.user_id,{replacement:!!previous});
    notify(auth.user_id,"wallet","bank-account","",{status:"bank_account_updated",title:"Payout bank account updated",body:previous?"Your bank account was changed. Payouts may be paused for 24 hours. Contact support if this was not you.":"Your payout bank account was linked. Contact support if this was not you."});
  });
  return recipient(auth.user_id);
}
function legacyTransferRecord(ref) {
  const settlement=db.prepare("SELECT payout_id FROM settlement_transfers WHERE reference=?").get(ref);
  const earning=db.prepare("SELECT payout_id FROM earning_transfers WHERE reference=?").get(ref);
  if(settlement && earning)throw new HttpError(409,"Transfer reference is ambiguous.");
  return settlement ? {kind:"settlement",id:settlement.payout_id} : earning ? {kind:"earning",id:earning.payout_id}:null;
}
export async function verifyLegacyTransfer(ref,event="") {
  if(!legacyTransferRecord(ref))return {received:true,ignored:true};
  const data=await paystack("/transfer/verify/"+encodeURIComponent(ref));
  if(data?.reference!==ref)throw new HttpError(409,"Transfer reference mismatch.");
  if(event==="transfer.reversed" && data.status!=="reversed")throw new HttpError(409,"Transfer reversal is awaiting provider confirmation.");
  if(event==="transfer.success" && !["success","reversed"].includes(data.status))throw new HttpError(409,"Transfer success is awaiting provider confirmation.");
  return applyTransfer(data);
}
export function applyTransfer(data) {
  const ref=String(data?.reference||""), match=legacyTransferRecord(ref);
  if(!match)return {received:true,ignored:true};
  const transferTable=match.kind==="settlement"?"settlement_transfers":"earning_transfers";
  const payoutTable=match.kind==="settlement"?"payouts":"earning_payouts";
  return transaction(()=>{
    const original=db.prepare("SELECT * FROM "+payoutTable+" WHERE id=?").get(match.id);
    lockUsers([original.seller_id]);
    const transfer=db.prepare("SELECT * FROM "+transferTable+" WHERE payout_id=?").get(match.id);
    const payout=db.prepare("SELECT * FROM "+payoutTable+" WHERE id=?").get(match.id);
    if(transfer.reference!==ref || !transferMatches(data,payout.seller_amount_kobo,transfer.recipient_code))
      throw new HttpError(422,"Transfer details do not match the settlement.");
    const status=String(data.status||"pending");
    if(["reversed","failed"].includes(transfer.status)) {
      if(status==="success") {
        db.prepare("INSERT INTO shared_payment_incidents(reference,kind,target_id,created_at) VALUES(?,'legacy_transfer_conflict',?,?) ON CONFLICT(reference,kind) DO NOTHING").run(ref,match.id,now());
        db.prepare("INSERT INTO shared_wallet_holds(user_id,reason,created_at) VALUES(?,'Legacy transfer requires finance reconciliation',?) ON CONFLICT(user_id) DO UPDATE SET reason=excluded.reason WHERE shared_wallet_holds.reason='seller_refund_liability'").run(payout.seller_id,now());
      }
      return {received:true,idempotent:true};
    }
    if(transfer.status==="success" && status!=="reversed")return {received:true,idempotent:true};
    if(!["success","failed","reversed","pending","otp","received","processing","queued"].includes(status))return {received:true,ignored:true};
    db.prepare("UPDATE "+transferTable+" SET status=?,provider_transfer_code=?,updated_at=? WHERE payout_id=?").run(status,String(data.transfer_code||""),now(),match.id);
    if(status==="success") {
      db.prepare("UPDATE "+payoutTable+" SET status='released',released_at=?,hold_reason='',updated_at=? WHERE id=?").run(now(),now(),match.id);
      if(match.kind==="settlement")db.prepare("UPDATE orders SET payout_status='released',updated_at=? WHERE id=?").run(now(),payout.order_id);
    } else if(["failed","reversed"].includes(status)) {
      db.prepare("UPDATE "+payoutTable+" SET status='blocked',hold_reason=?,updated_at=? WHERE id=?").run("Transfer "+status+". Administrator reconciliation required.",now(),match.id);
      if(match.kind==="settlement")db.prepare("UPDATE orders SET payout_status='blocked',updated_at=? WHERE id=?").run(now(),payout.order_id);
    }
    return {received:true};
  });
}
function claimLegacyTransfer(kind,payout,transfer) {
  const table=kind==="settlement"?"settlement_transfers":"earning_transfers";
  const parent=kind==="settlement"?"payouts":"earning_payouts";
  return transaction(()=>{
    lockUsers([payout.seller_id]);
    const fresh=db.prepare("SELECT status FROM "+parent+" WHERE id=?").get(payout.id);
    if(fresh?.status!==(kind==="settlement"?"eligible":"on_hold"))return false;
    db.prepare("UPDATE orders SET updated_at=updated_at WHERE id=?").run(payout.order_id);
    assertSettlementReady(payout.order_id);
    assertPayoutAccountAvailable(payout.seller_id);
    const recipient=db.prepare("SELECT recipient_code FROM commerce_payout_recipients WHERE user_id=?").get(payout.seller_id);
    if(recipient?.recipient_code!==transfer.recipient_code)throw new HttpError(409,"Payout account changed before submission. Financial review required.");
    return !!db.prepare("UPDATE "+table+" SET status='submitting',updated_at=? WHERE payout_id=? AND status='created'").run(now(),payout.id).changes;
  });
}
export async function settlePayout(payoutId) {
  let transfer;
  const payout = transaction(() => {
    const original=db.prepare("SELECT * FROM payouts WHERE id=?").get(payoutId);
    if(!original)return null;
    lockUsers([original.seller_id]);
    const p = db.prepare("SELECT * FROM payouts WHERE id=?").get(payoutId);
    if (!p || p.status !== "eligible" || p.source_type !== "store_order")
      return null;
    const existing=db.prepare("SELECT * FROM settlement_transfers WHERE payout_id=?").get(p.id);
    if(existing && existing.status!=="created"){transfer=existing;return p;}
    assertSettlementReady(p.order_id);
    assertPayoutAccountAvailable(p.seller_id);
    const r = db
      .prepare("SELECT * FROM commerce_payout_recipients WHERE user_id=?")
      .get(p.seller_id);
    if (!r) return null;
    if (env.paystackMode !== 'test' && !db.prepare('SELECT 1 FROM shared_verification WHERE user_id=? AND approved_tier>=2').get(p.seller_id)) return null;
    db.prepare(
      `INSERT INTO settlement_transfers(payout_id,reference,recipient_code,status,updated_at) VALUES(?,?,?,'created',?) ON CONFLICT(payout_id) DO NOTHING`,
    ).run(p.id, crypto.randomUUID(), r.recipient_code, now());
    transfer = db
      .prepare("SELECT * FROM settlement_transfers WHERE payout_id=?")
      .get(p.id);
    return p;
  });
  if (
    !payout ||
    !transfer ||
    ["success", "failed", "reversed", "otp"].includes(transfer.status)
  )
    return;
  // Stable reference and recipient survive timeouts/restarts. Never generate a second transfer.
  let data;
  if (transfer.status !== "created") {
    const verified = await paystack(
      `/transfer/verify/${encodeURIComponent(transfer.reference)}`,
    );
    applyTransfer(verified);
    return;
  }
  if(!claimLegacyTransfer("settlement",payout,transfer))return;
  try {
    data = await paystack("/transfer", {
      source: "balance",
      amount: payout.seller_amount_kobo,
      currency: "NGN",
      recipient: transfer.recipient_code,
      reference: transfer.reference,
      reason: "Gleenc verified order settlement",
    });
  } catch (error) {
    // A timeout may happen after acceptance. Reconcile the same reference.
    try {
      const verified = await paystack(
        `/transfer/verify/${encodeURIComponent(transfer.reference)}`,
      );
      applyTransfer(verified);
      return;
    } catch {
      throw error;
    }
  }

  if (["success","failed","reversed"].includes(data.status)) {
    // Verification returns expanded recipient data; don't infer success from queuing.
    const verified = await paystack(
      `/transfer/verify/${encodeURIComponent(transfer.reference)}`,
    );
    applyTransfer(verified);
  } else {
    db.prepare(
      "UPDATE settlement_transfers SET status=?,provider_transfer_code=?,updated_at=? WHERE payout_id=? AND status NOT IN ('success','reversed','failed')",
    ).run(
      String(data.status || "pending"),
      String(data.transfer_code || ""),
      now(),
      payout.id,
    );
  }
}
export function startSettlementWorker() {
  if (process.env.ENABLE_AUTOMATIC_SETTLEMENT !== "true") return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const e of process.env.ENABLE_EARNING_SETTLEMENT === "true"
        ? db
            .prepare(
              `SELECT e.id FROM earning_payouts e
        JOIN payouts p ON p.order_id=e.order_id JOIN orders o ON o.id=e.order_id
        JOIN commerce_payout_recipients r ON r.user_id=e.seller_id
        WHERE e.status='on_hold' AND p.status IN ('eligible','released') AND o.status='completed' AND o.payment_status='paid'
        ORDER BY e.updated_at LIMIT 25`,
            )
            .all()
        : []) {
        try {
          await settleEarning(e.id);
        } catch {
          console.error(
            "[settlement] Earning transfer held or pending reconciliation.",
          );
        }
        db.prepare("UPDATE earning_payouts SET updated_at=? WHERE id=?").run(
          now(),
          e.id,
        );
      }
      for (const p of db
        .prepare(
          "SELECT id FROM payouts WHERE status='eligible' AND source_type='store_order' ORDER BY created_at LIMIT 25",
        )
        .all()) {
        try {
          await settlePayout(p.id);
        } catch {
          console.error(
            "[settlement] Transfer pending; will retry/reconcile without changing reference.",
          );
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), 30000);
  timer.unref();
  return () => clearInterval(timer);
}

export function applyEarningTransfer(data) {return applyTransfer(data);}
export async function settleEarning(id) {
  let transfer;
  const p = transaction(() => {
    const original=db.prepare("SELECT * FROM earning_payouts WHERE id=?").get(id);
    if(!original)return null;
    lockUsers([original.seller_id]);
    const payout=db.prepare("SELECT * FROM earning_payouts WHERE id=?").get(id);
    if (!payout || payout.status !== "on_hold") return null;
    const existing=db.prepare("SELECT * FROM earning_transfers WHERE payout_id=?").get(id);
    if(existing && existing.status!=="created"){transfer=existing;return payout;}
    assertSettlementReady(payout.order_id);
    assertPayoutAccountAvailable(payout.seller_id);
    const parent = db
      .prepare("SELECT status FROM payouts WHERE order_id=?")
      .get(payout.order_id);
    if (!parent || !["eligible", "released"].includes(parent.status))
      return null;
    const account = db
      .prepare(
        "SELECT recipient_code FROM commerce_payout_recipients WHERE user_id=?",
      )
      .get(payout.seller_id);
    if (!account) return null;
    if (env.paystackMode !== 'test' && !db.prepare('SELECT 1 FROM shared_verification WHERE user_id=? AND approved_tier>=2').get(payout.seller_id)) return null;
    db.prepare(
      `INSERT INTO earning_transfers(payout_id,reference,recipient_code,status,updated_at) VALUES(?,?,?,'created',?) ON CONFLICT(payout_id) DO NOTHING`,
    ).run(id, crypto.randomUUID(), account.recipient_code, now());
    transfer = db
      .prepare("SELECT * FROM earning_transfers WHERE payout_id=?")
      .get(id);
    return payout;
  });
  if (
    !p ||
    !transfer ||
    ["success", "failed", "reversed", "otp"].includes(transfer.status)
  )
    return;
  const verify = async () =>
    applyEarningTransfer(
      await paystack(
        "/transfer/verify/" + encodeURIComponent(transfer.reference),
      ),
    );
  if (transfer.status !== "created") return verify();
  if(!claimLegacyTransfer("earning",p,transfer))return;
  let data;
  try {
    data = await paystack("/transfer", {
      source: "balance",
      amount: p.seller_amount_kobo,
      currency: "NGN",
      recipient: transfer.recipient_code,
      reference: transfer.reference,
      reason: "Gleenc verified " + p.mode + " earning",
    });
  } catch (error) {
    try {
      return await verify();
    } catch {
      throw error;
    }
  }
  if (["success","failed","reversed"].includes(data.status)) return verify();
  db.prepare(
    "UPDATE earning_transfers SET status=?,provider_transfer_code=?,updated_at=? WHERE payout_id=? AND status NOT IN ('success','failed','reversed')",
  ).run(
    String(data.status || "pending"),
    String(data.transfer_code || ""),
    now(),
    id,
  );
}
