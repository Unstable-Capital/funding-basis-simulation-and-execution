import { formatUnits, parseUnits } from "viem";
import { z } from "zod";
import type { Sample, BridgeRecord } from "../health-report/model.ts";
import type { RunEvidenceReport } from "../run-evidence/collect.ts";
import { cashSchema, collectCash } from "./cash.ts";
import { collectMarks, fixed, hash, markSchema, PRICE_FEED, UPTIME_FEED } from "./oracle.ts";
import { collectSendFees, sendFeesSchema } from "./send-fees.ts";
import type { WalletReads } from "./source.ts";

const fixedIssues = [
  "flat_endpoints_unavailable",
  "base_endpoint_mismatch",
  "block_mismatch",
  "base_endpoint_reorg",
  "base_read_unavailable",
  "invalid_quantity",
  "endpoint_order",
  "unsupported_wallet",
  "base_interval_incomplete",
  "base_range_incomplete",
  "unclassified_base_flow",
  "base_transfer_mismatch",
  "duplicate_conflict",
  "base_transfer_residual",
  "history_window",
  "history_unavailable",
  "order_coverage",
  "fill_window",
  "fill_identity",
  "fill_residual",
  "funding_coverage",
  "funding_scope",
  "unclassified_ledger",
  "ambiguous_identity",
  "bridge_cash_mismatch",
  "bridge_inventory",
  "cash_residual",
  "invalid_precision",
  "invalid_or_unavailable_evidence",
  "deadline",
] as const;
export const walletSchema = z.strictObject({
  schema: z.literal("lfa-wallet-accounting.v1"),
  account: z.string().regex(/^0x[0-9a-f]{40}$/),
  network: z.literal("mainnet"),
  journalSha256: z.string().regex(/^[0-9a-f]{64}$/),
  gas: z.strictObject({
    priceFeed: z.literal(PRICE_FEED),
    sequencerFeed: z.literal(UPTIME_FEED),
    selected: z.number().int().nonnegative().max(500),
    marks: z.array(markSchema).max(500),
    missing: z.array(hash).max(500),
    observedWei: z.string().regex(/^\d{1,80}$/),
    markedUsd: fixed,
    coverage: z.enum(["complete", "partial", "no-receipts"]),
  }),
  sendFees: sendFeesSchema,
  cash: cashSchema.optional(),
  cashIssue: z.enum(fixedIssues).optional(),
  gasAdjustedWalletChangeUsd: fixed.optional(),
});
export type WalletAccounting = z.infer<typeof walletSchema>;

export async function collectWalletAccounting(
  e: RunEvidenceReport,
  samples: Sample[],
  bridges: BridgeRecord[],
  reads: WalletReads,
  signal: AbortSignal,
): Promise<WalletAccounting> {
  const [gas, sendFees, cash] = await Promise.all([
    collectMarks(e.evmTransactions, reads, signal),
    collectSendFees(reads, e.account, e.journal.window.startTime, e.journal.window.endTime, signal),
    collectCash(e, samples, bridges, reads, signal).then(
      (v) => ({ cash: v }),
      (err) => {
        const message = err instanceof Error ? err.message : "";
        return {
          cashIssue: signal.aborted
            ? "deadline"
            : (fixedIssues.find((i) => i === message) ?? "invalid_or_unavailable_evidence"),
        } as const;
      },
    ),
  ]);
  const observedWei = gas.marks.reduce((sum, m) => sum + BigInt(m.nativeWei), 0n);
  const usd = gas.marks.reduce((sum, m) => sum + parseUnits(m.usd, 26), 0n);
  const complete =
    gas.missing.length === 0 &&
    gas.selected === gas.marks.length &&
    new Set(gas.marks.map((m) => m.hash)).size === gas.selected;
  const adjusted =
    complete && "cash" in cash && BigInt(cash.cash.nativeWalletDecreaseWei) === observedWei
      ? formatUnits(parseUnits(cash.cash.measuredChangeUsdc, 26) - usd, 26)
      : undefined;
  return walletSchema.parse({
    schema: "lfa-wallet-accounting.v1",
    network: e.network,
    account: e.account,
    journalSha256: e.journal.sha256,
    ...cash,
    sendFees,
    gas: {
      ...gas,
      observedWei: String(observedWei),
      markedUsd: formatUnits(usd, 26),
      coverage: !gas.selected ? "no-receipts" : complete ? "complete" : "partial",
    },
    gasAdjustedWalletChangeUsd: adjusted,
  });
}
