import { pruneSecurityRateLimits } from "../lib/security-rate-limit-store.js";
import { logOperationalError } from "../lib/operational-log.js";
import { recordFinanceAttempt } from './finance.js';
import { expireGoogleFlows } from './google-flow.js';
import { db, transaction } from "../db/database.js";
import { now, lockUsers } from "./core.js";
import { publishDue } from "./catalogue.js";
import { ownedCheckout, releaseCheckoutStock } from "./checkout.js";
import { verifyCheckout, verifyWithdrawal, verifyTopup } from "./payments.js";
import { releaseEligible, processRefund, flagUnconfirmedDeliveries } from "./orders.js";
import { recoverPayment } from "./recovery.js";
import { syncLegacyPosts } from "./discovery.js";
import { sendPushJobs } from "./push.js";
import { sendWhatsAppDeliveryJobs } from "./whatsapp-delivery.js";
import { cleanupExpiredStories, publishDueSocialPosts } from "./community.js";
export async function runSharedJobs() {
  try { pruneSecurityRateLimits(db); } catch (error) { logOperationalError("security-counter-cleanup", error); }
  expireGoogleFlows();
  db.prepare("DELETE FROM shared_deletion_challenges WHERE expires_at<=? AND window_at<=?").run(now(),new Date(Date.now()-3600_000).toISOString());
  await cleanupExpiredStories();
  syncLegacyPosts();
  releaseEligible();
  const expired = db
    .prepare(
      "SELECT id,buyer_id,status FROM shared_checkouts WHERE expires_at<=? AND status IN ('ready','failed','initializing','pending') AND NOT EXISTS(SELECT 1 FROM shared_payment_incidents i WHERE i.reference=shared_checkouts.reference AND i.kind IN ('charge_reversed','charge_disputed')) ORDER BY expires_at LIMIT 100",
    )
    .all(now());
  for (const c of expired) {
    try {
      if (["initializing", "pending"].includes(c.status))
        await verifyCheckout(c.buyer_id, c.id);
      transaction(() => {
        lockUsers([c.buyer_id]);
        const current = ownedCheckout(c.buyer_id, c.id);
        if (
          ["ready", "failed"].includes(current.status) &&
          !current.authorization_url
        )
          releaseCheckoutStock(current, "expired");
      });
    } catch {
      /* An uncertain remote payment keeps its reservation until reconciled. */
    }
  }
  for (const r of db
    .prepare(
      "SELECT r.id FROM shared_refunds r LEFT JOIN shared_finance_attempts a ON a.kind='refund' AND a.target_id=r.id WHERE r.status IN ('queued','pending') ORDER BY COALESCE(a.last_attempt_at,''),r.created_at,r.id LIMIT 30",
    )
    .all()) {
    try {
      await processRefund(r.id);
      recordFinanceAttempt('refund',r.id);
    } catch(error) {recordFinanceAttempt('refund',r.id,error);}
  }
  for (const r of db
    .prepare(
      "SELECT r.id,r.user_id FROM shared_transfers r LEFT JOIN shared_finance_attempts a ON a.kind='withdrawal' AND a.target_id=r.id WHERE r.status='pending' ORDER BY COALESCE(a.last_attempt_at,''),r.created_at,r.id LIMIT 30",
    )
    .all()) {
    try {
      await verifyWithdrawal(r.user_id, r.id);
      recordFinanceAttempt('withdrawal',r.id);
    } catch(error) {recordFinanceAttempt('withdrawal',r.id,error);}
  }
  for (const r of db
    .prepare(
      "SELECT id,user_id FROM shared_topups WHERE status IN ('pending','initializing') AND NOT EXISTS(SELECT 1 FROM shared_payment_incidents i WHERE i.reference=shared_topups.reference AND i.kind IN ('charge_reversed','charge_disputed')) ORDER BY created_at LIMIT 30",
    )
    .all()) {
    try {
      await verifyTopup(r.user_id, r.id);
    } catch {}
  }
  for (const r of db
    .prepare(
      "SELECT r.id FROM shared_payment_recoveries r LEFT JOIN shared_finance_attempts a ON a.kind='recovery' AND a.target_id=r.id WHERE r.status IN ('queued','pending') ORDER BY COALESCE(a.last_attempt_at,''),r.created_at,r.id LIMIT 30",
    )
    .all()) {
    try {
      await recoverPayment(r.id);
      recordFinanceAttempt('recovery',r.id);
    } catch(error) {recordFinanceAttempt('recovery',r.id,error);}
  }
  db.prepare("DELETE FROM shared_delivery_response_links WHERE expires_at<=?").run(now());
  await sendPushJobs();
  await sendWhatsAppDeliveryJobs();
  db.prepare("DELETE FROM shared_download_tokens WHERE expires_at<?").run(
    now(),
  );
  db.prepare("DELETE FROM shared_identity_challenges WHERE expires_at<?").run(
    now(),
  );
  // Refresh history is retained for the full session lifetime to detect replay.
  db.prepare(
    "DELETE FROM shared_refresh_history WHERE session_id IN (SELECT id FROM shared_sessions WHERE expires_at<?)",
  ).run(now());
  db.prepare("DELETE FROM shared_sessions WHERE expires_at<?").run(now());
}
export function startSharedWorker() {
  let stopped = false,
    timer;
  const publish = () => {
    if (stopped) return;
    try { publishDue(); } catch (error) { logOperationalError("scheduled-products", error); }
    try { publishDueSocialPosts(); } catch (error) { logOperationalError("scheduled-social-posts", error); }
    try { flagUnconfirmedDeliveries(); } catch (error) { logOperationalError("delivery-review", error); }
  };
  const publishTimer = setInterval(publish, 15000);
  publishTimer.unref();
  publish();
  const tick = async () => {
    if (stopped) return;
    try {
      await runSharedJobs();
    } catch (error) {
      logOperationalError("shared-jobs", error);
    } finally {
      if (!stopped) {
        timer = setTimeout(tick, 60000);
        timer.unref();
      }
    }
  };
  timer = setTimeout(tick, 1000);
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(publishTimer);
  };
}
