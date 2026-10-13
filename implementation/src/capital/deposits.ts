import type { Config } from "../config/schema.ts";
import type { PositionSnapshot } from "../markets/types.ts";
import type { HyperliquidAccount } from "../perp/hyperliquid.ts";
import { planCapital, type CapitalPlan } from "./plan.ts";

export interface DepositBalances {
  /** Strategy wallet on Ethereum, in whole tokens. */
  walletUsdc: number;
  walletEth: number;
  hyperliquid: HyperliquidAccount;
  /** Existing position on the lending market. */
  lendingPosition: PositionSnapshot;
}

export interface DepositCheck {
  ready: boolean;
  plan: CapitalPlan;
  /** Blocking problems; the strategy cannot open while any remain. */
  issues: string[];
  /** Non-blocking observations, e.g. one side holds much more than it can use. */
  notes: string[];
}

/**
 * USDC on Hyperliquid free to margin a new short: perp `withdrawable` (equity not already used as margin
 * by other positions) plus free spot USDC. Under a unified account the spot `hold` covers the perp
 * equity, so the sum still counts each dollar once.
 */
export const freePerpUsdc = (hl: HyperliquidAccount) => hl.withdrawable + hl.spotUsdc;

/** Check deposits on both sides against the configured leverage, reserves and minimums. */
export function checkDeposits(config: Config, b: DepositBalances, hedgeCoin: string): DepositCheck {
  const { targetLeverage, perpLeverage } = config.strategy;
  const { reserveFraction, minNotionalUsd, minGasEth } = config.capital;
  const hl = b.hyperliquid;
  const perpUsdc = freePerpUsdc(hl);
  const plan = planCapital({ lendingUsdc: b.walletUsdc, perpUsdc, leverage: targetLeverage, perpLeverage, reserveFraction });

  const issues: string[] = [];
  const notes: string[] = [];
  if (b.walletEth < minGasEth) issues.push(`wallet has ${b.walletEth} ETH for gas, need at least ${minGasEth}`);
  if (plan.notional < minNotionalUsd) {
    issues.push(`deposits support a ${plan.notional.toFixed(2)} USDC position, below the ${minNotionalUsd} USDC minimum`);
  }
  if (b.lendingPosition.collateral > 0n || b.lendingPosition.debt > 0n) issues.push("the wallet already has a position on the lending market");
  if (hl.positions.some((p) => p.coin === hedgeCoin && p.size !== 0)) issues.push(`the Hyperliquid account already has a ${hedgeCoin} position`);
  // Portfolio margin liquidates account-wide and borrows automatically, so the short's isolated margin
  // and liquidation price no longer describe its risk.
  if (hl.abstraction === "portfolioMargin") issues.push("the Hyperliquid account uses portfolio margin; switch it to a unified or standard account");

  const excess = (idle: number, total: number) => total > 0 && idle / total > reserveFraction + 0.05;
  if (excess(plan.lendingIdle, b.walletUsdc)) notes.push(`${plan.lendingIdle.toFixed(2)} USDC on Ethereum stays idle; the Hyperliquid side limits the size`);
  if (excess(plan.perpIdle, perpUsdc)) notes.push(`${plan.perpIdle.toFixed(2)} USDC on Hyperliquid stays idle; the Ethereum side limits the size`);
  if (hl.spotUsdc > 0 && hl.abstraction !== "unifiedAccount") {
    notes.push(`${hl.spotUsdc.toFixed(2)} USDC is in the Hyperliquid spot account and will be moved to perps before opening`);
  }
  if (hl.perpEquity - hl.withdrawable > 0.01) notes.push(`${(hl.perpEquity - hl.withdrawable).toFixed(2)} USDC of Hyperliquid perp equity is tied up in other positions or orders and not counted`);

  return { ready: issues.length === 0, plan, issues, notes };
}
