/** The start-up plan as `start` and `open` print it (planStartup's split, transfer and sizes). */
import type { Address } from "viem";
import type { Config, MarketConfig } from "../config/schema.ts";
import { HL_WITHDRAW_FEE_USD } from "../bridge/hypercore.ts";
import { pct, usd } from "../format.ts";
import { MARGIN_BUFFER, type Targets } from "../strategy/targets.ts";
import { NO_TRANSFER_USD, type StartBalances, type StartPlan } from "./plan.ts";

export function printStartPlan(c: { config: Config; market: MarketConfig }, t: Targets, b: StartBalances, plan: StartPlan, hlAccount: Address, rebalance: boolean, print: (line: string) => void = (l) => console.log(l)) {
  const { market } = c;
  const { chain } = market;
  const p = plan.check.plan;
  const others = b.otherStables.map((s) => ` · ${s.amount} ${s.symbol}`).join("");
  print(`Strategy wallet on ${chain}: ${usd(plan.usdc.wallet)}${others} · ${b.walletEth} ETH for gas`);
  print(`Hyperliquid ${hlAccount}: ${usd(plan.usdc.hyperliquid)} free (perps ${usd(b.hyperliquid.withdrawable)} · spot ${usd(b.hyperliquid.spotUsdc)})`);
  print(
    `Split of ${usd(plan.deployUsd)} at ${pct(t.lendingShare)} ${chain} / ${pct(1 - t.lendingShare)} Hyperliquid (+${pct(MARGIN_BUFFER - 1)} to open the short): ` +
      `${usd(plan.target.lendingUsdc)} on ${chain}, ${usd(plan.target.perpUsdc)} on Hyperliquid`,
  );
  const gap = Math.abs(plan.target.perpUsdc - plan.usdc.hyperliquid);
  const tr = plan.transfer;
  if (tr) {
    const fee = tr.feeUsd > 0 ? `, grossed up for its ${usd(tr.feeUsd)} fee` : "";
    print(`  Bridge ${usd(tr.amountUsd)} ${tr.direction === "toHyperCore" ? `${chain} → Hyperliquid` : `Hyperliquid → ${chain} (Hyperliquid also takes its ${usd(HL_WITHDRAW_FEE_USD)} fee)`}${fee}`);
  } else if (gap >= 0.01) {
    // `open` plans none at all (its effective minimum is NO_TRANSFER_USD): no minimum to name then.
    const min = c.config.bridge.minTransferUsd;
    print(`  No transfer: ${usd(gap)} off the split${rebalance && min < NO_TRANSFER_USD ? `, under bridge.minTransferUsd (${usd(min)})` : ""}; the side short of its share sets the size`);
  }
  print(
    `  Opens ${usd(p.notional)} per leg: ${usd(p.lendingEquity)} equity → ${plan.legs.collateral.toFixed(8)} ${market.collateral.symbol}, ${plan.legs.debt.toFixed(2)} ${market.loan.symbol} debt (LTV ${pct(t.targetLtv)}) · ` +
      `${plan.legs.short.toFixed(6)} ${market.hedge.coin} short, ${usd(plan.legs.perpMargin)} margin (${pct(t.perpMarginRatio)}, ${t.perpLeverage}x)`,
  );
  if (plan.walletRemainder.totalUsd >= 0.01) print(`  Projected wallet USDC after opening: ${usd(plan.walletRemainder.totalUsd)} total, ${usd(plan.walletRemainder.withinTargetUsd)} inside the target split and ${usd(plan.walletRemainder.aboveTargetUsd)} above it (before execution).`);
  for (const n of plan.check.notes) print(`  Note: ${n}`);
  for (const i of plan.check.issues) print(`  Blocked: ${i}`);
}
