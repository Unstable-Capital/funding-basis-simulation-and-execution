/**
 * What an acceptance run spends (SERVICE-PLAN P8c, "Expected spend"; A9; the spend cap). Two measures, the harness
 * capping at the larger:
 * - costed: what the journal itemises: every episode's costs (gas, Hyperliquid's taker fees, and each bridge step's
 *   route fee with Hyperliquid's withdrawal fee on top of a withdrawal: exec/actions.ts costs both), plus the route fee
 *   and Hyperliquid's fee of transfers no episode made (a stage's `lfa bridge` setup);
 * - loss: total equity at the start less total equity now, from venue reads (both legs at the mark, the wallet's
 *   stablecoins and collateral, Hyperliquid's free and spot USDC, transfers in flight at what they deliver, but not one
 *   whose credit its destination already shows: evidence.ts creditedInFlight): swap costs and slippage, which no step
 *   costs, show only here.
 * The cap (spendLimit): no stage starts once spend ≥ the limit, and a stage that reaches it is stopped and the position
 * flattened. The limit is the run's cap (maxSpendUsd), or what the authorisation across runs leaves of it
 * (maxTotalSpendUsd less what earlier live runs spent, N4), whichever is less, less the flatten reserve: what that
 * flatten may spend, at least flattenReserveUsd and at least what closing the position may cost at worst (N5).
 */
import { formatUnits } from "viem";
import type { EpisodeState } from "../engine/episode.ts";
import type { AcceptanceConfig, EngineSnapshot } from "../engine/types.ts";
import { TAKER_FEE } from "../perp/venue.ts";
import type { TrailEntry, TransferRun } from "./evidence.ts";

/**
 * Total equity on one reading (raw: nothing staged taken out), USD at the mark. `credited`: transfers in flight in the
 * journal whose credit their destination already shows (evidence.ts creditedInFlight): in its balance, not counted in
 * flight too (L5 live: Hyperliquid showed a deposit ≈ 12 s before Iris reported it, and the stage's loss read −25.17).
 */
export function equityOf(s: EngineSnapshot, o: { credited?: { has(id: string): boolean } } = {}): number {
  const p = s.policy;
  const px = p.mark * p.ratio;
  const hl = s.balances.hyperliquid;
  const wallet = s.balances.walletUsdc + s.balances.otherStables.reduce((a, x) => a + x.amount, 0);
  // capital/deposits.ts freePerpUsdc: under a unified account the spot hold covers the perp equity, so the sum counts each dollar once.
  const free = hl.withdrawable + hl.spotUsdc;
  const inFlight = s.inFlight.filter((t) => !o.credited?.has(t.id)).reduce((a, t) => a + Number(formatUnits(t.amount - t.fee, 6)), 0);
  return (p.collateral + (p.walletCollateral ?? 0)) * px - p.debt + wallet + (p.short > 0 ? p.margin : 0) + free + inFlight;
}

export interface Spend {
  costedUsd: number;
  lossUsd: number;
  /** max(costed, loss): what the cap compares. */
  usd: number;
}

/** Costed spend of these episodes and transfers (see the module comment). */
export function costed(episodes: readonly EpisodeState[], transfers: readonly TransferRun[]): number {
  const ids = new Set(episodes.flatMap((ep) => ep.steps.map((s) => s.done?.transferId).filter((x): x is string => x !== undefined)));
  const moved = transfers.filter((t) => !(t.transfer.status === "failed" && !t.transfer.sourceTx && !t.transfer.sourceMoved));
  // An episode's bridge step costs its route fee and Hyperliquid's (actions.ts quoteBridge): only the others are added.
  const outside = moved.filter((t) => !ids.has(t.transfer.id)).reduce((a, t) => a + Number(formatUnits(t.transfer.fee, 6)) + t.sourceDebitUsd, 0);
  return episodes.reduce((a, ep) => a + ep.costUsd, 0) + outside;
}

export const spendOf = (costedUsd: number, lossUsd: number): Spend => ({ costedUsd, lossUsd, usd: Math.max(costedUsd, lossUsd) });

/** Swaps at ≈ 6 bps (the plan's estimate), Hyperliquid's taker fee, gas per Base transaction. */
const SWAP_BPS = 6;
const GAS_PER_TX_USD = 0.02;

/**
 * What the cap's flatten (both legs closed, nothing withdrawn) may cost at worst on the position `s` shows (N5): the
 * long's close swapped at the full slippage bound (execution.slippageBps: its quote's minimum out) under a quote that
 * itself costs ≈ SWAP_BPS against the mark (the bound is the quote's, not the mark's: policy.ts emergencyCosts prices a
 * sale likewise, the slippage on top of the swap's cost), the short bought back at Hyperliquid's taker fee (a
 * reduce-only IOC of this size fills at the touch of BTC's book; its limit is a bound, not a cost), and two Base
 * transactions' gas. ≈ $3.2 at the run of record's N ≈ $528 per leg (R4: "a close at the full 50 bps ≈ $2.7", the
 * slippage alone), more as the capital grows.
 */
