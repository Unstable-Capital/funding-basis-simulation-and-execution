import { boundedEvidencePost } from "../execution-gaps/io.ts";

export interface RpcRead {
  method: "eth_call" | "eth_getBalance" | "eth_getBlockByNumber" | "eth_getLogs";
  params: unknown[];
}
export interface WalletReads {
  base(requests: RpcRead[], signal: AbortSignal): Promise<unknown[]>;
  history(
    type: "userFillsByTime" | "userNonFundingLedgerUpdates",
    user: string,
    start: number,
    end: number,
    signal: AbortSignal,
  ): Promise<unknown>;
}

/** Each Base batch includes the chain identity, even when a retry selects a different provider. */
export function publicWalletReads(urls: readonly string[], post = boundedEvidencePost): WalletReads {
  return {
    async base(requests, signal) {
      if (!requests.length || requests.length > 64) throw new Error("batch_bounds");
      const body = [{ method: "eth_chainId", params: [] }, ...requests].map((q, id) => ({ ...q, id, jsonrpc: "2.0" }));
      for (const url of urls.slice(0, 3)) {
        signal.throwIfAborted();
        try {
          const raw = await post(url, body, AbortSignal.any([signal, AbortSignal.timeout(6_000)]), 2 << 20);
          if (!Array.isArray(raw) || raw.length !== body.length) continue;
          const byId = new Map(raw.map((r) => [r.id, r]));
          if (byId.size !== raw.length || byId.get(0)?.result !== "0x2105") continue;
          const result = body.map((q) => byId.get(q.id));
          if (result.every((r) => r?.jsonrpc === "2.0" && r.result != null && !r.error))
            return result.slice(1).map((r) => r.result);
        } catch {
          /* Bounded read-only fallback. */
        }
      }
      throw new Error("base_read_unavailable");
    },
    async history(type, user, startTime, endTime, signal) {
      const body = { type, user, startTime, endTime, ...(type === "userFillsByTime" && { aggregateByTime: false }) };
      for (let i = 0; i < 2; i++) {
        signal.throwIfAborted();
        try {
          return await post(
            "https://api.hyperliquid.xyz/info",
            body,
            AbortSignal.any([signal, AbortSignal.timeout(7_000)]),
            2 << 20,
          );
        } catch {
          /* Retry with the same public account and inclusive window. */
        }
      }
      throw new Error("history_unavailable");
    },
  };
}
