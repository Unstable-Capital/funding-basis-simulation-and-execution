/** One owned, bounded, read-only /info acquisition. No SDK retries, redirects, exchange endpoint or caller body. */
import { createHash } from "node:crypto";
import { configHash } from "../engine/types.ts";

export type HlInfoMethod = "userRole" | "userAbstraction" | "clearinghouseState" | "spotClearinghouseState" |
  "activeAssetData" | "metaAndAssetCtxs" | "userFees" | "frontendOpenOrders";
type ReadMethod = HlInfoMethod | "orderStatus" | "userFillsByTime" | "userNonFundingLedgerUpdates";
export interface HlInfoReadRecord {
  ordinal: number; method: ReadMethod; requestSha256: string; responseSha256: string; responseBytes: number;
  startedAtUtcMs: number; completedAtUtcMs: number; startedAtMonotonicNs: string; completedAtMonotonicNs: string;
}
interface ReadOptions { network: "mainnet" | "testnet"; user: string; signal: AbortSignal;
  now(): number; current(): void; perReadTimeoutMs: number; dispatch: typeof fetch }
/** Module-private HTTP machinery; public factories construct only the supported read requests. */
function boundedReader(o: ReadOptions, maxReads: number, retainRaw = false) {
  const url = o.network === "mainnet" ? "https://api.hyperliquid.xyz/info" : "https://api.hyperliquid-testnet.xyz/info";
  let count = 0, totalBytes = 0;
  const records: HlInfoReadRecord[] = [];
  const rawRecords: (HlInfoReadRecord & { requestJson: string; responseText: string })[] = [];
  return { records, rawRecords, read: async (request: { type: ReadMethod; [key: string]: unknown }): Promise<unknown> => {
    o.current();
    const ordinal = count++;
    if (count > maxReads) throw Error("hl-source:request-limit");
    const method = request.type;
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
        const raw = Buffer.concat(parts), responseText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw), value: unknown = JSON.parse(responseText); current();
        const record = { ordinal, method, requestSha256: configHash(request), responseSha256: createHash("sha256").update(raw).digest("hex"), responseBytes: bytes,
          startedAtUtcMs, completedAtUtcMs: o.now(), startedAtMonotonicNs, completedAtMonotonicNs: String(process.hrtime.bigint()) };
        records.push(record); if (retainRaw) rawRecords.push({ ...record, requestJson: JSON.stringify(request), responseText });
        current();
        return value;
      })(), aborted]);
    } catch { throw Error("hl-source:read-failed"); }
    finally { done = true; clearTimeout(timer); abort(); o.signal.removeEventListener("abort", abort); controller.signal.removeEventListener("abort", cancelBody);
      if (reader) { void reader.cancel().catch(() => {}); try { reader.releaseLock(); } catch { /* A late cancelled read owns its lock until it settles. */ } }
      else if (responseBody) void responseBody.cancel().catch(() => {}); }
  } };
}

export function hlInfoReader(o: ReadOptions & { coin: string }) {
  const source = boundedReader(o, 9);
  return { records: source.records, read: (method: HlInfoMethod): Promise<unknown> => {
    switch (method) {
      case "metaAndAssetCtxs": return source.read({ type: method, dex: "" });
      case "clearinghouseState": case "frontendOpenOrders": return source.read({ type: method, user: o.user, dex: "" });
      case "activeAssetData": return source.read({ type: method, user: o.user, coin: o.coin });
      case "userRole": case "userAbstraction": case "spotClearinghouseState": case "userFees": return source.read({ type: method, user: o.user });
      default: throw Error("hl-source:unsupported-read");
    }
  } };
}

export function hlOrderInfoReader(o: ReadOptions & { cloid: string; maxPages: number }) {
  if (!/^0x[0-9a-f]{32}$/i.test(o.cloid) || !Number.isSafeInteger(o.maxPages) || o.maxPages < 1 || o.maxPages > 8) throw Error("hl-source:unsupported-read");
  const source = boundedReader(o, o.maxPages + 2);
  return { records: source.records,
    status: () => source.read({ type: "orderStatus", user: o.user, oid: o.cloid }),
    fills: (startTime: number, endTime: number) => {
      if (!Number.isSafeInteger(startTime) || startTime < 0 || !Number.isSafeInteger(endTime) || endTime < startTime) throw Error("hl-source:unsupported-read");
      return source.read({ type: "userFillsByTime", user: o.user, startTime, endTime, aggregateByTime: false, reversed: false });
    },
  };
}

/** Account-wide recent flows THROUGH CURRENT, never a caller-supplied historical end time or filtered page. */
export function hlSetupFlowInfoReader(o: ReadOptions & { since: number }) {
  if (!Number.isSafeInteger(o.since) || o.since < 0) throw Error("hl-source:unsupported-read");
  const source = boundedReader(o, 2, true);
  return { records: source.rawRecords, read: () => Promise.all([
    source.read({ type: "userNonFundingLedgerUpdates", user: o.user, startTime: o.since }),
    source.read({ type: "userFillsByTime", user: o.user, startTime: o.since, aggregateByTime: false }),
  ]) };
}
