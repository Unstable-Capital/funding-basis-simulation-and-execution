/**
 * The `swap-service` binary: aggregator-service's HTTP server (POST /v1/quote, GET /health) on 127.0.0.1, port PORT
 * or 8787 (config.execution.swapServiceUrl), at the version this strategy pins. It takes `--data-dir` (or
 * LFA_DATA_DIR) like lfa and reads only its own settings from that directory's .env (src/swap/service-env.ts);
 * variables already set win. SIGINT/SIGTERM let quotes in flight finish, then exit.
 *
 *   npm run swap-service
 *   swap-service --data-dir ~/.local/share/lfa
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { serve } from "aggregator-service";
import { dataDir, existingDataDir, takeDataDirFlag } from "../config/data-dir.ts";
import { swapServiceEnv } from "../swap/service-env.ts";

try {
  takeDataDirFlag();
  const envFile = join(existingDataDir(dataDir()), ".env");
  if (existsSync(envFile)) Object.assign(process.env, swapServiceEnv(parseEnv(readFileSync(envFile, "utf8"))));
  serve();
} catch (err) {
  // A bad setting (e.g. QUOTE_TIMEOUT_MS out of range), a missing data directory or an unreadable .env.
  console.error(`swap-service: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
