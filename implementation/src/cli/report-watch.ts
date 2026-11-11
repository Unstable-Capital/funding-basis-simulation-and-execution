/** Finite, resumable, keyless report scheduling. This command never starts, stops or signs a trading action. */
import { parseArgs } from "node:util";
import { timestamp } from "../health-report/model.ts";
import { ReportWatch, reportingClock } from "../report-watch/run.ts";
import { WatchStore } from "../report-watch/store.ts";
import { verifyWatch } from "../report-watch/verify.ts";
import type { WatchOptions } from "../report-watch/model.ts";

let watcher: ReportWatch | undefined, stopped = false;
const stop = () => { stopped = true; try { watcher?.stop(); } catch { process.exitCode = 1; } };
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
async function main() {
  const names = ["journal", "logs-dir", "output", "account", "evm-account", "network", "since", "until", "every-seconds", "collector-ms", "worker-ms", "final-grace-ms", "max-attempts", "bundle-max-bytes", "max-retained-bytes", "resume", "verify"];
  const { values: v } = parseArgs({ options: Object.fromEntries(names.map(n => [n, { type: "string" as const }])), strict: true, allowPositionals: false });
  if (v.verify) {
    if (Object.keys(v).length !== 1) throw new Error();
    const result = verifyWatch(v.verify); console.log(`Reporting watch integrity verified; coverage=${result.coverage}. This is not trading-stage qualification.`);
    process.exitCode = result.coverage === "complete" ? 0 : 2; return;
  }
  let store: WatchStore;
  if (v.resume) {
    if (Object.keys(v).length !== 1) throw new Error();
    store = WatchStore.reopen(v.resume);
  } else {
    const since = timestamp(v.since), until = timestamp(v.until);
    if (!v.output || !v.journal || !v["logs-dir"] || !v.account || !v["evm-account"] || since === undefined || until === undefined || !["mainnet", "testnet"].includes(v.network ?? "")) throw new Error();
    const options: WatchOptions = { journal: v.journal, logs: v["logs-dir"], account: v.account, evmAccount: v["evm-account"], network: v.network as "mainnet" | "testnet", since, until,
      everyMs: Number(v["every-seconds"] ?? 60) * 1000, collectorMs: Number(v["collector-ms"] ?? 120_000), workerMs: Number(v["worker-ms"] ?? 300_000),
      finalGraceMs: Number(v["final-grace-ms"] ?? 300_000), maxAttempts: Number(v["max-attempts"] ?? 1536), bundleMaxBytes: Number(v["bundle-max-bytes"] ?? (64 << 20)),
      maxRetainedBytes: Number(v["max-retained-bytes"] ?? 4 * 1024 ** 3) };
    store = WatchStore.create(v.output, options, reportingClock());
  }
  try {
    watcher = new ReportWatch(store); if (stopped) watcher.stop();
    console.log(`Reporting watch: ${store.root}. Inspect watch-report.md and index.json.`);
    const result = await watcher.run(); verifyWatch(store.root);
    console.log(`Reporting window closed; coverage=${result.coverage}. No trading shutdown or flatness is implied.`);
    process.exitCode = result.coverage === "complete" ? 0 : 2;
  } finally { watcher = undefined; store.close(); }
}
main().catch(() => { console.error("report-watch: could not complete or verify the reporting window; retain the private directory and inspect its events. Existing schedules and outputs are never reset."); process.exitCode = 1; })
  .finally(() => { for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, stop); });
