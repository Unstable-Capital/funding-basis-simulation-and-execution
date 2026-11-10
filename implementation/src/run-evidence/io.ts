import { constants, closeSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { publicReadSources as gapSources } from "../execution-gaps/io.ts";
import { LIMITS, type Network } from "./model.ts";
import type { ReadSources, RunEvidenceReport } from "./collect.ts";

/** Fixed read-only methods/origins; every response remains bounded before JSON decoding. */
export function publicReadSources(rpcs: ReadonlyMap<number, readonly string[]>, network: Network): ReadSources {
  const shared = gapSources(rpcs, network);
  const url = network === "mainnet" ? "https://api.hyperliquid.xyz/info" : "https://api.hyperliquid-testnet.xyz/info";
  const decode = async (response: Response) => {
    if (!response.ok || !response.body) throw new Error("request_failed");
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > LIMITS.responseBytes) throw new Error("request_failed"); chunks.push(value); }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally { await reader.cancel().catch(() => {}); }
  };
  let id = 0;
  return {
    async evm(chain, method, params, signal) {
      if (["eth_chainId", "eth_getTransactionReceipt", "eth_getBlockByHash"].includes(method)) return shared.evm(chain, method as Parameters<typeof shared.evm>[1], params, signal);
      if (![998, 999].includes(chain) || !["eth_blockNumber", "eth_getBlockByNumber", "eth_getSystemTxsByBlockHash"].includes(method)) throw new Error("request_failed");
      for (const rpc of (rpcs.get(chain) ?? []).slice(0, 3)) {
        if (signal.aborted) throw new Error("request_timeout");
        try {
          const requestId = ++id;
          const response = await decode(await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }), signal, redirect: "error" }));
          if (response.id !== requestId || response.error || response.result === undefined) throw new Error("request_failed");
          return response.result;
        } catch { /* Same caller deadline, bounded endpoints, no provider error propagation. */ }
      }
      throw new Error("request_failed");
    },
    async cctp(sourceHash, signal) {
      if (!/^0x[a-f0-9]{64}$/.test(sourceHash)) throw new Error("request_failed");
      const origin = network === "mainnet" ? "https://iris-api.circle.com" : "https://iris-api-sandbox.circle.com";
      return decode(await fetch(`${origin}/v2/messages/19?transactionHash=${sourceHash}`, { signal, redirect: "error" }));
    },
    async info(body, signal) {
      if (body.type === "orderStatus" || body.type === "userFillsByTime") return shared.info(body as Parameters<typeof shared.info>[0], signal);
      if (body.type !== "userFunding") throw new Error("request_failed");
      return decode(await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal, redirect: "error" }));
    },
  };
}

/** New owner-private directory and atomic exclusive file publication; never replace a journal or earlier report. */
export function writeRunReport(output: string, report: RunEvidenceReport): string {
  if (!isAbsolute(output)) throw new Error("run evidence: absolute new output directory required");
  const dir = resolve(output); const content = JSON.stringify(report, null, 2) + "\n";
  if (Buffer.byteLength(content) > LIMITS.reportBytes) throw new Error("run evidence: report exceeds size limit");
  for (let parent = dirname(dir);;) {
    const st = lstatSync(parent);
    const uid = process.getuid?.() ?? st.uid;
    const stickyRoot = st.uid === 0 && (st.mode & 0o1000) !== 0;
    if (!st.isDirectory() || st.isSymbolicLink() || ![0, uid].includes(st.uid) || (st.mode & 0o022) !== 0 && !stickyRoot) throw new Error("run evidence: trusted real output parent required");
    if (parent === parse(parent).root) break;
    parent = dirname(parent);
  }
  mkdirSync(dir, { mode: 0o700 });
  const directoryFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const temporary = join(dir, `.${randomBytes(16).toString("hex")}.tmp`); const path = join(dir, "run-evidence.json");
  try {
    fchmodSync(directoryFd, 0o700);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { fchmodSync(fd, 0o600); writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    // link publishes a complete file atomically and fails if the destination exists (rename would overwrite it).
    linkSync(temporary, path); unlinkSync(temporary); fsyncSync(directoryFd); return path;
  } finally { try { unlinkSync(temporary); } catch {} closeSync(directoryFd); }
}
