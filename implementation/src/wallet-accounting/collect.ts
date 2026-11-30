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
  "ledger_window_conflict",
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
    measuredNativeReceipts: z.number().int().nonnegative().max(500),
    markedWei: z.string().regex(/^\d{1,80}$/),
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

function ledgerWindowsAgree(c: z.infer<typeof cashSchema>, f: z.infer<typeof sendFeesSchema>) {
  if (f.coverage !== "reported-window") return true;
  const interval = f.fees.filter((v) => v.timeMs > c.opening.hlTimeMs && v.timeMs <= c.closing.hlTimeMs);
  const outgoing = c.bridgeMovements.filter((m) => m.direction === "fromHyperCore");
  return (
    interval.length === outgoing.length &&
    outgoing.every((m) =>
      interval.some(
        (x) =>
          x.hash === m.ledgerHash && x.timeMs === m.timeMs && parseUnits(x.amount, 8) === parseUnits(m.walletSendFeeUsdc, 8),
      ),
    )
  );
}
/** Recheck the derived sidecar against its source receipt identities and exact arithmetic before publishing. */
export function consistentWallet(
  w: WalletAccounting,
  transactions: readonly {
    hash?: string;
    chainId?: number;
    blockHash?: string;
    blockNumber?: number;
    blockTime?: number;
    coverage?: string;
    gas: { payer?: string; coverage?: string; totalWei?: string };
  }[],
  context: { samples: readonly Sample[]; bridges: readonly BridgeRecord[]; since: number; until: number },
) {
  try {
    if (w.sendFees.startTime !== context.since || w.sendFees.endTime !== context.until) return false;
    const hashes = [...w.gas.marks.map((m) => m.hash), ...w.gas.missing];
    const byHash = new Map(transactions.filter((t) => t.chainId === 8453).map((t) => [t.hash, t]));
    if (new Set(hashes).size !== hashes.length || hashes.length !== w.gas.selected || hashes.some((h) => !byHash.has(h)))
      return false;
    const qualified = transactions.filter(
      (t) =>
        t.chainId === 8453 &&
        t.gas.payer === "evm-account" &&
        t.coverage === "verified" &&
        t.blockTime !== undefined &&
        t.gas.coverage === "complete" &&
        t.gas.totalWei !== undefined,
    );
    if (
      qualified.length !== w.gas.measuredNativeReceipts ||
      qualified.some((t) => !hashes.includes(t.hash!)) ||
      qualified.reduce((n, t) => n + BigInt(t.gas.totalWei!), 0n) !== BigInt(w.gas.observedWei)
    )
      return false;
    let markedWei = 0n,
      usd = 0n;
    for (const m of w.gas.marks) {
      const tx = byHash.get(m.hash),
        asOf = Math.floor(m.blockTimeMs / 1000),
        p = parseUnits(m.ethUsd, 8),
        wei = BigInt(m.nativeWei);
      if (
        !tx ||
        tx.coverage !== "verified" ||
        tx.gas.payer !== "evm-account" ||
        tx.gas.coverage !== "complete" ||
        tx.gas.totalWei !== m.nativeWei ||
        tx.blockHash !== m.blockHash ||
        tx.blockNumber !== m.blockNumber ||
        tx.blockTime !== m.blockTimeMs ||
        p <= 0n ||
        BigInt(m.roundId) <= 0n ||
        m.updatedAt <= 0 ||
        m.updatedAt > asOf ||
        asOf - m.updatedAt > 1200 ||
        m.sequencerSince <= 0 ||
        asOf - m.sequencerSince <= 3600 ||
        formatUnits(p, 8) !== m.ethUsd ||
        formatUnits(wei * p, 26) !== m.usd
      )
        return false;
      markedWei += wei;
      usd += wei * p;
    }
    if (
      String(markedWei) !== w.gas.markedWei ||
      formatUnits(usd, 26) !== w.gas.markedUsd ||
      w.gas.coverage !== (!w.gas.selected ? "no-receipts" : w.gas.missing.length ? "partial" : "complete")
    )
      return false;
    const f = w.sendFees;
    if (
      f.startTime > f.endTime ||
      new Set(f.fees.map((x) => x.hash)).size !== f.fees.length ||
      f.fees.some((x) => x.timeMs < f.startTime || x.timeMs > f.endTime || parseUnits(x.amount, 8) < 0n) ||
      (f.coverage === "unavailable"
        ? f.reportedUsdc !== undefined || f.fees.length > 0
        : f.reportedUsdc !==
            formatUnits(
              f.fees.reduce((n, x) => n + parseUnits(x.amount, 8), 0n),
              8,
            ) || (f.coverage === "partial") !== f.uncertainSends > 0)
    )
      return false;
    if (!w.cash) return w.cashIssue !== undefined && w.gasAdjustedWalletChangeUsd === undefined;
    const c = w.cash,
      u = (v: string) => parseUnits(v, 6);
    const initial = u(c.opening.hyperCoreUsdc) + u(c.opening.baseUsdc),
      final = u(c.closing.hyperCoreUsdc) + u(c.closing.baseUsdc);
    const reconstructed =
      u(c.baseTradingAndLendingUsdc) +
      u(c.hyperCoreRoundTripUsdc) +
      u(c.fundingUsdc) -
      u(c.fillFeesUsdc) -
      u(c.cctpFeesUsdc) -
      u(c.sendFeesUsdc);
    const rows = context.samples
      .filter((s) => s.atMs >= context.since && s.atMs <= context.until)
      .sort((a, b) => a.atMs - b.atMs);
    const references = rows.length ? [rows[0], rows.at(-1)] : [];
    if (
      references.length !== 2 ||
      [c.opening, c.closing].some((ep, i) => {
        const r = references[i],
          n = r?.strategyNav,
          co = n?.components;
        return (
          !r?.readable ||
          !co ||
          n?.status !== "observed" ||
          !["disabled", "default"].includes(n.abstraction ?? "") ||
          r.inFlight !== false ||
          r.collateral !== 0 ||
          r.debtUsd !== 0 ||
          r.short !== 0 ||
          co.debtUsd !== 0 ||
          co.collateralUsd !== 0 ||
          ep.event !== r.eventSeq ||
          ep.process !== r.processRunId ||
          ep.hlTimeMs !== r.hlAccountAtMs ||
          ep.baseBlock !== r.baseBlock ||
          u(ep.baseUsdc) !== u(String(co.walletStablesUsd)) ||
          u(ep.hyperCoreUsdc) !== u(String(co.perpEquityUsd)) + u(String(co.freeSpotUsdc))
        );
      })
    )
      return false;
    const moves = c.bridgeMovements;
    if (
      moves.length !== context.bridges.length ||
      moves.some((m) => {
        const b = context.bridges.find((b) => b.id === m.bridge);
        return (
          b?.status !== "arrived" ||
          b.direction !== m.direction ||
          b.amountUsd === undefined ||
          b.attestedProtocolFeeBaseUnits === undefined ||
          u(m.protocolFeeUsdc) !== BigInt(b.attestedProtocolFeeBaseUnits) ||
          u(m.amountUsdc) !== u(String(b.amountUsd)) - (m.direction === "toHyperCore" ? u(m.protocolFeeUsdc) : 0n) ||
          m.timeMs < b.startMs - 2000 ||
          m.timeMs > b.lastMs + 5000
        );
      })
    )
      return false;
    if (!ledgerWindowsAgree(c, f)) return false;
    if (
      w.cashIssue ||
      initial !== u(c.openingStableUsdc) ||
      final !== u(c.closingStableUsdc) ||
      c.opening.baseBlock >= c.closing.baseBlock ||
      c.opening.hlTimeMs >= c.closing.hlTimeMs ||
      final - initial !== u(c.measuredChangeUsdc) ||
      reconstructed !== u(c.reconstructedChangeUsdc) ||
      reconstructed !== final - initial ||
      u(c.differenceUsdc) !== 0n ||
      new Set(moves.map((m) => m.ledgerHash)).size !== moves.length ||
      new Set(moves.map((m) => m.bridge)).size !== moves.length ||
      moves.some(
        (m) =>
          m.timeMs <= c.opening.hlTimeMs ||
          m.timeMs > c.closing.hlTimeMs ||
          u(m.walletSendFeeUsdc) < 0n ||
          u(m.protocolFeeUsdc) < 0n ||
          u(m.amountUsdc) <= 0n ||
          (m.direction === "toHyperCore" && u(m.walletSendFeeUsdc) !== 0n),
      ) ||
      moves.reduce((n, m) => n + u(m.walletSendFeeUsdc), 0n) !== u(c.sendFeesUsdc) ||
      moves.reduce((n, m) => n + u(m.protocolFeeUsdc), 0n) !== u(c.cctpFeesUsdc) ||
      BigInt(c.opening.baseWei) - BigInt(c.closing.baseWei) !== BigInt(c.nativeWalletDecreaseWei)
    )
      return false;
    const adjusted =
      w.gas.coverage !== "partial" && BigInt(c.nativeWalletDecreaseWei) === BigInt(w.gas.observedWei)
        ? formatUnits(parseUnits(c.measuredChangeUsdc, 26) - usd, 26)
        : undefined;
    return w.gasAdjustedWalletChangeUsd === adjusted;
  } catch {
    return false;
  }
}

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
  const markedWei = gas.marks.reduce((sum, m) => sum + BigInt(m.nativeWei), 0n);
  const usd = gas.marks.reduce((sum, m) => sum + parseUnits(m.usd, 26), 0n);
  const complete =
    gas.missing.length === 0 &&
    gas.selected === gas.marks.length &&
    new Set(gas.marks.map((m) => m.hash)).size === gas.selected;
  const attribution =
    "cash" in cash && !ledgerWindowsAgree(cash.cash, sendFees) ? { cashIssue: "ledger_window_conflict" as const } : cash;
  const adjusted =
    complete && "cash" in attribution && BigInt(attribution.cash.nativeWalletDecreaseWei) === BigInt(gas.observedWei)
      ? formatUnits(parseUnits(attribution.cash.measuredChangeUsdc, 26) - usd, 26)
      : undefined;
  return walletSchema.parse({
    schema: "lfa-wallet-accounting.v1",
    network: e.network,
    account: e.account,
    journalSha256: e.journal.sha256,
    ...attribution,
    sendFees,
    gas: {
      ...gas,
      markedWei: String(markedWei),
      markedUsd: formatUnits(usd, 26),
      coverage: !gas.selected ? "no-receipts" : complete ? "complete" : "partial",
    },
    gasAdjustedWalletChangeUsd: adjusted,
  });
}
