import { HL_WITHDRAW_FEE_USD } from "../bridge/hypercore.ts";
import type { Direction } from "../bridge/types.ts";
import { checkDeposits, freePerpUsdc, type DepositBalances, type DepositCheck } from "../capital/deposits.ts";
import { splitDeposits } from "../capital/plan.ts";
import type { Config } from "../config/schema.ts";
import { notionalForLendingEquity, sizeLegs, type LegSizes, type Prices, type Targets } from "../strategy/targets.ts";

/** What a start-up reads: the deposit check's balances, plus the wallet's other stablecoins and the Hyperliquid signer. */
export interface StartBalances extends DepositBalances {
  /** Stablecoins in the strategy wallet besides the deposit asset (USDT next to USDC on Ethereum), in whole tokens. */
  otherStables: { symbol: string; amount: number }[];
  /** The Hyperliquid signer is an API wallet: it can trade but neither withdraw nor move spot USDC to perps. */
  apiWallet?: boolean;
}

export interface StartPlan {
  /** USDC on each side: the deposit asset in the strategy wallet, and Hyperliquid's free USDC (perps + spot). */
  usdc: { wallet: number; hyperliquid: number };
  /** Their sum. */
  totalUsd: number;
  /** Where it should sit: the derived split, Hyperliquid's part with the MARGIN_BUFFER that opening the short asks for. */
  target: { lendingUsdc: number; perpUsdc: number };
  /**
   * The transfer that gets there, when the imbalance is at least bridge.minTransferUsd; `spotToPerps` is the spot
   * USDC a withdrawal moves to perps first (it leaves from perps, which also pay Hyperliquid's fee).
   */
  transfer?: { direction: Direction; amountUsd: number; spotToPerps: number };
  /** The deposit check of the balances once the transfer is in (fees aside): the plan that opens and what blocks it. */
  check: DepositCheck;
  /** Both legs at the current prices for that plan's lending equity. */
  legs: LegSizes;
}

/** Another stablecoin than the deposit asset blocks the start above this much (a close can leave dust). */
const DUST = 0.01;

/**
 * Plan a start-up from `b`: split the stablecoins on both sides at the derived targets (the split does not depend on
 * price), bridge the difference if it is worth a transfer, and size what opens at `prices`. Without `rebalance`
 * (after a transfer arrived), the balances are taken as they are and the side short of its share sets the size. Only
 * USDC is bridged and opened with: another stablecoin needs a swap first, which is not built yet (P4).
 */
export function planStartup(config: Config, t: Targets, b: StartBalances, coin: string, prices: Prices, rebalance = true): StartPlan {
  const hl = b.hyperliquid;
  const free = freePerpUsdc(hl);
  const totalUsd = b.walletUsdc + free;
  const target = splitDeposits(totalUsd, t);
  // Hyperliquid short of its share (> 0) or holding more (< 0); moved in whole cents.
  const gap = target.perpUsdc - free;
  const amountUsd = Math.floor(Math.abs(gap) * 100) / 100;
  let transfer: StartPlan["transfer"];
  if (rebalance && amountUsd >= config.bridge.minTransferUsd) {
    // On a standard account, spot USDC tops perps up to the withdrawal plus Hyperliquid's fee on it (in whole cents,
    // as far as spot goes); a unified account withdraws from its one balance.
    const short = Math.ceil((amountUsd + HL_WITHDRAW_FEE_USD - hl.withdrawable) * 100) / 100;
    const spotToPerps = gap < 0 && hl.abstraction !== "unifiedAccount" ? Math.max(0, Math.min(short, Math.floor(hl.spotUsdc * 100) / 100)) : 0;
    transfer = { direction: gap > 0 ? "toHyperCore" : "fromHyperCore", amountUsd, spotToPerps };
  }
  const moved = !transfer ? 0 : transfer.direction === "toHyperCore" ? amountUsd : -amountUsd;
  const toPerps = transfer?.spotToPerps ?? 0;
  const after = {
    ...b,
    walletUsdc: b.walletUsdc - moved,
    hyperliquid: { ...hl, spotUsdc: hl.spotUsdc - toPerps, perpEquity: hl.perpEquity + toPerps + moved, withdrawable: hl.withdrawable + toPerps + moved },
  };
  const check = checkDeposits(config, t, after, coin);
  const issues = [
    ...b.otherStables
      .filter((s) => s.amount > DUST)
      .map((s) => `${s.amount} ${s.symbol} in the strategy wallet must be swapped to USDC before it can be bridged or deployed: that requires the swap step (P4), not built yet`),
    ...(transfer?.direction === "fromHyperCore" && b.apiWallet ? ["withdrawing from Hyperliquid needs HL_SIGNER_PRIVATE_KEY to be the account's own key, not an API wallet"] : []),
    ...check.issues,
  ];
  const legs = sizeLegs(t, notionalForLendingEquity(t, check.plan.lendingEquity, prices), prices);
  return { usdc: { wallet: b.walletUsdc, hyperliquid: free }, totalUsd, target, transfer, check: { ...check, issues, ready: issues.length === 0 }, legs };
}
