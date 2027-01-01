import express from "express";
import { accountDeletionRouter } from "./routes/account-deletion.routes.js";
import { deletionOrigins } from "./shared/account-deletion-challenge.js";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import crypto from "node:crypto";
import path from "node:path";
import { env } from "./config/env.js";
import { proxyTrust } from "./config/infrastructure-security.js";
import { browserOriginGuard } from "./middleware/browser-origin.js";
import { sessionCookieName } from "./lib/session.js";
import { cleanExpiredSessions, db } from "./db/database.js";
import { assertBetaWalletIsolation } from "./shared/beta-wallet-guard.js";
import { runStage3Migrations } from "./db/stage3-migrations.js";
import { optionalAuth } from "./middleware/auth.js";
import { staffRequestGuard, legacyStaffOrigin } from "./middleware/staff-guard.js";
import {
  errorHandler,
  notFoundHandler,
} from "./middleware/error-handler.js";
import { authRouter } from "./routes/auth.routes.js";
import { productRouter } from "./routes/product.routes.js";
import { orderRouter } from "./routes/order.routes.js";
import { savedRouter } from "./routes/saved.routes.js";
import { sellerRouter } from "./routes/seller.routes.js";
import { storeRouter } from "./routes/store.routes.js";
import { messageRouter } from "./routes/message.routes.js";
import { trustRouter } from "./routes/trust.routes.js";
import { securityRouter } from "./routes/security.routes.js";
import { subscriptionRouter } from "./routes/subscription.routes.js";
import { sellerVerificationRouter } from "./routes/seller-verification.routes.js";
import { paymentRouter } from "./routes/payment.routes.js";
import { cartRouter } from "./routes/cart.routes.js";
import { userRouter } from "./routes/user.routes.js";
import { notificationRouter } from "./routes/notification.routes.js";
import { diagnosticsRouter } from "./routes/diagnostics.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import { adminOperationsRouter } from "./routes/admin-operations.routes.js";
import { operationsOrigin } from "./shared/admin-operations.js";
import { deliveryRouter } from "./routes/delivery.routes.js";
import { kycRouter } from "./routes/kyc.routes.js";
import { locationRouter } from "./routes/location.routes.js";
import { buyerRouter } from "./routes/buyer.routes.js";
import { webhookRouter } from "./routes/webhook.routes.js";
import { verificationRouter } from "./routes/verification.routes.js";

import { runCommerceMigrations } from './db/commerce-migrations.js';
import { commerceRouter } from './routes/commerce.routes.js';
import { socialRouter } from './routes/social.routes.js';
import { earningRouter } from './routes/earning.routes.js';

import { migrateShared } from './shared/migrations.js';
import { syncLegacyPosts } from './shared/discovery.js';
import { mobilePaymentReturnRouter } from "./routes/mobile-payment-return.routes.js";
import { sharePreviewRouter } from "./routes/share-preview.routes.js";
import { appLinkAssociationRouter } from "./routes/app-link-association.routes.js";
import { sharedRouter } from './routes/shared/api.routes.js';
import { deliveryResponseOrigins } from './shared/delivery-followups.js';

export const app = express();

cleanExpiredSessions();
runStage3Migrations();
runCommerceMigrations();
migrateShared();
assertBetaWalletIsolation(db, env);
syncLegacyPosts();

function normalizeCorsOrigin(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

const allowedCorsOrigins = new Set(
  [...(env.corsOrigins || [env.frontendUrl]), ...deliveryResponseOrigins(), operationsOrigin(), ...deletionOrigins(), legacyStaffOrigin()]
    .filter(Boolean)
    .map(normalizeCorsOrigin)
    .filter(Boolean),
);

const corsOptions = {
  origin(origin, callback) {
    if (!origin) {
      callback(null, true);
      return;
    }

    if (allowedCorsOrigins.has(normalizeCorsOrigin(origin))) {
      callback(null, true);
      return;
    }

    const error = new Error("CORS origin is not allowed.");
    error.status = 403;
    callback(error);
  },
  credentials: true,
  optionsSuccessStatus: 204,
};

app.set("trust proxy", proxyTrust());
app.use((req, res, next) => {
  // Server-generated IDs avoid logging an arbitrary client-supplied value.
  const requestId = crypto.randomUUID();

  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
});
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
app.use(
  cors(corsOptions),
);
app.use(express.json({
  limit: "1mb",
  verify: (req, _res, buffer) => {
    req.rawBody = Buffer.from(buffer);
  },
}));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(cookieParser());
app.use("/uploads", express.static(path.resolve(env.uploadsPath)));
app.use(optionalAuth);
app.use(browserOriginGuard({ enabled: env.isProduction, allowedOrigins: allowedCorsOrigins, userOrigins: new Set(env.corsOrigins), sessionCookieName }));
app.use(staffRequestGuard);

app.get("/", (_req, res) => {
  res.json({
    message: "Gleenc backend is running",
    service: "gleank-api",
  });
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "gleank-api",
    fulfillmentModel: "seller-managed-buyer-confirmed-v1",
    release:
      process.env.RENDER_GIT_COMMIT ||
      process.env.GIT_COMMIT_SHA ||
      "local",
    timestamp: new Date().toISOString(),
  });
});

app.use("/account-deletion", accountDeletionRouter);
app.use("/.well-known", appLinkAssociationRouter);
app.use("/share", sharePreviewRouter);
app.use("/payment/mobile-return", mobilePaymentReturnRouter);
app.use("/api/v2/admin/operations", adminOperationsRouter);
app.use("/api/v2", sharedRouter);
app.use("/api/commerce", commerceRouter);
app.use("/api/social", socialRouter);
app.use("/api/earning", earningRouter);
app.use("/api/auth", authRouter);

app.use("/api/products", productRouter);
app.use("/api/orders", orderRouter);
app.use("/api/delivery", deliveryRouter);
app.use("/api/saved", savedRouter);
app.use("/api/users", userRouter);
app.use("/api/buyer", buyerRouter);
app.use("/api/stores", storeRouter);

app.use("/api/seller", sellerRouter);


app.use("/api/messages", messageRouter);
app.use("/api/trust", trustRouter);
app.use("/api/kyc", kycRouter);
app.use("/api/location", locationRouter);
app.use("/api/webhooks", webhookRouter);
app.use("/api/verification", verificationRouter);
app.use("/api/security", securityRouter);
app.use("/api/subscriptions", subscriptionRouter);
app.use("/api/seller-verification", sellerVerificationRouter);
app.use("/api/payments", paymentRouter);
app.use("/api/cart", cartRouter);
app.use("/api/notifications", notificationRouter);
app.use("/api/diagnostics", diagnosticsRouter);
app.use("/api/admin", adminRoutes);


app.use(notFoundHandler);
app.use(errorHandler);
