// Isolated embedded-PostgreSQL check. Never connects to production or changes the source tree.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const require = createRequire(import.meta.url),
  pglite = require.resolve("@electric-sql/pglite");
const scratch = await fs.mkdtemp(
    path.join(os.tmpdir(), "gleenc-postgres-parity-"),
  ),
  copy = path.join(scratch, "backend");
try {
  await fs.cp(root, copy, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(root, source).split(path.sep);
      return (
        !["node_modules", "data", "uploads", ".git"].includes(relative[0]) &&
        !relative.at(-1).startsWith(".env")
      );
    },
  });
  await fs.symlink(
    path.join(root, "node_modules"),
    path.join(copy, "node_modules"),
    "dir",
  );
  await fs.writeFile(
    path.join(copy, "src/db/postgres-sync-worker.js"),
    `import fs from 'node:fs/promises';
import {parentPort} from 'node:worker_threads';
import {PGlite} from ${JSON.stringify(pglite)};
const database=new PGlite();await database.waitReady;let queue=Promise.resolve();
parentPort.on('message',message=>{queue=queue.then(async()=>{try{let result;if(message.type==='exec'){await database.exec(message.sql);result={rowCount:0,rows:[]};}else{const r=await database.query(message.sql,message.params||[]);result={rowCount:r.affectedRows||0,rows:r.rows||[]};}await fs.writeFile(message.responsePath,JSON.stringify({ok:true,result}));Atomics.store(new Int32Array(message.signal),0,1);}catch(error){await fs.writeFile(message.responsePath,JSON.stringify({ok:false,error:{message:error.message,code:error.code,detail:error.detail}}));Atomics.store(new Int32Array(message.signal),0,2);}Atomics.notify(new Int32Array(message.signal),0);});});`,
  );
  const financeOnly = process.argv.includes('--finance');
  const securityOnly = process.argv.includes('--security');
  if (financeOnly && securityOnly) throw new Error('Choose one suite group.');
  const suites = securityOnly ? ['security-operations-phase6.test.js'] : financeOnly ? ['payment-security-completion.test.js','payment-security-phase5.test.js','finance-settlement.test.js'] : ['shared.test.js', 'mobile-completion.test.js', 'email-code.test.js', 'mobile-repair.test.js'];
  for (const suite of suites) {
    const testFile = path.join(copy, 'test', suite);
    let source = await fs.readFile(testFile, 'utf8');
    source = source.replace(/DATABASE_PROVIDER:\s*["']sqlite["']/, "DATABASE_PROVIDER:'postgres'");
    if (suite === 'mobile-completion.test.js' || suite === 'email-code.test.js' || suite === 'mobile-repair.test.js') {
      source = source.replace(/DATABASE_URL:\s*["']["']/, "DATABASE_URL:'postgresql://test:test@localhost:5432/gleenc?sslmode=disable'");
    } else {
      source = source.replace("DATABASE_PROVIDER:'postgres'", "DATABASE_PROVIDER:'postgres',DATABASE_URL:'postgresql://test:test@localhost:5432/gleenc?sslmode=disable'");
    }
    source += "\ntest.after(async()=>{await db.close();});\n";
    await fs.writeFile(testFile, source);
  }
  console.log(
    "Testing with embedded PostgreSQL. Network, Neon TLS and multi-process concurrency need a staging check.",
  );
  // Run one file in one Node process. This limits local WASM/worker resource
  // use, identifies the slow suite, and avoids orphaned test-runner children.
  const suiteTimeoutMs = Number(process.env.GLEENC_PARITY_SUITE_TIMEOUT_MS || 300000);
  if (!Number.isSafeInteger(suiteTimeoutMs) || suiteTimeoutMs < 1000 || suiteTimeoutMs > 3600000)
    throw new Error("GLEENC_PARITY_SUITE_TIMEOUT_MS must be 1000–3600000 milliseconds.");
  const results = [];
  for (const suite of suites) {
    console.log("\n=== PostgreSQL suite:", suite, "===");
    const started = Date.now();
    const result = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--test", "--test-isolation=none", "--test-reporter=spec", "test/" + suite],
        { cwd: copy, stdio: "inherit" },
      );
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        console.error("TIMEOUT:", suite, "did not finish within", suiteTimeoutMs / 1000, "seconds.");
        child.kill("SIGKILL");
      }, suiteTimeoutMs);
      const heartbeat = setInterval(() => {
        console.log("[parity] Still running", suite, "—", Math.floor((Date.now() - started) / 1000), "seconds elapsed");
      }, 30000);
      const stopTimers = () => { clearTimeout(timer); clearInterval(heartbeat); };
      child.once("error", error => { stopTimers(); reject(error); });
      child.once("exit", (code, signal) => {
        stopTimers();
        resolve({ suite, code, signal, timedOut, seconds: Math.round((Date.now() - started) / 1000), passed: !timedOut && code === 0 && !signal });
      });
    });
    results.push(result);
    console.log(result.passed ? "PASSED:" : "FAILED:", suite, "(" + result.seconds + "s)", result.timedOut ? "TIMEOUT" : result.signal || "");
  }
  console.log("\n=== PostgreSQL parity summary ===");
  for (const result of results) {
    console.log(result.passed ? "PASS" : "FAIL", result.suite, result.timedOut ? "(timed out)" : result.signal ? "(" + result.signal + ")" : "(exit " + result.code + ")");
  }
  const passed = results.filter(result => result.passed).length;
  console.log(passed + "/" + results.length + " suites passed");
  process.exitCode = passed === results.length ? 0 : 1;
} finally {
  await fs.rm(scratch, { recursive: true, force: true });
}
