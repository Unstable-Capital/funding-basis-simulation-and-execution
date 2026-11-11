/** Keyless reporting with a separate hard-deadline supervisor. No wallet/config/.env loader. */
import { spawn } from "node:child_process";
import { isSea } from "node:sea";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { generateBundle } from "../report-bundle/run.ts";
import { verifyBundle } from "../report-bundle/verify.ts";
import { publicReadSources as economicSources } from "../run-evidence/io.ts";
import { publicReadSources as gapSources } from "../execution-gaps/io.ts";
import { timestamp } from "../health-report/model.ts";
import { installProxyFromEnv } from "../net/proxy.ts";

declare const LFA_BUILD: string | undefined;
const RPC_ENVS = [[1, "ETH_RPC_URLS"], [8453, "BASE_RPC_URLS"], [11155111, "ETH_SEPOLIA_RPC_URLS"], [84532, "BASE_SEPOLIA_RPC_URLS"]] as const;
let supervisedWorker = false;
const supervisorExited = () => process.exit(1);
async function main() {
  const { values: v } = parseArgs({ options: { journal: { type: "string" }, "logs-dir": { type: "string" }, output: { type: "string" }, account: { type: "string" }, "evm-account": { type: "string" }, network: { type: "string" }, since: { type: "string" }, until: { type: "string" }, "collector-ms": { type: "string" }, "worker-ms": { type: "string" }, "internal-worker": { type: "boolean" }, verify: { type: "string" } }, strict: true, allowPositionals: false });
  if (v.verify) { const result = verifyBundle(v.verify); console.log(`Report bundle integrity: verified; outcome=${result.outcome}. Generation integrity does not qualify a trading stage.`); if (result.outcome !== "complete") process.exitCode = 2; return; }
  const since = timestamp(v.since), until = timestamp(v.until), collectorMs = Number(v["collector-ms"] ?? 120_000), workerMs = Number(v["worker-ms"] ?? 300_000);
  if (!v.journal || !v["logs-dir"] || !v.output || !v.account || !v["evm-account"] || !["mainnet", "testnet"].includes(v.network ?? "") || since === undefined || until === undefined || !Number.isSafeInteger(workerMs) || workerMs < 1 || workerMs > 300_000) throw new Error("invalid_arguments");
  if (!v["internal-worker"]) {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ["PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", ...RPC_ENVS.map(x => x[1]), "HYPEREVM_RPC_URLS"]) if (process.env[name] !== undefined) env[name] = process.env[name];
    const args = process.argv.slice(2).concat("--internal-worker");
    const entry = isSea() ? ["report-bundle"] : [...process.execArgv, process.argv[1]!, ...(basename(process.argv[1]!) === "lfa.ts" || basename(process.argv[1]!) === "lfa.cjs" ? ["report-bundle"] : [])];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [...entry, ...args], { env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
      let timedOut = false, interrupted = false;
      const stop = () => { interrupted = true; child.kill("SIGKILL"); };
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
      const cleanup = () => { clearTimeout(timer); for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, stop); };
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, workerMs);
      child.once("error", () => { cleanup(); reject(new Error("worker_failed")); });
      child.once("exit", code => { cleanup(); if (timedOut) { console.error("report-bundle: worker deadline reached; verify the completion marker before using any output."); process.exitCode = 1; } else process.exitCode = interrupted ? 1 : code ?? 1; resolve(); });
    });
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
  const result = await generateBundle({ journal: v.journal, logs: v["logs-dir"], output: v.output, account: v.account, evmAccount: v["evm-account"], network, window: { since, until }, collectorMs, supervisorMs: workerMs, build: typeof LFA_BUILD === "string" ? LFA_BUILD : "source" }, { economics: economicSources(rpcs, network), gaps: gapSources(rpcs, network) });
  verifyBundle(v.output);
  console.log(`Report bundle: ${result.outcome}. Output: ${result.output}. Inspect health-report.md and manifest.json; completion does not qualify a trading stage.`);
  if (result.outcome !== "complete") process.exitCode = result.outcome === "error" ? 1 : 2;
}
main().catch(() => { console.error("report-bundle: could not complete or verify the bundle. Check explicit public identities, UTC bounds, readable inputs and a new absolute output directory. Existing outputs are never overwritten."); process.exitCode = 1; }).finally(() => {
  if (supervisedWorker) { process.off("disconnect", supervisorExited); if (process.connected) process.disconnect?.(); }
});
