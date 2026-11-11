/** One owned, bounded, read-only /info acquisition. No SDK retries, redirects, exchange endpoint or caller body. */
import { createHash } from "node:crypto";
import { configHash } from "../engine/types.ts";

export type HlInfoMethod = "userRole" | "userAbstraction" | "clearinghouseState" | "spotClearinghouseState" |
  "activeAssetData" | "metaAndAssetCtxs" | "userFees" | "frontendOpenOrders";
export interface HlInfoReadRecord {
  ordinal: number; method: HlInfoMethod; requestSha256: string; responseSha256: string; responseBytes: number;
  startedAtUtcMs: number; completedAtUtcMs: number; startedAtMonotonicNs: string; completedAtMonotonicNs: string;
}
export function hlInfoReader(o: { network: "mainnet" | "testnet"; user: string; coin: string; signal: AbortSignal;
  now(): number; current(): void; perReadTimeoutMs: number; dispatch: typeof fetch }) {
  const url = o.network === "mainnet" ? "https://api.hyperliquid.xyz/info" : "https://api.hyperliquid-testnet.xyz/info";
  let count = 0, totalBytes = 0;
  const records: HlInfoReadRecord[] = [];
  return { records, read: async (method: HlInfoMethod): Promise<unknown> => {
    o.current();
    const ordinal = count++;
    if (count > 9) throw Error("hl-source:request-limit");
    let request: Record<string, unknown>;
    switch (method) {
      case "metaAndAssetCtxs": request = { type: method, dex: "" }; break;
      case "clearinghouseState": case "frontendOpenOrders": request = { type: method, user: o.user, dex: "" }; break;
      case "activeAssetData": request = { type: method, user: o.user, coin: o.coin }; break;
      case "userRole": case "userAbstraction": case "spotClearinghouseState": case "userFees": request = { type: method, user: o.user }; break;
      default: throw Error("hl-source:unsupported-read");
    }
    const startedAtUtcMs = o.now(), startedAtMonotonicNs = String(process.hrtime.bigint());
    let latestUtc = startedAtUtcMs;
    const controller = new AbortController(), abort = () => controller.abort();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, responseBody: ReadableStream<Uint8Array> | null | undefined, done = false;
    const timer = setTimeout(abort, o.perReadTimeoutMs);
    const cancelBody = () => { if (reader) void reader.cancel().catch(() => {}); };
    controller.signal.addEventListener("abort", cancelBody, { once: true });
    o.signal.addEventListener("abort", abort, { once: true });
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("hl-source:read-failed")), { once: true }));
    void aborted.catch(() => {});
    const current = () => {
      o.current(); const utc = o.now(), elapsed = process.hrtime.bigint() - BigInt(startedAtMonotonicNs);
      if (done || controller.signal.aborted || !Number.isSafeInteger(utc) || utc < latestUtc || utc >= startedAtUtcMs + o.perReadTimeoutMs ||
        elapsed < 0n || elapsed >= BigInt(o.perReadTimeoutMs) * 1000000n) throw Error("hl-source:read-failed");
      latestUtc = utc;
    };
    try {
      if (o.signal.aborted) abort(); current();
      return await Promise.race([(async () => {
        const response = await o.dispatch(url, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(request), signal: controller.signal, redirect: "error" });
        responseBody = response.body;
        if (done || controller.signal.aborted || o.signal.aborted) { void response.body?.cancel().catch(() => {}); throw Error(); }
        current(); if (!response.ok || !response.body) throw Error();
        reader = response.body.getReader();
        const parts: Uint8Array[] = []; let bytes = 0;
        for (;;) {
          const chunk = await reader.read(); current(); if (chunk.done) break;
          bytes += chunk.value.byteLength; totalBytes += chunk.value.byteLength;
          if (bytes > 2 * 1024 * 1024 || totalBytes > 4 * 1024 * 1024) throw Error(); parts.push(chunk.value);
        }
        const raw = Buffer.concat(parts), value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); current();
        records.push({ ordinal, method, requestSha256: configHash(request), responseSha256: createHash("sha256").update(raw).digest("hex"), responseBytes: bytes,
          startedAtUtcMs, completedAtUtcMs: o.now(), startedAtMonotonicNs, completedAtMonotonicNs: String(process.hrtime.bigint()) });
        current();
        return value;
      })(), aborted]);
    } catch { throw Error("hl-source:read-failed"); }
    finally { done = true; clearTimeout(timer); abort(); o.signal.removeEventListener("abort", abort); controller.signal.removeEventListener("abort", cancelBody);
      if (reader) { void reader.cancel().catch(() => {}); try { reader.releaseLock(); } catch { /* A late cancelled read owns its lock until it settles. */ } }
      else if (responseBody) void responseBody.cancel().catch(() => {}); }
  } };
}
