import { accountEvent } from "../shared/account-events.js";
import crypto from "node:crypto";
import { db, transaction } from "../db/database.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/http-error.js";
import { serializeUser } from "../lib/serializers.js";
import { createSecurityEvent } from "./security.service.js";
import { sendEmailVerificationCode } from "./email.service.js";

const LIFETIME_MS = 10 * 60_000;
const COOLDOWN_MS = 60_000;
const WINDOW_MS = 60 * 60_000;
const MAX_SENDS = 5;
const MAX_ATTEMPTS = 5;
const MAX_WINDOW_ATTEMPTS = 20;

// Additive migration; no existing account, payment or escrow records are changed.
db.exec(`CREATE TABLE IF NOT EXISTS email_verification_codes (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  challenge_id TEXT NOT NULL DEFAULT '',
  code_digest TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  used_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  pending_id TEXT NOT NULL DEFAULT '',
  last_requested_at TEXT,
  send_window_at TEXT NOT NULL,
  send_count INTEGER NOT NULL DEFAULT 0,
  verify_window_at TEXT NOT NULL,
  verify_count INTEGER NOT NULL DEFAULT 0
);`);

function lockAccount(userId) {
  // Locks the user row on PostgreSQL and serializes writes on SQLite.
  db.prepare("UPDATE users SET updated_at=updated_at WHERE id=?").run(userId);
  const user = db.prepare("SELECT * FROM users WHERE id=? AND is_active=1").get(userId);
  if (!user) throw new HttpError(404, "Account was not found.");
  return user;
}

function digest(userId, email, challengeId, code) {
  return crypto.createHmac("sha256", env.jwtSecret)
    .update(JSON.stringify(["email-verification-code-v1", userId, email, challengeId, code]))
    .digest("hex");
}

export async function requestEmailCode(userId, meta = {}, { token } = {}) {
  const reservation = transaction(() => {
    const user = lockAccount(userId);
    if (user.email_verified) return { alreadyVerified: true };
    const time = Date.now();
    const timestamp = new Date(time).toISOString();
    const old = db.prepare("SELECT * FROM email_verification_codes WHERE user_id=?").get(userId);
    if (old?.last_requested_at && time - Date.parse(old.last_requested_at) < COOLDOWN_MS) {
      throw new HttpError(429, "Please wait 60 seconds before requesting another code.");
    }
    const freshWindow = !old || time - Date.parse(old.send_window_at) >= WINDOW_MS;
    if (!freshWindow && Number(old.send_count) >= MAX_SENDS) {
      throw new HttpError(429, "Too many verification emails. Try again in one hour.");
    }
    const pendingId = crypto.randomUUID();
    db.prepare(`INSERT INTO email_verification_codes
      (user_id,email,pending_id,last_requested_at,send_window_at,send_count,verify_window_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      pending_id=excluded.pending_id,last_requested_at=excluded.last_requested_at,
      send_window_at=excluded.send_window_at,send_count=excluded.send_count`)
      .run(userId, user.email, pendingId, timestamp,
        freshWindow ? timestamp : old.send_window_at,
        freshWindow ? 1 : Number(old.send_count) + 1, timestamp);
    return { user, pendingId };
  });
  if (reservation.alreadyVerified) {
    return { alreadyVerified: true, message: "Your email is already verified." };
  }

  const { user, pendingId } = reservation;
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
  try {
    await sendEmailVerificationCode({ to: user.email, name: user.name, code, token });
  } catch {
    // Keep an earlier delivered code usable when a resend fails.
    db.prepare("UPDATE email_verification_codes SET pending_id='' WHERE user_id=? AND pending_id=?")
      .run(userId, pendingId);
    throw new HttpError(502, "We could not send your verification code. Please try again shortly.");
  }

  const result = transaction(() => {
    const current = lockAccount(userId);
    if (current.email_verified || current.email !== user.email) {
      db.prepare("UPDATE email_verification_codes SET pending_id='' WHERE user_id=? AND pending_id=?")
        .run(userId, pendingId);
      return { alreadyVerified: Boolean(current.email_verified) };
    }
    const expiresAt = new Date(Date.now() + LIFETIME_MS).toISOString();
    const updated = db.prepare(`UPDATE email_verification_codes SET email=?,challenge_id=?,
      code_digest=?,expires_at=?,used_at=NULL,attempts=0,pending_id=''
      WHERE user_id=? AND pending_id=?`)
      .run(user.email, pendingId, digest(userId, user.email, pendingId, code),
        expiresAt, userId, pendingId);
    if (updated.changes !== 1) return { superseded: true };
    createSecurityEvent(userId, "email_verification_code_sent", {}, meta);
    return { expiresAt };
  });
  if (result.superseded) throw new HttpError(409, "A newer code was requested. Use the latest email.");
  return {
    message: result.alreadyVerified ? "Your email is already verified." : "A six-digit code has been sent to your email.",
    ...(result.alreadyVerified ? { alreadyVerified: true } : {}),
    expiresAt: result.expiresAt,
    resendAfterSeconds: 60,
  };
}

export function verifyEmailCode(userId, input, meta = {}) {
  const code = typeof input?.code === "string" ? input.code.trim() : "";
  // Errors are returned from the transaction and thrown after commit, so failed
  // attempt counters cannot be rolled back by an HTTP validation error.
  const result = transaction(() => {
    const user = lockAccount(userId);
    if (user.email_verified) return { error: new HttpError(409, "Your email is already verified.") };
    const row = db.prepare("SELECT * FROM email_verification_codes WHERE user_id=?").get(userId);
    const time = Date.now();
    if (!row?.code_digest || row.used_at || row.email !== user.email || Date.parse(row.expires_at) <= time) {
      return { error: new HttpError(422, "This code has expired or is unavailable. Request a new code.") };
    }
    const freshWindow = time - Date.parse(row.verify_window_at) >= WINDOW_MS;
    const windowCount = freshWindow ? 0 : Number(row.verify_count);
    if (Number(row.attempts) >= MAX_ATTEMPTS || windowCount >= MAX_WINDOW_ATTEMPTS) {
      return { error: new HttpError(429, "Too many incorrect attempts. Request a new code or try again later.") };
    }
    const timestamp = new Date(time).toISOString();
    db.prepare(`UPDATE email_verification_codes SET attempts=attempts+1,
      verify_window_at=?,verify_count=? WHERE user_id=?`)
      .run(freshWindow ? timestamp : row.verify_window_at, windowCount + 1, userId);
    const candidate = digest(userId, user.email, row.challenge_id, code);
    const matches = /^\d{6}$/.test(code) && crypto.timingSafeEqual(
      Buffer.from(candidate, "hex"), Buffer.from(row.code_digest, "hex"));
    if (!matches) return { error: new HttpError(422, "That code is incorrect. Check the latest email and try again.") };
    db.prepare("UPDATE email_verification_codes SET used_at=?,code_digest='',pending_id='' WHERE user_id=?")
      .run(timestamp, userId);
    db.prepare("UPDATE users SET email_verified=1,email_verified_at=?,updated_at=? WHERE id=?")
      .run(timestamp, timestamp, userId);
    db.prepare("UPDATE email_verification_tokens SET used_at=? WHERE user_id=? AND used_at IS NULL")
      .run(timestamp, userId);
    createSecurityEvent(userId, "email_verified", { method: "email_code" }, meta);
    accountEvent(userId, "email-verified");
    return { user: serializeUser(db.prepare("SELECT * FROM users WHERE id=?").get(userId)) };
  });
  if (result.error) throw result.error;
  return { message: "Email verified successfully.", user: result.user };
}
