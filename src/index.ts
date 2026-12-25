import "dotenv/config";
import app from "./app";
import { pool } from "@workspace/db";
import { startScheduler } from "./lib/scheduler.js";

const rawPort = process.env["PORT"] ?? "3000";

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

try {
  await pool.query(
    'ALTER TABLE "results" ADD COLUMN IF NOT EXISTS "is_final" boolean NOT NULL DEFAULT false',
  );
  console.log("[Startup] Verified results.is_final database column");
} catch (error) {
  console.error(
    "[Startup] Could not ensure results.is_final exists; server startup aborted",
    error,
  );
  await pool.end();
  throw error;
}

startScheduler();

app.listen(port, "0.0.0.0", () => {
  console.log(`Server listening on port ${port}`);
});