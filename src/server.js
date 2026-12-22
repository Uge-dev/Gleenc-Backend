import { startSharedWorker } from './shared/worker.js';
import { startSettlementWorker } from './services/settlement.service.js';
import { app } from "./app.js";
import { env } from "./config/env.js";

const server = app.listen(env.port, () => {
  console.log(`Gleenc API running at http://localhost:${env.port}`);
});
// Large media uploads can take longer than Node's default request window on mobile networks.
server.requestTimeout = 20 * 60 * 1000;
const stopSettlementWorker = startSettlementWorker();
const stopSharedWorker=startSharedWorker();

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
