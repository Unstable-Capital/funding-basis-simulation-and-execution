import { formatUnits } from "viem";
import type { MarketConfig } from "./config/schema.ts";
import type { SwapQuote } from "./swap/aggregator.ts";

/** Display helpers shared by the CLIs, alerts and rebalance reasons. */
export const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
export const usd = (x: number) => `${x.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`;

/** A lending position in whole tokens, e.g. "1.2 wstETH · 2000 USDT debt". */
export const longAmounts = (market: MarketConfig, p: { collateral: bigint; debt: bigint }) =>
  `${formatUnits(p.collateral, market.collateral.decimals)} ${market.collateral.symbol} · ${formatUnits(p.debt, market.loan.decimals)} ${market.loan.symbol} debt`;

/** A swap quote, e.g. "1000.00 USD → 999.10 USD of cbBTC via kyberswap (cost 0.1%)", noting an in-process quote. */
export function swapLine(q: SwapQuote, symbolOut: string): string {
  const via = `via ${q.aggregator}${q.via === "library" ? ` (quoted in-process; swap service: ${q.fallbackReason})` : ""}`;
  if (!q.amountInUsd || !q.amountOutUsd) return `${q.amountIn} base units → ${q.amountOut} base units of ${symbolOut} ${via}`;
  return `${q.amountInUsd.toFixed(2)} USD → ${q.amountOutUsd.toFixed(2)} USD of ${symbolOut} ${via} (cost ${pct(1 - q.amountOutUsd / q.amountInUsd)})`;
}
