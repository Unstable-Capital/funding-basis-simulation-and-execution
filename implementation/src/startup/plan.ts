import { HL_WITHDRAW_FEE_USD, maxWithdrawalUsd } from "../bridge/hypercore.ts";
import type { Direction } from "../bridge/types.ts";
import { checkDeposits, freePerpUsdc, type DepositBalances, type DepositCheck } from "../capital/deposits.ts";
import type { HyperliquidAccount } from "../perp/venue.ts";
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
  /** What is deployed: totalUsd, or capital.maxEquityUsd when that is less (the rest stays where it is, idle). */
  deployUsd: number;
  /**
   * Where the deployed USDC should sit: the derived split of deployUsd, Hyperliquid's part with the MARGIN_BUFFER that
   * opening the short asks for.
   */
  target: { lendingUsdc: number; perpUsdc: number };
  /**
   * The transfer that gets there, when the imbalance is at least bridge.minTransferUsd; `spotToPerps` is the spot
   * USDC a withdrawal moves to perps first (it leaves from perps, which also pay Hyperliquid's fee: a withdrawal of
   * `amountUsd` leaves perps holding at least amountUsd + HL_WITHDRAW_FEE_USD, or it is cut to fit).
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
 * price), bridge the difference if it is worth a transfer, and size what opens at `prices`. capital.maxEquityUsd caps
 * what is deployed: the split is of the capped total, and the rest stays where it is. Without `rebalance` (after a
 * transfer arrived), the balances are taken as they are and the side short of its share sets the size. Only USDC is
 * bridged and opened with: another stablecoin needs a swap first, which is not built yet (P4).
 */
export function planStartup(config: Config, t: Targets, b: StartBalances, coin: string, prices: Prices, rebalance = true): StartPlan {
  const hl = b.hyperliquid;
  const free = freePerpUsdc(hl);
  const totalUsd = b.walletUsdc + free;
  const cap = config.capital.maxEquityUsd;
  const deployUsd = cap === undefined ? totalUsd : Math.min(totalUsd, cap);
  const target = splitDeposits(deployUsd, t);
  // Hyperliquid short of its share (> 0), or the wallet short of its own while Hyperliquid holds more than its share
  // (< 0; uncapped, the two excesses are the same); moved in whole cents.
  const toHyperliquid = target.perpUsdc - free;
  const toChain = Math.min(free - target.perpUsdc, target.lendingUsdc - b.walletUsdc);
  const gap = toHyperliquid > 0 ? toHyperliquid : toChain > 0 ? -toChain : 0;
  let amountUsd = Math.floor(Math.abs(gap) * 100) / 100;
  let transfer: StartPlan["transfer"];
  if (rebalance && amountUsd >= config.bridge.minTransferUsd) {
    if (gap > 0) transfer = { direction: "toHyperCore", amountUsd, spotToPerps: 0 };
    else {
      // On a standard account, spot USDC tops perps up to the withdrawal plus Hyperliquid's fee on it (in whole cents,
      // as far as spot goes); a unified account withdraws from its one balance. Perps must hold the amount and the
      // fee, so what they hold then caps the amount.
      const short = Math.ceil((amountUsd + HL_WITHDRAW_FEE_USD - hl.withdrawable) * 100) / 100;
      const spotToPerps = hl.abstraction !== "unifiedAccount" ? Math.max(0, Math.min(short, Math.floor(hl.spotUsdc * 100) / 100)) : 0;
      amountUsd = Math.min(amountUsd, maxWithdrawalUsd(hl.abstraction === "unifiedAccount" ? free : hl.withdrawable + spotToPerps));
      if (amountUsd >= config.bridge.minTransferUsd) transfer = { direction: "fromHyperCore", amountUsd, spotToPerps };
    }
  }
  const moved = !transfer ? 0 : transfer.direction === "toHyperCore" ? amountUsd : -amountUsd;
  const toPerps = transfer?.spotToPerps ?? 0;
  const after = {
    ...b,
    walletUsdc: b.walletUsdc - moved,
    hyperliquid: { ...hl, spotUsdc: hl.spotUsdc - toPerps, perpEquity: hl.perpEquity + toPerps + moved, withdrawable: hl.withdrawable + toPerps + moved },
  };
  // Capped: each side counts only up to its share of the deployed total (the side short of its share sets the size).
  const deployed = cap === undefined ? after : { ...after, walletUsdc: Math.min(after.walletUsdc, target.lendingUsdc), hyperliquid: upTo(after.hyperliquid, target.perpUsdc) };
  const check = checkDeposits(config, t, deployed, coin);
  const idle = totalUsd - deployUsd;
  if (idle >= 0.01) check.notes.push(`capital.maxEquityUsd (${deployUsd.toFixed(2)} USDC) caps the start: ${idle.toFixed(2)} of the ${totalUsd.toFixed(2)} USDC held stays idle`);
  const issues = [
    ...b.otherStables
      .filter((s) => s.amount > DUST)
      .map((s) => `${s.amount} ${s.symbol} in the strategy wallet must be swapped to USDC before it can be bridged or deployed: that requires the swap step (P4), not built yet`),
    ...(transfer?.direction === "fromHyperCore" && b.apiWallet ? ["withdrawing from Hyperliquid needs HL_SIGNER_PRIVATE_KEY to be the account's own key, not an API wallet"] : []),
    ...check.issues,
  ];
  const legs = sizeLegs(t, notionalForLendingEquity(t, check.plan.lendingEquity, prices), prices);
  return { usdc: { wallet: b.walletUsdc, hyperliquid: free }, totalUsd, deployUsd, target, transfer, check: { ...check, issues, ready: issues.length === 0 }, legs };
}

/** The Hyperliquid account counting at most `usd` of free USDC: spot left out first, then perps. */
function upTo(a: HyperliquidAccount, usd: number): HyperliquidAccount {
  const over = Math.max(0, freePerpUsdc(a) - usd);
  const spot = Math.min(a.spotUsdc, over);
  const perps = over - spot;
  return { ...a, spotUsdc: a.spotUsdc - spot, withdrawable: a.withdrawable - perps, perpEquity: a.perpEquity - perps };
}
