/** Shared one-worker supervision for manual and scheduled keyless reporting. No wallet/config/environment loader. */
import { spawn } from "node:child_process";
import { isSea } from "node:sea";
import { basename, dirname, join } from "node:path";
import type { BundleOptions } from "./run.ts";

export const REPORT_RPC_ENVS = [[1, "ETH_RPC_URLS"], [8453, "BASE_RPC_URLS"], [11155111, "ETH_SEPOLIA_RPC_URLS"], [84532, "BASE_SEPOLIA_RPC_URLS"]] as const;
export interface WorkerResult { status: "exited" | "timeout" | "interrupted" | "spawn-error"; exitCode: number | null; signal: NodeJS.Signals | null }
export function reportEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(["PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", ...REPORT_RPC_ENVS.map(x => x[1]), "HYPEREVM_RPC_URLS"]
    .flatMap(k => env[k] === undefined ? [] : [[k, env[k]]]));
}
function entry(): string[] {
  if (isSea()) return ["report-bundle"];
  const script = process.argv[1]!;
  return [ ...process.execArgv, ...(["lfa.ts", "lfa.cjs"].includes(basename(script)) ? [script, "report-bundle"] : [join(dirname(script), "report-bundle.ts")]) ];
}
export function bundleArguments(o: BundleOptions, workerMs: number): string[] {
  return ["--journal", o.journal, "--logs-dir", o.logs, "--output", o.output, "--account", o.account, "--evm-account", o.evmAccount,
    "--network", o.network, "--since", new Date(o.window.since).toISOString(), "--until", new Date(o.window.until).toISOString(),
    "--collector-ms", String(o.collectorMs ?? 120_000), "--worker-ms", String(workerMs), ...(o.gapCache && o.gapCacheSha256 ? ["--gap-cache", o.gapCache, "--gap-cache-sha256", o.gapCacheSha256] : []), ...(o.navCache && o.navCacheSha256 ? ["--nav-cache", o.navCache, "--nav-cache-sha256", o.navCacheSha256] : []), ...(o.maxBytes === undefined ? [] : ["--max-bytes", String(o.maxBytes)]), "--internal-worker"];
}
/** Resolves only after its OWN child exits. A recorded PID is never a signal target. */
export async function superviseBundle(o: BundleOptions, options: {
  workerMs: number; signal?: AbortSignal;
  /** Boot-monotonic deadline from a persisted watch; preparation must consume this same allowance. */
  notAfterMonotonicMs?: number;
  /** Return a validated held fence descriptor immediately before spawn. The child retains it until process exit. */
  inheritFence?: () => number;
  /** Tests may select a local worker fixture; never a CLI option. */
  entry?: readonly string[];
  quiet?: boolean;
}): Promise<WorkerResult> {
  const now = () => Number(process.hrtime.bigint()) / 1e6;
  const started = now(), deadline = Math.min(started + options.workerMs, options.notAfterMonotonicMs ?? Infinity);
  if (options.notAfterMonotonicMs !== undefined && !Number.isFinite(options.notAfterMonotonicMs)) throw new Error("invalid_report_worker_deadline");
  if (!Number.isSafeInteger(options.workerMs) || options.workerMs < 1 || options.workerMs > 300_000) throw new Error("invalid_report_worker_limit");
  if (options.signal?.aborted) return { status: "interrupted", exitCode: null, signal: null };
  const args = [...(options.entry ?? entry()), ...bundleArguments(o, options.workerMs)], env = reportEnvironment(process.env);
  const inherited = options.inheritFence?.();
  if (inherited !== undefined && (!Number.isSafeInteger(inherited) || inherited < 0)) throw new Error("invalid_report_worker_fence");
  if (now() >= deadline) return { status: "timeout", exitCode: null, signal: null };
  if (options.signal?.aborted) return { status: "interrupted", exitCode: null, signal: null };
  return new Promise(resolve => {
    let status: WorkerResult["status"] = "exited", settled = false;
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", options.quiet ? "ignore" : "inherit", options.quiet ? "ignore" : "inherit", "ipc", ...(inherited === undefined ? [] : [inherited])] });
    const stop = (reason: WorkerResult["status"]) => { if (status === "exited") status = reason; child.kill("SIGKILL"); };
    const abort = () => stop("interrupted");
    const timer = setTimeout(() => stop("timeout"), Math.max(0, deadline - now()));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return; settled = true; clearTimeout(timer); options.signal?.removeEventListener("abort", abort);
      resolve({ status, exitCode, signal });
    };
    child.once("error", () => { status = "spawn-error"; if (child.pid === undefined) finish(null, null); else child.kill("SIGKILL"); });
    child.once("exit", finish);
  });
}
