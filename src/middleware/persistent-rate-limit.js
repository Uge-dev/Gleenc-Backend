import rateLimit from "express-rate-limit";
import { db } from "../db/database.js";
import { env } from "../config/env.js";
import { SecurityRateLimitStore } from "../lib/security-rate-limit-store.js";

export function persistentRateLimit(scope, options) {
  if (options.skipSuccessfulRequests || options.skipFailedRequests || options.store || options.passOnStoreError)
    throw new Error("High-risk limits must count all attempts and fail closed.");
  return rateLimit({
    ...options,
    store: new SecurityRateLimitStore({ database: db, scope, secret: env.jwtSecret }),
    passOnStoreError: false,
  });
}
