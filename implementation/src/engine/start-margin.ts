import { formatUnits, isAddressEqual } from "viem";
import type { Config, MarketConfig } from "../config/schema.ts";
import { TAKER_FEE } from "../perp/venue.ts";
import type { Step } from "../rebalance/policy.ts";
import type { Targets } from "../strategy/targets.ts";
import type { EpisodeState } from "./episode.ts";
import { decodeBaseTx } from "./expect.ts";
import type { EngineSnapshot, EpisodePlan } from "./types.ts";

/** A start's final margin allocation, after its short follows the actual long fill. Never a new capital grant. */
export function startMarginPlan(ep: EpisodeState, index: number, step: Step, snap: EngineSnapshot, d: {
  config: Config; market: MarketConfig; targets: Targets; addable: number;
}): { plan: EpisodePlan; shortfall: number } | { halt: string } | undefined {
  if (ep.goal.kind !== "start" || ep.plan.kind !== "start" || step.kind !== "addMargin" || ep.open.length > 0) return;
  // Replace only this start plan's margin tail, once. A margin-only replan cannot reset an applied move's budget.
  const shortAt = ep.plan.steps.findIndex(s => s.kind === "resizeShort");
  if (shortAt < 0 || index !== ep.planBase + ep.plan.steps.length - 1 || !ep.steps.find(s => s.index === ep.planBase + shortAt)?.done) return;
  if (ep.staged.chainUsd > 0 || ep.staged.hlUsd > 0 || ep.plan.steps.some(s => s.kind === "bridge")) return;
  const halt = (why: string) => ({ halt: `start margin allocation cannot be reconciled: ${why}; optional startup allocation stopped` });
  const first = ep.steps.flatMap(s => s.intents)[0]?.pre;
  if (!first || first.collateral !== 0 || first.short !== 0 || first.rawMargin !== 0 || first.freeMargin === undefined) return halt("missing a flat start's initial cash anchor");
  const s = snap.policy;
  if (!(s.short > 0) || s.cross || !(s.entryPrice! > 0)) return halt("the confirmed isolated short has no entry price");
  let baseEquity = 0;
  let filled = 0;
  const seen = new Set<string>();
  for (const st of ep.steps) for (const settled of st.settled) {
    if (settled.status !== "applied") continue;
    const intent = st.intents[settled.intent]!;
    const k = intent.key;
    if (k.kind === "baseTx" && !k.cancelOf && !seen.has(k.hash)) {
      seen.add(k.hash);
      const call = decodeBaseTx(k.raw);
      if (call.fn !== "open") continue;
      if (intent.target.kind !== "resizeLong" || !isAddressEqual(call.equityToken, d.market.depositAsset.address) || d.market.depositAsset.decimals !== d.market.loan.decimals) return halt("the applied open's equity token or decimals differ");
      baseEquity += Number(formatUnits(call.equity, d.market.depositAsset.decimals));
    } else if (k.kind === "hlOrder") {
      if (k.side !== "sell" || k.reduceOnly || settled.filled === undefined) return halt("opening fills are missing or include a reduction");
      if (!seen.has(k.cloid)) {
        seen.add(k.cloid); filled += settled.filled;
      }
    } else if (k.kind === "hlMargin" && k.usd < 0) return halt("margin was removed during the start");
  }
  if (!(baseEquity > 0) || Math.abs(filled - s.short) > snap.lot / 2) return halt("the applied initial equity or complete opening fills are missing");
  const position = snap.balances.hyperliquid.positions.find(p => p.coin === d.market.hedge.coin && p.size < 0);
  const fundingPaid = position?.fundingSinceOpen;
  if (!position || position.leverage.type !== "isolated" || Math.abs(-position.size - s.short) > snap.lot / 2 || position.entryPrice !== s.entryPrice || fundingPaid === undefined || !Number.isFinite(fundingPaid)) return halt("the confirmed position's funding since open is missing or inconsistent");
  // All fills grew this position from flat. Its average entry removes mark PnL; opening fees are already netted
  // from raw margin and must be counted once as cash spent. Funding paid is positive (HL-RULES test 11), undoing
  // its debit here; funding received is negative. Spot/perps moves, later credits and clock skew change neither.
  const openingNotional = s.short * s.entryPrice!;
  const spent = snap.rawMargin - openingNotional + openingNotional * TAKER_FEE + fundingPaid;
  if (!Number.isFinite(spent) || spent < -0.01) return halt("the position's posted cash is inconsistent");
  const grant = Math.min(first.freeMargin, Math.max(0, (d.config.capital.maxEquityUsd ?? Infinity) - baseEquity));
  const available = Math.max(0, Math.min(d.addable, grant - Math.max(0, spent)));
  const need = Math.max(0, d.targets.perpMarginRatio * s.short * s.mark - s.margin);
  const usd = Math.floor(Math.min(need, available) * 1e6 + 1e-6) / 1e6;
  const shortfall = Math.max(0, need - usd);
  const reason = `start: confirmed short needs ${need.toFixed(6)} USDC of margin; initial cash/capital/free balance allows ${usd.toFixed(6)}` + (shortfall >= 0.01 ? ` (${shortfall.toFixed(6)} USDC short of the target; startup allocation capped)` : "");
  return { plan: { kind: "start", steps: usd >= 0.01 ? [{ kind: "addMargin", usd }] : [], reason }, shortfall };
}
