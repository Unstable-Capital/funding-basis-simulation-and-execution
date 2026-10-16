import { feeCapUsd } from "../bridge/config.ts";
import { floorCents, HL_WITHDRAW_FEE_USD, maxWithdrawalUsd, spotToPerpsUsd } from "../bridge/hypercore.ts";
import type { Direction } from "../bridge/types.ts";
import { checkDeposits, freePerpUsdc, type DepositBalances, type DepositCheck } from "../capital/deposits.ts";
import type { HyperliquidAccount } from "../perp/venue.ts";
import { splitDeposits } from "../capital/plan.ts";
import type { Config } from "../config/schema.ts";
import { notionalForLendingEquity, sizeLegs, type LegSizes, type Prices, type Targets } from "../strategy/targets.ts";

/**
 * The journal kind of P6's own start-up executor (planned → bridging → bridged → opening → hedged), superseded in P6b
 * by the engine's start goal. Kept so that a journal holding one still open is refused (cli/venue.ts lockJournal):
 * nothing resumes it any more; settle what it left with `npm run status` and `npm run close`.
 */
export const STARTUP_KIND = "startup";

/** What a start-up reads: the deposit check's balances, plus the wallet's other stablecoins and the Hyperliquid signer. */
export interface StartBalances extends DepositBalances {
  /** Stablecoins in the strategy wallet besides the deposit asset (USDT next to USDC on Ethereum), in whole tokens. */
  otherStables: { symbol: string; amount: number }[];
  /** The Hyperliquid signer is an API wallet: it can trade but neither withdraw nor move spot USDC to perps. */
  apiWallet?: boolean;
  /**
   * The bridge's quoted fee (USD) for the start-up's transfer in each direction: the route's fee, which comes out of
   * what arrives (CCTP fast to Hyperliquid ~0.25 USDC + 1.3 bps; Circle's 0.20 back to the chain). The engine's wiring
   * quotes it (cli/engine-venue.ts) and planStartup grosses the transfer up by it; Hyperliquid's withdrawal fee, debited
   * on top of the amount, is planStartup's own (HL_WITHDRAW_FEE_USD). Absent: the transfer is not grossed up.
   */
  transferFee?: Partial<Record<Direction, number>>;
}