export function worstFlattenUsd(s: Pick<EngineSnapshot, "policy"> | undefined, slippageBps: number): number {
  if (!s) return 0;
  const p = s.policy;
  return worstCloseUsd((p.collateral + (p.walletCollateral ?? 0)) * p.mark * p.ratio, Math.max(0, p.short) * p.mark, slippageBps);
}

/** worstFlattenUsd of legs worth `longUsd` and `shortUsd`. */
export const worstCloseUsd = (longUsd: number, shortUsd: number, slippageBps: number): number =>
  longUsd * ((SWAP_BPS + slippageBps) / 10_000) + shortUsd * TAKER_FEE + (longUsd > 0 ? 2 * GAS_PER_TX_USD : 0);

/**
 * The flatten reserve (N5): flattenReserveUsd, or the worst close (worstCloseUsd) when more, of the larger of the
 * position `s` shows and, given `fullLegUsd`, the run's full position (both legs at its starting equity × the defaults'
 * leverage: strategy/targets.ts). A stage that opens or grows the position (L1, L2, L4's grow, L5, the relevers) is
 * capped by a limit fixed when it starts, so the reserve that limit keeps covers the close of what it grows into.
 */
export const flattenReserve = (a: Pick<AcceptanceConfig, "flattenReserveUsd">, s: Pick<EngineSnapshot, "policy"> | undefined, slippageBps: number, o: { fullLegUsd?: number } = {}): number =>
  Math.max(a.flattenReserveUsd, worstFlattenUsd(s, slippageBps), o.fullLegUsd !== undefined && o.fullLegUsd > 0 ? worstCloseUsd(o.fullLegUsd, o.fullLegUsd, slippageBps) : 0);

/**
 * Where the cap stops the run (see the module comment): min(maxSpendUsd, maxTotalSpendUsd − `priorUsd`, what earlier
 * live runs spent) − `reserveUsd` (default flattenReserveUsd).
 */
export function spendLimit(a: AcceptanceConfig, o: { priorUsd?: number; reserveUsd?: number } = {}): number {
  return Math.min(a.maxSpendUsd, a.maxTotalSpendUsd - (o.priorUsd ?? 0)) - (o.reserveUsd ?? a.flattenReserveUsd);
}

/** How spendLimit came to its figure, for a record or a refusal. */
export function limitDetail(a: AcceptanceConfig, o: { priorUsd?: number; reserveUsd?: number; sizedAt?: string } = {}): string {
  const prior = o.priorUsd ?? 0;
  const reserve = o.reserveUsd ?? a.flattenReserveUsd;
  const left = a.maxTotalSpendUsd - prior;
  const cap = left < a.maxSpendUsd ? `maxTotalSpendUsd ${a.maxTotalSpendUsd} − ${prior.toFixed(2)} spent by earlier runs = ${left.toFixed(2)} (under maxSpendUsd ${a.maxSpendUsd})` : `maxSpendUsd ${a.maxSpendUsd}${prior > 0 ? ` (maxTotalSpendUsd ${a.maxTotalSpendUsd} less ${prior.toFixed(2)} spent by earlier runs leaves ${left.toFixed(2)})` : ""}`;
  const why = reserve > a.flattenReserveUsd + 1e-9 ? `the flatten reserve ${reserve.toFixed(2)} (a close at the full slippage ${o.sizedAt ?? "on the position now or the run's full one"}, over flattenReserveUsd ${a.flattenReserveUsd})` : `flattenReserveUsd ${a.flattenReserveUsd}`;
  return `${cap} − ${why} = ${spendLimit(a, o).toFixed(2)}`;
}

/**
 * A9's fee estimate of a stage from what it did: each transfer's route fee and Hyperliquid's withdrawal fee, each
 * resize of the long at ≈ 6 bps of what it traded, each fill of the short at the taker fee, ≈ $0.02 of gas per Base
 * transaction. Traded amounts are read from each step's `pre` and its `observed` result at its journaled prices.
 */
export function feeEstimate(trail: readonly TrailEntry[], transfers: readonly TransferRun[]): number {
  let usd = transfers.reduce((a, t) => a + Number(formatUnits(t.transfer.fee, 6)) + t.sourceDebitUsd, 0);
  const pre = new Map<string, Record<string, number | undefined>>();
  for (const e of trail) {
    const key = `${e.episode}:${e.index}`;
    if (e.phase === "intent") {
      if (!pre.has(key)) pre.set(key, e.data.pre as Record<string, number | undefined>);
      if ((e.data.key as { kind?: string }).kind === "baseTx") usd += GAS_PER_TX_USD;
    }
    if (e.phase === "done") {
      const before = pre.get(key);
      const d = e.data as { observed: Record<string, number | undefined>; prices: { mark: number } };
      if (!before) continue;
      if (d.observed.collateral !== undefined && before.collateral !== undefined) usd += Math.abs(d.observed.collateral - before.collateral) * d.prices.mark * (SWAP_BPS / 10_000);
      if (d.observed.short !== undefined && before.short !== undefined) usd += Math.abs(d.observed.short - before.short) * d.prices.mark * TAKER_FEE;
    }
  }
  return usd;
}
