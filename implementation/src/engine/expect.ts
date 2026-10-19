/**
 * What each journaled key leads the engine to expect (principle 3) and to hold staged (principle 3, matrix row 15).
 *
 * - expectedPost from the key as signed: a Base tx's calldata decoded (the executor's open borrows its `debt`; its
 *   close repays `repayAssets`, or everything when `repayShares` > 0; Morpho's borrow and repay likewise; never the
 *   flash amount), an HL order's size and side, a margin move's amount, a leverage setting. Only debt, short,
 *   rawMargin and perpLeverage are expected: they move exactly, while a swap's collateral and the mark-dependent
 *   margin do not.
 * - staged: what a key leaves staged once it applies. A borrow for a later bridge to Hyperliquid, or a removeMargin
 *   for a later withdrawal, adds its amount; the bridge send takes it off (a withdrawal with its reserve); under goal
 *   local a repay or re-add takes it off; every other key leaves it.
 */
import { decodeFunctionData, formatUnits, parseTransaction, type Hex } from "viem";
import { HL_WITHDRAW_RESERVE_USD } from "../bridge/hypercore.ts";
import type { MarketConfig } from "../config/schema.ts";
import { casMismatches, type InFlightCredit } from "../exec/snapshot.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import type { Step } from "../rebalance/policy.ts";
import type { EpisodeState, StepRecord } from "./episode.ts";
import type { ActionKey, LegState, Staged } from "./types.ts";

/** A signed Base tx's call: the executor's open or close, Morpho's borrow or repay, or something else (approvals). */
type Decoded = { fn: "open"; debt: bigint } | { fn: "close"; repayAssets: bigint; repayShares: bigint } | { fn: "borrow"; assets: bigint } | { fn: "repay"; assets: bigint; shares: bigint } | { fn: "other" };

export function decodeBaseTx(raw: Hex): Decoded {
  const data = parseTransaction(raw).data;
  if (!data || data === "0x") return { fn: "other" };
  try {
    const d = decodeFunctionData({ abi: leverageExecutorAbi, data });
    const a = d.args as readonly unknown[];
    if (d.functionName === "open") return { fn: "open", debt: a[3] as bigint };
    if (d.functionName === "close") return { fn: "close", repayAssets: a[2] as bigint, repayShares: a[3] as bigint };
  } catch {
    // not the executor's
  }
  try {
    const d = decodeFunctionData({ abi: morphoBlueAbi, data });
    const a = d.args as readonly unknown[];
    if (d.functionName === "borrow") return { fn: "borrow", assets: a[1] as bigint };
    if (d.functionName === "repay") return { fn: "repay", assets: a[1] as bigint, shares: a[2] as bigint };
  } catch {
    // not Morpho's
  }
  return { fn: "other" };
}

/** The leg state a key leads to, relative to the step's `pre` (absent fields are not expected). */
export function expectedPost(key: ActionKey, pre: LegState, market: MarketConfig): LegState {
  const usd = (x: bigint) => Number(formatUnits(x, market.loan.decimals));
  const debt = pre.debt ?? 0;
  switch (key.kind) {
    case "baseTx": {
      if (key.cancelOf) return {};
      const d = decodeBaseTx(key.raw);
      switch (d.fn) {
        case "open":
          return { debt: debt + usd(d.debt) };
        case "close":
          return { debt: d.repayShares > 0n ? 0 : Math.max(0, debt - usd(d.repayAssets)) };
        case "borrow":
          return { debt: debt + usd(d.assets) };
        case "repay":
          return { debt: d.shares > 0n ? 0 : Math.max(0, debt - usd(d.assets)) };
        case "other":
          return {};
      }
      break;
    }
    case "hlOrder": {
      const size = Number(key.size);
      return { short: key.side === "sell" ? (pre.short ?? 0) + size : Math.max(0, (pre.short ?? 0) - size) };
    }
    case "hlMargin":
      return { rawMargin: key.pre.rawMargin + key.usd };
    case "hlLeverage":
      return { perpLeverage: key.leverage };
    case "bridge":
      return {};
  }
}

