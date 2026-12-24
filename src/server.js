import { startSharedWorker } from './shared/worker.js';
import { startSettlementWorker } from './services/settlement.service.js';
import { app } from "./app.js";
import { env } from "./config/env.js";
import { bootstrapAdminFromEnv } from './services/admin-bootstrap.service.js';

try {
  const result = bootstrapAdminFromEnv();
  if (result !== 'disabled') console.log('[admin-bootstrap] ' + result);
} catch {
  // Never log raw configuration, credentials or database query parameters.
  console.error('[admin-bootstrap] Provisioning refused or failed. Existing accounts are unchanged; review environment settings.');
}


const server = app.listen(env.port, () => {
  console.log(`Gleenc API running at http://localhost:${env.port}`);
});
// Large media uploads can take longer than Node's default request window on mobile networks.
server.requestTimeout = 20 * 60 * 1000;
const workersEnabled = process.env.GLEENC_WORKERS_ENABLED !== 'false';
const stopSettlementWorker = workersEnabled ? startSettlementWorker() : () => {};
const stopSharedWorker = workersEnabled ? startSharedWorker() : () => {};
if (!workersEnabled) console.log('[workers] HTTP-only service; background workers disabled.');

function shutdown(signal) {
  console.log(`\n${signal} received. Closing Gleenc API...`);
  stopSettlementWorker();
  stopSharedWorker();

  server.close(() => {
    console.log("Gleenc API closed successfully.");
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
