/** Read-only, keyless pilot preflight. The trading process receives only the pinned file of completed public proofs. */
import { statSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { isAddress, type Address } from "viem";
import { boundedEvidenceJson, boundedEvidencePost } from "../execution-gaps/io.ts";
import { collectHistoricalNavCredits, type CreditHistoryReads } from "../nav-credit-history/collect.ts";
import { installProxyFromEnv } from "../net/proxy.ts";
import { historicalDestinationReads } from "../nav-credit-history/source.ts";
import { readNavHistory } from "../engine/nav-credit-history.ts";
import { Journal } from "../state/journal.ts";

async function main() {
  const { values: { journal, account, output, previous, "previous-sha256": sha } } = parseArgs({ options: { journal: { type: "string" }, account: { type: "string" }, output: { type: "string" }, previous: { type: "string" }, "previous-sha256": { type: "string" } } });
  if (!journal || !output || !isAbsolute(journal) || !isAbsolute(output) || !account || !isAddress(account) || statSync(journal).size > 64 << 20)
    throw new Error("invalid historical NAV request");
  installProxyFromEnv();
  const endpoints = { 8453: (process.env.BASE_RPC_URLS || "https://mainnet.base.org").split(","), 999: (process.env.HYPEREVM_RPC_URLS || "https://rpc.hyperliquid.xyz/evm").split(",") };
  const deadline = AbortSignal.timeout(45_000);
  const reads: CreditHistoryReads = {
    destination: historicalDestinationReads(endpoints),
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
    const result = await collectHistoricalNavCredits(history.actions(), account as Address, reads, deadline, readNavHistory(previous, sha, account));
    writeFileSync(output, JSON.stringify(result) + "\n", { mode: 0o600, flag: "wx" });
    console.log(`Confirmed public destination credits for ${result.credits.length}/${result.examined} historical arrivals through journal sequence ${result.throughSeq}; reused ${result.reused}, checked ${result.checked}, remaining eligible ${result.unprovedEligible}.`);
  } finally { history.close(); }
}
main().catch(() => { console.error("Historical NAV evidence unavailable."); process.exitCode = 1; });