export interface StartPlan {
  /** USDC on each side: the deposit asset in the strategy wallet, and Hyperliquid's free USDC (perps + spot). */
  usdc: { wallet: number; hyperliquid: number };
  /** Their sum. */
  totalUsd: number;
  /**
   * What is deployed: totalUsd less what a transfer costs (its route's fee and, for a withdrawal, Hyperliquid's), or
   * capital.maxEquityUsd when that is less (the rest stays where it is, idle).
   */
  deployUsd: number;
  /**
   * Where the deployed USDC should sit: the derived split of deployUsd, Hyperliquid's part with the MARGIN_BUFFER that
   * opening the short asks for.
   */
  target: { lendingUsdc: number; perpUsdc: number };
  /**
   * The transfer that gets there, when it is at least bridge.minTransferUsd: what the receiving side lacks of its share
   * plus the route's quoted fee (`feeUsd`, StartBalances.transferFee, taken out of what arrives; at most the fee cap),
   * so that once it lands both sides hold their share of what is left and neither sets the size short of the other.
   * `spotToPerps` is the spot USDC a withdrawal moves to perps first (it leaves from perps, which also pay
   * Hyperliquid's fee: a withdrawal of `amountUsd` leaves perps holding at least withdrawalDebitUsd(amountUsd), or it
   * is cut to fit).
   */
  transfer?: { direction: Direction; amountUsd: number; spotToPerps: number; feeUsd: number };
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
 *
 * The transfer is grossed up for its own fee (b.transferFee, the route's quote): split what is left once it is paid,
 * and send what the receiving side lacks of that share plus the fee taken out of the amount. Without it, the receiving
 * side ends short of its share by the fee and sets the size (G0, 2026-10-16: 2.44 USDC to Hyperliquid arrived 0.26
 * short, and the position opened at 2.55x of total equity instead of 2.66x).
 */
export function planStartup(config: Config, t: Targets, b: StartBalances, coin: string, prices: Prices, rebalance = true): StartPlan {
  const hl = b.hyperliquid;
  const free = freePerpUsdc(hl);
  const totalUsd = b.walletUsdc + free;
  const cap = config.capital.maxEquityUsd;
  const deployable = (fees: number) => (cap === undefined ? totalUsd - fees : Math.min(totalUsd - fees, cap));
  // Hyperliquid short of its share (> 0), or the wallet short of its own while Hyperliquid holds more than its share
  // (< 0; uncapped, the two excesses are the same).
  const gapOf = (target: { lendingUsdc: number; perpUsdc: number }) => {
    const toHyperliquid = target.perpUsdc - free;
    const toChain = Math.min(free - target.perpUsdc, target.lendingUsdc - b.walletUsdc);
    return toHyperliquid > 0 ? toHyperliquid : toChain > 0 ? -toChain : 0;
  };
  let deployUsd = deployable(0);
  let target = splitDeposits(deployUsd, t);
  let transfer: StartPlan["transfer"];
  if (rebalance) {
    const direction: Direction | undefined = gapOf(target) > 0 ? "toHyperCore" : gapOf(target) < 0 ? "fromHyperCore" : undefined;
    // The route's fee comes out of what arrives (never more than its cap: a route over it is refused); a withdrawal
    // also pays Hyperliquid's fee, on top of the amount. Both leave the venues, so the split is of what remains.
    const routeFee = (usd: number) => (direction ? Math.min(b.transferFee?.[direction] ?? 0, feeCapUsd(config.bridge, usd)) : 0);
    const sourceFee = direction === "fromHyperCore" ? HL_WITHDRAW_FEE_USD : 0;
    const grossed = (fee: number) => {
      const split = splitDeposits(deployable(fee + sourceFee), t);
      return { split, usd: floorCents(Math.abs(gapOf(split)) + fee) };
    };
    // The fee is quoted for about this amount; the cap, when it binds, grows with the amount: settle it in two passes.
    const first = grossed(routeFee(floorCents(Math.abs(gapOf(target)))));
    const feeUsd = routeFee(first.usd);
    const g = grossed(feeUsd);
    let amountUsd = g.usd;
    if (direction && amountUsd >= config.bridge.minTransferUsd) {
      if (direction === "toHyperCore") transfer = { direction, amountUsd, spotToPerps: 0, feeUsd };
      else {
        // Perps pay for the withdrawal and its reserve (a standard account's spot moved there first, as far as it goes;
        // a unified account withdraws from its one balance): what they then hold caps the amount.
        const spotToPerps = spotToPerpsUsd(amountUsd, hl);
        amountUsd = Math.min(amountUsd, maxWithdrawalUsd(hl.abstraction === "unifiedAccount" ? free : hl.withdrawable + spotToPerps));
        if (amountUsd >= config.bridge.minTransferUsd) transfer = { direction, amountUsd, spotToPerps, feeUsd };
      }
      if (transfer) {
        deployUsd = deployable(feeUsd + sourceFee);
        target = g.split;
      }
    }
  }
  const moved = !transfer ? 0 : transfer.direction === "toHyperCore" ? transfer.amountUsd : -transfer.amountUsd;
  const toPerps = transfer?.spotToPerps ?? 0;
  // What each side holds once the transfer is in: the route's fee out of what arrives, Hyperliquid's on top of a withdrawal.
  const arrivesWallet = transfer?.direction === "fromHyperCore" ? transfer.amountUsd - transfer.feeUsd : 0;
  const arrivesHl = transfer?.direction === "toHyperCore" ? transfer.amountUsd - transfer.feeUsd : 0;
  const leavesHl = transfer?.direction === "fromHyperCore" ? transfer.amountUsd + HL_WITHDRAW_FEE_USD : 0;
  const perps = toPerps + arrivesHl - leavesHl;
  const after = {
    ...b,
    walletUsdc: b.walletUsdc - Math.max(0, moved) + arrivesWallet,
    hyperliquid: { ...hl, spotUsdc: hl.spotUsdc - toPerps, perpEquity: hl.perpEquity + perps, withdrawable: hl.withdrawable + perps },
  };
  // Capped: each side counts only up to its share of the deployed total (the side short of its share sets the size).
  const deployed = cap === undefined ? after : { ...after, walletUsdc: Math.min(after.walletUsdc, target.lendingUsdc), hyperliquid: upTo(after.hyperliquid, target.perpUsdc) };
  const check = checkDeposits(config, t, deployed, coin);
  const idle = totalUsd - deployUsd - (transfer ? transfer.feeUsd + (transfer.direction === "fromHyperCore" ? HL_WITHDRAW_FEE_USD : 0) : 0);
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
