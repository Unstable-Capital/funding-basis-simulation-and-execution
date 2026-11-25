/** Read-only, keyless pilot preflight. The trading process receives only the pinned file of completed public proofs. */
import { statSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { formatTransactionReceipt, isAddress, type Address, type RpcTransactionReceipt } from "viem";
import { boundedEvidenceJson, boundedEvidencePost } from "../execution-gaps/io.ts";
import { collectHistoricalNavCredits, type CreditHistoryReads } from "../nav-credit-history/collect.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { Journal } from "../state/journal.ts";

async function main() {
  const { values: { journal, account, output } } = parseArgs({ options: { journal: { type: "string" }, account: { type: "string" }, output: { type: "string" } } });
  if (!journal || !output || !isAbsolute(journal) || !isAbsolute(output) || !account || !isAddress(account) || statSync(journal).size > 64 << 20)
    throw new Error("invalid historical NAV request");
  installProxyFromEnv();
  const endpoints = { 8453: (process.env.BASE_RPC_URLS || "https://mainnet.base.org").split(","), 999: (process.env.HYPEREVM_RPC_URLS || "https://rpc.hyperliquid.xyz/evm").split(",") };
  const deadline = AbortSignal.timeout(45_000);
  let id = 0;
  async function rpc(chain: 8453 | 999, method: string, params: unknown[], signal: AbortSignal) {
    for (const url of endpoints[chain].slice(0, 3)) {
      if (signal.aborted) break;
      try {
        const requestId = ++id;
        const r = await boundedEvidencePost(url.trim(), { jsonrpc: "2.0", method, params, id: requestId }, AbortSignal.any([signal, AbortSignal.timeout(4000)])) as { id: number; result?: unknown; error?: unknown };
        if (r.id === requestId && !r.error && r.result != null) return r.result;
      } catch { /* Try another read-only transport within the shared deadline. */ }
    }
    throw new Error("unavailable public RPC");
  }
  const chains = new Map<number, Promise<void>>();
  const reads: CreditHistoryReads = {
    async destination(chain, hash, signal) {
      if (!chains.has(chain)) chains.set(chain, rpc(chain, "eth_chainId", [], signal).then(x => { if (BigInt(String(x)) !== BigInt(chain)) throw new Error("wrong chain"); }));
      await chains.get(chain);
      const r = await rpc(chain, "eth_getTransactionReceipt", [hash], signal) as RpcTransactionReceipt;
      const block = await rpc(chain, "eth_getBlockByNumber", [r.blockNumber, false], signal) as { hash: string; number: string; timestamp: string; transactions: string[] };
      if (r.transactionHash !== hash || block.hash !== r.blockHash || block.number !== r.blockNumber || block.transactions[Number(r.transactionIndex)] !== hash)
        throw new Error("receipt does not belong to canonical block");
      return { receipt: formatTransactionReceipt(r), utcMs: Number(BigInt(block.timestamp) * 1000n) };
    },
    async iris(domain, sourceTx, signal) {
      return boundedEvidenceJson(await fetch(`https://iris-api.circle.com/v2/messages/${domain}?transactionHash=${sourceTx}`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]), redirect: "error" }));
    },
    ledger(owner, startTime, endTime, signal) {
      return boundedEvidencePost("https://api.hyperliquid.xyz/info", { type: "userNonFundingLedgerUpdates", user: owner, startTime, endTime }, AbortSignal.any([signal, AbortSignal.timeout(4500)]));
    },
  };
  const history = new Journal(journal, { readOnly: true });
  try {
    const result = await collectHistoricalNavCredits(history.actions(), account as Address, reads, deadline);
    writeFileSync(output, JSON.stringify(result) + "\n", { mode: 0o600, flag: "wx" });
    console.log(`Confirmed public destination credits for ${result.credits.length}/${result.examined} historical arrivals through journal sequence ${result.throughSeq}.`);
  } finally { history.close(); }
}
main().catch(() => { console.error("Historical NAV evidence unavailable."); process.exitCode = 1; });
