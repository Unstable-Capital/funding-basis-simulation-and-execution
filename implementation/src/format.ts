import { formatUnits } from "viem";
import type { MarketConfig } from "./config/schema.ts";

/** Display helpers shared by the CLIs, alerts and rebalance reasons. */
export const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
export const usd = (x: number) => `${x.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`;

/** A lending position in whole tokens, e.g. "1.2 wstETH · 2000 USDT debt". */
export const longAmounts = (market: MarketConfig, p: { collateral: bigint; debt: bigint }) =>
  `${formatUnits(p.collateral, market.collateral.decimals)} ${market.collateral.symbol} · ${formatUnits(p.debt, market.loan.decimals)} ${market.loan.symbol} debt`;
