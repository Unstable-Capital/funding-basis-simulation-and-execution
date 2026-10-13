import type { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";

export interface PerpOrder {
  coin: string;
  /** Asset index in Hyperliquid's main perp universe (what orders reference). */
  asset: number;
  side: "sell" | "buy";
  /** Size in coins, formatted to the asset's lot size (truncated, never rounded up). */
  size: string;
  /** IOC limit price: the worst fill accepted, `slippageBps` beyond the mid. */
  limitPrice: string;
  mid: number;
  notionalUsd: number;
  /** The asset's leverage cap (opening checks against it; closing ignores it). */
  maxLeverage: number;
}

/** Size a market-like IOC order of `size` coins: a sell at mid − slippage, or a buy at mid + slippage. */
export async function planPerpOrder(info: InfoClient, p: { coin: string; size: number; slippageBps: number; side: "sell" | "buy" }): Promise<PerpOrder> {
  const [mids, meta] = await Promise.all([info.allMids(), info.meta()]);
  const asset = meta.universe.findIndex((u) => u.name === p.coin);
  const spec = meta.universe[asset];
  const mid = Number(mids[p.coin]);
  if (!spec || spec.isDelisted || !Number.isFinite(mid)) throw new Error(`Hyperliquid has no perp market for ${p.coin}`);
  const size = formatSize(p.size, spec.szDecimals);
  // Whole basis points keep the product exact (2500 × 1.005 in floats is 2512.4999…, which formatPrice truncates).
  const limitPrice = formatPrice((mid * (10_000 + (p.side === "sell" ? -p.slippageBps : p.slippageBps))) / 10_000, spec.szDecimals);
  return { coin: p.coin, asset, side: p.side, size, limitPrice, mid, notionalUsd: Number(size) * mid, maxLeverage: spec.maxLeverage };
}

export interface Fill {
  size: number;
  avgPrice: number;
}

/**
 * Send the IOC order. Returns what filled, which may be less than asked; an order that matches nothing is
 * rejected by Hyperliquid and throws. Anything else (an order left resting) throws too: it must not count
 * as "nothing happened".
 */
export async function sendPerpOrder(exchange: ExchangeClient, o: PerpOrder, reduceOnly = false): Promise<Fill> {
  const res = await exchange.order({
    orders: [{ a: o.asset, b: o.side === "buy", p: o.limitPrice, s: o.size, r: reduceOnly, t: { limit: { tif: "Ioc" } } }],
    grouping: "na",
  });
  const status = res.response.data.statuses[0];
  if (typeof status === "object" && "filled" in status) return { size: Number(status.filled.totalSz), avgPrice: Number(status.filled.avgPx) };
  throw new Error(`unexpected status for IOC ${o.side} of ${o.size} ${o.coin}: ${JSON.stringify(status)}`);
}
