import { formatTransactionReceipt, type RpcTransactionReceipt } from "viem";
import { boundedEvidenceJson, boundedEvidencePost } from "../execution-gaps/io.ts";
import type { CreditHistoryReads } from "./collect.ts";

/** Validate every actual endpoint; the receipt and canonical height lookup must be served by that same endpoint. */
export function historicalDestinationReads(endpoints: Record<8453 | 999, string[]>, post = boundedEvidencePost): CreditHistoryReads["destination"] {
  let id = 0;
  const finalized = new Map<string, Promise<{ number: number; hash: string }>>();
  const qualified = new Map<string, Promise<boolean>>();
  async function rpc(url: string, method: string, params: unknown[], signal: AbortSignal) {
    const requestId = ++id;
    const r = await post(url, { jsonrpc: "2.0", method, params, id: requestId }, AbortSignal.any([signal, AbortSignal.timeout(4000)])) as { id: number; result?: unknown; error?: unknown };
    if (r.id !== requestId || r.error || r.result == null) throw new Error("RPC response unavailable");
    return r.result;
  }
  return async (chain, hash, signal) => {
    for (const endpoint of endpoints[chain].slice(0, 3)) {
      const url = endpoint.trim(), key = chain + "/" + url;
      if (signal.aborted) break;
      try {
        if (!qualified.has(key)) {
          const check = rpc(url, "eth_chainId", [], signal).then(v => BigInt(String(v)) === BigInt(chain));
          void check.catch(() => { qualified.delete(key); });
          qualified.set(key, check);
        }
        if (!await qualified.get(key)) continue;
        const receipt = await rpc(url, "eth_getTransactionReceipt", [hash], signal) as RpcTransactionReceipt;
        if (chain === 8453 && !finalized.has(key)) {
          const headRead = rpc(url, "eth_getBlockByNumber", ["finalized", false], signal).then(value => {
            const head = value as { number: string; hash: string };
            if (!/^0x[0-9a-f]{64}$/.test(head.hash)) throw new Error("unavailable finalized block");
            return { number: Number(BigInt(head.number)), hash: head.hash };
          });
          finalized.set(key, headRead);
          void headRead.catch(() => { finalized.delete(key); });
        }
        const floor = await finalized.get(key);
        if (floor && BigInt(floor.number) < BigInt(receipt.blockNumber)) continue;
        // Resolve canonical membership AFTER the finality read. A receipt captured at the former tip may have been reorged.
        const block = await rpc(url, "eth_getBlockByNumber", [receipt.blockNumber, false], signal) as { hash: string; number: string; timestamp: string; transactions: string[] };
        if (receipt.transactionHash !== hash || block.hash !== receipt.blockHash || block.number !== receipt.blockNumber || block.transactions[Number(receipt.transactionIndex)] !== hash)
          throw new Error("receipt outside canonical block");
        if (floor && BigInt(floor.number) === BigInt(receipt.blockNumber) && floor.hash !== block.hash) continue;
        return { receipt: formatTransactionReceipt(receipt), utcMs: Number(BigInt(block.timestamp) * 1000n), ...(floor && { finalized: floor }) };
      } catch { /* Retry the complete pair on a different chain-qualified endpoint within the existing budget. */ }
    }
    throw new Error("canonical receipt unavailable");
  };
}

export function publicNavCreditReads(endpoints: Record<8453 | 999, string[]>): CreditHistoryReads {
  return {
    destination: historicalDestinationReads(endpoints),
    async iris(domain, sourceTx, signal) {
      return boundedEvidenceJson(await fetch(`https://iris-api.circle.com/v2/messages/${domain}?transactionHash=${sourceTx}`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]), redirect: "error" }));
    },
    ledger(owner, startTime, endTime, signal) {
      return boundedEvidencePost("https://api.hyperliquid.xyz/info", { type: "userNonFundingLedgerUpdates", user: owner, startTime, endTime }, AbortSignal.any([signal, AbortSignal.timeout(4500)]));
    },
  };
}
