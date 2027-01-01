import { createHmac } from "node:crypto";
import { HttpError } from "./http-error.js";

// Counters are ephemeral security metadata, not raw IPs or account identifiers.
export function migrateSecurityRateLimits(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS security_rate_limits (
      key_hash TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      hit_count INTEGER NOT NULL CHECK(hit_count>=0),
      reset_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS security_rate_limits_expiry_idx ON security_rate_limits(reset_at_ms);
  `);
}

// Bounded cleanup, rechecking expiry so a renewed counter cannot be removed.
export function pruneSecurityRateLimits(database, at = Date.now(), limit = 500) {
  if (!Number.isSafeInteger(at) || !Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid security counter cleanup bounds.");
  return database.prepare(`
    DELETE FROM security_rate_limits WHERE key_hash IN (
      SELECT key_hash FROM security_rate_limits WHERE reset_at_ms<=?
      ORDER BY reset_at_ms,key_hash LIMIT ?
    ) AND reset_at_ms<=?
  `).run(at, limit, at).changes;
}

export class SecurityRateLimitStore {
  localKeys = false;

  constructor({ database, scope, secret, clock = Date.now }) {
    if (!/^[a-z0-9-]{1,64}$/.test(scope) || typeof secret !== "string" || !secret)
      throw new Error("Invalid security rate limit configuration.");
    this.database = database;
    this.scope = scope;
    this.prefix = scope + ":";
    this.secret = secret;
    this.clock = clock;
  }

  init({ windowMs, skipSuccessfulRequests, skipFailedRequests }) {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > 86400000 ||
        skipSuccessfulRequests || skipFailedRequests)
      throw new Error("Security counters require a bounded window and count all attempts.");
    this.windowMs = windowMs;
  }

  digest(key) {
    return createHmac("sha256", this.secret)
      .update(JSON.stringify(["gleenc-rate-limit-v1", this.scope, String(key)])).digest("hex");
  }

  increment(key) {
    if (!this.windowMs) throw new HttpError(503, "Request protection is temporarily unavailable.");
    const now = this.clock();
    try {
      // One atomic upsert; no process-local read/modify/write race. Preserve the
      // first request's window, reset at expiry and saturate the integer safely.
      const row = this.database.prepare(`
        INSERT INTO security_rate_limits(key_hash,scope,hit_count,reset_at_ms) VALUES(?,?,1,?)
        ON CONFLICT(key_hash) DO UPDATE SET
          hit_count=CASE WHEN security_rate_limits.reset_at_ms<=? THEN 1
            WHEN security_rate_limits.hit_count<2147483647 THEN security_rate_limits.hit_count+1
            ELSE security_rate_limits.hit_count END,
          reset_at_ms=CASE WHEN security_rate_limits.reset_at_ms<=? THEN excluded.reset_at_ms
            ELSE security_rate_limits.reset_at_ms END
        RETURNING hit_count,reset_at_ms
      `).get(this.digest(key), this.scope, now + this.windowMs, now, now);
      const totalHits = Number(row?.hit_count), resetAt = Number(row?.reset_at_ms);
      if (!Number.isSafeInteger(totalHits) || totalHits < 1 ||
          !Number.isSafeInteger(resetAt) || resetAt <= now)
        throw new Error("Invalid rate limit counter.");
      return { totalHits, resetTime: new Date(resetAt) };
    } catch {
      // Never allow a high-risk request to proceed without its limiter.
      throw new HttpError(503, "Request protection is temporarily unavailable. Please try again shortly.");
    }
  }

  get(key) {
    const row = this.database.prepare("SELECT hit_count,reset_at_ms FROM security_rate_limits WHERE key_hash=? AND reset_at_ms>?")
      .get(this.digest(key), this.clock());
    return row ? { totalHits: Number(row.hit_count), resetTime: new Date(Number(row.reset_at_ms)) } : undefined;
  }

  // Required by express-rate-limit. This configuration counts all requests,
  // so normal middleware execution never decrements a prior request.
  decrement(key) {
    this.database.prepare("UPDATE security_rate_limits SET hit_count=hit_count-1 WHERE key_hash=? AND reset_at_ms>? AND hit_count>0")
      .run(this.digest(key), this.clock());
  }

  resetKey(key) {
    this.database.prepare("DELETE FROM security_rate_limits WHERE key_hash=?").run(this.digest(key));
  }
}
