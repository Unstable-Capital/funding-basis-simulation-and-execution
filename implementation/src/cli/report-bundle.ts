import { publicWalletReads } from "../wallet-accounting/source.ts";
/** Keyless reporting with a separate hard-deadline supervisor. No wallet/config/.env loader. */
import { publicNavCreditReads } from "../nav-credit-history/source.ts";
import { parseArgs } from "node:util";
import { generateBundle } from "../report-bundle/run.ts";
import { verifyBundle } from "../report-bundle/verify.ts";
import { publicReadSources as economicSources } from "../run-evidence/io.ts";
import { publicReadSources as gapSources } from "../execution-gaps/io.ts";
import { timestamp } from "../health-report/model.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { REPORT_RPC_ENVS as RPC_ENVS, superviseBundle } from "../report-bundle/supervise.ts";

declare const LFA_BUILD: string | undefined;
let supervisedWorker = false;
const supervisorExited = () => process.exit(1);
async function main() {
  const { values: v } = parseArgs({ options: { journal: { type: "string" }, "logs-dir": { type: "string" }, output: { type: "string" }, account: { type: "string" }, "evm-account": { type: "string" }, network: { type: "string" }, since: { type: "string" }, until: { type: "string" }, "collector-ms": { type: "string" }, "worker-ms": { type: "string" }, "max-bytes": { type: "string" }, "internal-worker": { type: "boolean" }, "gap-cache": { type: "string" }, "gap-cache-sha256": { type: "string" }, "nav-cache": { type: "string" }, "nav-cache-sha256": { type: "string" }, verify: { type: "string" } }, strict: true, allowPositionals: false });
  if (v.verify) { const result = verifyBundle(v.verify); console.log(`Report bundle integrity: verified; outcome=${result.outcome}. Generation integrity does not qualify a trading stage.`); if (result.outcome !== "complete") process.exitCode = 2; return; }
  const since = timestamp(v.since), until = timestamp(v.until), collectorMs = Number(v["collector-ms"] ?? 120_000), workerMs = Number(v["worker-ms"] ?? 300_000);
  if (!v.journal || !v["logs-dir"] || !v.output || !v.account || !v["evm-account"] || !["mainnet", "testnet"].includes(v.network ?? "") || since === undefined || until === undefined || !Number.isSafeInteger(workerMs) || workerMs < 1 || workerMs > 300_000) throw new Error("invalid_arguments");
  if (!v["internal-worker"]) {
    const controller = new AbortController(), stop = () => controller.abort();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
    try {
      const result = await superviseBundle({ journal: v.journal, logs: v["logs-dir"], output: v.output, account: v.account, evmAccount: v["evm-account"],
        gapCache: v["gap-cache"], gapCacheSha256: v["gap-cache-sha256"], navCache: v["nav-cache"], navCacheSha256: v["nav-cache-sha256"], network: v.network as "mainnet" | "testnet", window: { since, until }, collectorMs, ...(v["max-bytes"] === undefined ? {} : { maxBytes: Number(v["max-bytes"]) }) }, { workerMs, signal: controller.signal });
      if (result.status === "timeout") console.error("report-bundle: worker deadline reached; verify the completion marker before using any output.");
      process.exitCode = result.status === "exited" ? result.exitCode ?? 1 : 1;
    } finally { for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, stop); }
    return;
  }
  // A supervisor killed before its timer fires must not leave an orphaned collector behind.
  supervisedWorker = true;
  process.once("disconnect", supervisorExited);
  if (!process.send || !process.connected) throw new Error("supervisor_required");
  const network = v.network as "mainnet" | "testnet", rpcs = new Map<number, string[]>();
  for (const [chain, name] of [...RPC_ENVS, [network === "mainnet" ? 999 : 998, "HYPEREVM_RPC_URLS"]] as [number, string][]) {
    const urls = process.env[name]?.split(",").map(x => x.trim()).filter(Boolean) ?? [];
    for (const value of urls) if (!["http:", "https:"].includes(new URL(value).protocol)) throw new Error("invalid_rpc_protocol");
    if (urls.length) rpcs.set(chain, urls.slice(0, 3));
  }
  installProxyFromEnv();
  const result = await generateBundle({ journal: v.journal, logs: v["logs-dir"], output: v.output, account: v.account, evmAccount: v["evm-account"], network, gapCache: v["gap-cache"], gapCacheSha256: v["gap-cache-sha256"], navCache: v["nav-cache"], navCacheSha256: v["nav-cache-sha256"], window: { since, until }, collectorMs, supervisorMs: workerMs,
    ...(v["max-bytes"] === undefined ? {} : { maxBytes: Number(v["max-bytes"]) }), build: typeof LFA_BUILD === "string" ? LFA_BUILD : "source" }, { economics: economicSources(rpcs, network), gaps: gapSources(rpcs, network),
    wallet: publicWalletReads(rpcs.get(8453) ?? ["https://mainnet.base.org"]),
    nav: publicNavCreditReads({ 8453: rpcs.get(8453) ?? ["https://mainnet.base.org"], 999: rpcs.get(999) ?? ["https://rpc.hyperliquid.xyz/evm"] }) });
  verifyBundle(v.output);
  console.log(`Report bundle: ${result.outcome}. Output: ${result.output}. Inspect health-report.md and manifest.json; completion does not qualify a trading stage.`);
  if (result.outcome !== "complete") process.exitCode = result.outcome === "error" ? 1 : 2;
}
main().catch(() => { console.error("report-bundle: could not complete or verify the bundle. Check explicit public identities, UTC bounds, readable inputs and a new absolute output directory. Existing outputs are never overwritten."); process.exitCode = 1; }).finally(() => {
  if (supervisedWorker) { process.off("disconnect", supervisorExited); if (process.connected) process.disconnect?.(); }
});
