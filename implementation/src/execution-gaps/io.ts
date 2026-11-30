import { constants, closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { ExecutionGapReport, ReadSources } from "./collect.ts";
import { LIMITS, type Network } from "./model.ts";

export async function boundedEvidenceJson(response: Response, maxBytes: number = LIMITS.reportBytes): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(response.status === 429 || response.status >= 500 ? "temporarily_unavailable" : "request_failed");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error("request_failed");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => {}); }
}

export async function boundedEvidencePost(url: string, body: unknown, signal: AbortSignal, maxBytes?: number): Promise<unknown> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal, redirect: "error" });
  return boundedEvidenceJson(response, maxBytes);
}

/** Fixed read-only endpoints/methods; no signer, wallet environment loading, /exchange or eth_send* capability. */
export function publicReadSources(rpcs: ReadonlyMap<number, readonly string[]>, network: Network): ReadSources {
  const host = network === "mainnet" ? "hyperliquid.xyz" : "hyperliquid-testnet.xyz";
  let id = 0;
  return {
    async evm(chainId, method, params, signal) {
      if (!["eth_chainId", "eth_getTransactionReceipt", "eth_getBlockByHash"].includes(method)) throw new Error("request_failed");
      const urls = rpcs.get(chainId);
      if (!urls?.length) throw new Error("request_failed");
      for (const url of urls.slice(0, 3)) {
        if (signal.aborted) throw new Error("request_timeout");
        try {
          const requestId = ++id;
          const response = await boundedEvidencePost(url, { jsonrpc: "2.0", id: requestId, method, params }, signal) as { id?: unknown; result?: unknown; error?: unknown };
          if (response.id !== requestId || response.error || response.result === undefined) throw new Error("request_failed");
          return response.result;
        } catch { /* Try the next configured endpoint under the same bounded request. Never retain its raw error. */ }
      }
      throw new Error("request_failed");
    },
    info: (body, signal) => {
      if (body.type !== "orderStatus" && body.type !== "userFillsByTime") throw new Error("request_failed");
      return boundedEvidencePost(`https://api.${host}/info`, body, signal);
    },
    explorer: (body, signal) => {
      if (body.type !== "txDetails" && body.type !== "blockDetails") throw new Error("request_failed");
      return boundedEvidencePost(`https://rpc.${host}/explorer`, body, signal, body.type === "blockDetails" ? LIMITS.explorerBlockBytes : LIMITS.reportBytes);
    },
  };
}

const cell = (x: string) => x.replace(/[|\r\n]/g, " ").replace(/[<>]/g, "");
export function reportMarkdown(r: ExecutionGapReport): string {
  const lines = ["# Venue execution block timestamps", "", `Generated: ${r.generatedAt}. Network: ${r.network}.`, "", "These are paired resize-step execution intervals, not reconstructed net-delta exposure windows.", "", ...r.qualifications.map(x => `- ${x}`), "", "| Episode | Interval | Relationship | Status | First gap ms | Last gap ms |", "|---|---|---|---|---:|---:|"];
  if (r.cache) lines.splice(4, 0, `Reused ${r.cache.reusedActions.length} verified actions from the pinned episode observations. The final collector made ${r.summary.requests} public reads.`, "");
  for (const i of r.intervals) lines.push(`| ${cell(i.episode)} | ${i.kind} | ${i.relationship} | ${i.status}${i.negativeClockOrder ? " / negative clock order" : ""} | ${i.firstGapMs ?? "unavailable"} | ${i.lastGapMs ?? "unavailable"} |`);
  lines.push("", "| Action | Leg | Journal range context | Status | Block | Block timestamp UTC | Resolution ms | Issue |", "|---|---|---|---|---:|---|---:|---|");
  for (const a of r.actions) {
    const stamps = a.block ? [a.block] : a.fills?.flatMap(f => f.block ? [f.block] : []) ?? [];
    if (stamps.length === 0) lines.push(`| ${cell(a.id)} | ${a.leg} | ${a.rangeContext ?? "selected episode"} | ${a.status} | unavailable | unavailable | unavailable | ${a.issue ?? ""} |`);
    for (const s of stamps) lines.push(`| ${cell(a.id)} | ${a.leg} | ${a.rangeContext ?? "selected episode"} | ${a.status} | ${s.blockNumber} | ${new Date(s.timestampMs).toISOString()} | ${s.resolutionMs} | ${a.issue ?? ""} |`);
  }
  lines.push("", "The JSON sidecar retains transaction/block hashes, each fill ID/quantity, the journal snapshot digest, missing evidence and query-budget status.", "");
  return lines.join("\n");
}

/** A new private directory only. Never overwrite an acceptance stage, journal or earlier report. */
export function writeGapReport(output: string, report: ExecutionGapReport): { json: string; markdown: string } {
  const dir = resolve(output);
  if (!isAbsolute(output)) throw new Error("execution gaps: output must be an absolute new directory");
  const json = JSON.stringify(report, null, 2) + "\n";
  const md = reportMarkdown(report);
  if (Buffer.byteLength(json) + Buffer.byteLength(md) > LIMITS.reportBytes) throw new Error("execution gaps: report exceeds 8 MiB; select fewer episodes");
  // Reject symlink parents. The caller chooses an existing parent; never recursively create through another tree.
  let p = dirname(dir);
  for (;;) {
    const st = lstatSync(p);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("execution gaps: output parent is not a real directory");
    if (p === parse(p).root) break;
    p = dirname(p);
  }
  mkdirSync(dir, { mode: 0o700 });
  const directoryFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fchmodSync(directoryFd, 0o700);
    const write = (name: string, content: string) => {
      const path = join(dir, name);
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { fchmodSync(fd, 0o600); writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
      return path;
    };
    const result = { json: write("execution-gaps.json", json), markdown: write("execution-gaps.md", md) };
    fsyncSync(directoryFd); return result;
  } finally { closeSync(directoryFd); }
}