/**
 * What a step's applied keys have already done: the USD its borrow, repay or margin moves moved (a repay by shares
 * counts the whole debt it found), and whether its long's swap (the executor's open or close) landed. A step re-run
 * after a crash between its last settlement and its `done` (or an L0 retry after a partial result) moves only the rest
 * of its planned amount, never the whole of it again; a resizeLong whose swap landed is done.
 */
export function stepProgress(rec: Pick<StepRecord, "intents" | "settled"> | undefined): { usd: number; swapped: boolean } {
  let usd = 0;
  let swapped = false;
  for (const s of rec?.settled ?? []) {
    if (s.status !== "applied") continue;
    const intent = rec!.intents[s.intent]!;
    const key = intent.key;
    if (key.kind === "hlMargin") usd += Math.abs(key.usd);
    if (key.kind !== "baseTx" || key.cancelOf) continue;
    const d = decodeBaseTx(key.raw);
    if (d.fn === "open" || d.fn === "close") swapped = true;
    else if (d.fn === "borrow" || d.fn === "repay") usd += Math.abs((intent.expectedPost.debt ?? intent.pre.debt ?? 0) - (intent.pre.debt ?? 0));
  }
  return { usd, swapped };
}

/** The plan's steps after `pos` (an index into the active plan), from `pos + 1`. */
const later = (ep: EpisodeState, index: number) => ep.plan.steps.slice(index - ep.planBase + 1);

/** A borrow for a later bridge to Hyperliquid, or a removeMargin for a later withdrawal: it stages USDC. */
export function staging(ep: EpisodeState, index: number, step: Step): boolean {
  const rest = later(ep, index);
  if (step.kind === "borrow") return rest.some((s) => s.kind === "bridge" && s.direction === "toHyperCore");
  if (step.kind === "removeMargin") return rest.some((s) => s.kind === "bridge" && s.direction === "fromHyperCore");
  return false;
}

/** The staged balances once `key` (of step `index`) applies. */
export function stagedAfter(key: ActionKey, ep: EpisodeState, index: number, step: Step, market: MarketConfig): Staged {
  const s = ep.staged;
  const usd = (x: bigint) => Number(formatUnits(x, market.loan.decimals));
  const local = ep.goal.kind === "local";
  switch (key.kind) {
    case "bridge":
      return key.direction === "toHyperCore" ? { ...s, chainUsd: Math.max(0, s.chainUsd - key.usd) } : { ...s, hlUsd: Math.max(0, s.hlUsd - key.usd - HL_WITHDRAW_RESERVE_USD) };
    case "baseTx": {
      if (key.cancelOf) return s;
      const d = decodeBaseTx(key.raw);
      if (d.fn === "borrow" && staging(ep, index, step)) return { ...s, chainUsd: s.chainUsd + usd(d.assets) };
      if (d.fn === "repay" && local) return { ...s, chainUsd: d.shares > 0n ? 0 : Math.max(0, s.chainUsd - usd(d.assets)) };
      return s;
    }
    case "hlMargin":
      if (key.usd < 0 && staging(ep, index, step)) return { ...s, hlUsd: s.hlUsd - key.usd };
      if (key.usd > 0 && local) return { ...s, hlUsd: Math.max(0, s.hlUsd - key.usd) };
      return s;
    default:
      return s;
  }
}

/**
 * Where a fresh reading no longer shows the previous step's expected post-state (casMismatches: debt up to its
 * interest, the short within half a lot, rawMargin within a cent plus `rawSlack` for funding, the setting exactly).
 * `credit`: what our transfers in flight may add to the wallet or free USDC since (arrivals.ts creditInFlight), taken
 * as the actions' compare-and-set takes it. An expected post-state carries no cash field today (expectedPost: only
 * what moves exactly), so it only matters once one does.
 */
export const diverges = (expect: LegState, seen: LegState, lot: number, rawSlack: number, credit?: InFlightCredit) => casMismatches(expect, seen, { lot, rawSlack, ...(credit && { credit }) });
