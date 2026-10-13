import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import { privateKeyToAccount } from "viem/accounts";
import type { Address } from "viem";

export type HyperliquidNetwork = "mainnet" | "testnet";

export interface PerpPosition {
  coin: string;
  /** Signed size in coins; negative for a short. */
  size: number;
  entryPrice: number;
  liquidationPrice: number | null;
  marginUsed: number;
  leverage: { type: "cross" | "isolated"; value: number };
}

export interface HyperliquidAccount {
  /**
   * How spot and perp balances relate. "unifiedAccount" and "portfolioMargin" keep one USDC balance
   * in spot, whose `hold` covers the perp equity; "default"/"disabled" (standard) keep them apart.
   */
  abstraction: string;
  /** Perp account equity in USDC (margin + unrealized PnL). */
  perpEquity: number;
  /** USDC the perp account can release right now: equity not tied up as margin. */
  withdrawable: number;
  /** Free (not held) USDC in the spot account. Under standard accounts it must be moved to perps first. */
  spotUsdc: number;
  positions: PerpPosition[];
}

export interface PerpMarket {
  coin: string;
  /** Asset index in Hyperliquid's main perp universe (what orders reference). */
  asset: number;
  mid: number;
  maxLeverage: number;
  /** Order sizes are rounded to this many decimals. */
  szDecimals: number;
}

export function createInfoClient(network: HyperliquidNetwork): InfoClient {
  return new InfoClient({ transport: new HttpTransport({ isTestnet: network === "testnet" }) });
}

/** Client that signs Hyperliquid actions with `key` (the account's key or an API wallet approved for it). */
export function createExchangeClient(network: HyperliquidNetwork, key: `0x${string}`): ExchangeClient {
  return new ExchangeClient({ transport: new HttpTransport({ isTestnet: network === "testnet" }), wallet: privateKeyToAccount(key) });
}

export async function readAccount(info: InfoClient, user: Address): Promise<HyperliquidAccount> {
  const [abstraction, perp, spot] = await Promise.all([
    info.userAbstraction({ user }),
    info.clearinghouseState({ user }),
    info.spotClearinghouseState({ user }),
  ]);
  const usdc = spot.balances.find((b) => b.coin === "USDC");
  return {
    abstraction,
    perpEquity: Number(perp.marginSummary.accountValue),
    withdrawable: Number(perp.withdrawable),
    // Negative under portfolio margin when USDC is borrowed.
    spotUsdc: usdc ? Math.max(0, Number(usdc.total) - Number(usdc.hold)) : 0,
    positions: perp.assetPositions.map(({ position: p }) => ({
      coin: p.coin,
      size: Number(p.szi),
      entryPrice: Number(p.entryPx),
      liquidationPrice: p.liquidationPx === null ? null : Number(p.liquidationPx),
      marginUsed: Number(p.marginUsed),
      leverage: { type: p.leverage.type, value: p.leverage.value },
    })),
  };
}

/** The coin's perp market; throws if it is unknown or delisted. */
export async function readPerpMarket(info: InfoClient, coin: string): Promise<PerpMarket> {
  const [mids, meta] = await Promise.all([info.allMids(), info.meta()]);
  const asset = meta.universe.findIndex((u) => u.name === coin);
  const spec = meta.universe[asset];
  const mid = Number(mids[coin]);
  if (!spec || spec.isDelisted || !Number.isFinite(mid)) throw new Error(`Hyperliquid has no perp market for ${coin}`);
  return { coin, asset, mid, maxLeverage: spec.maxLeverage, szDecimals: spec.szDecimals };
}

export interface PerpOrder extends PerpMarket {
  side: "sell" | "buy";
  /** Size in coins, formatted to the asset's lot size (truncated, never rounded up). */
  size: string;
  /** IOC limit price: the worst fill accepted, `slippageBps` beyond the mid. */
  limitPrice: string;
  notionalUsd: number;
}

/** Size a market-like IOC order of `size` coins: a sell at mid − slippage, or a buy at mid + slippage. */
export async function planPerpOrder(info: InfoClient, p: { coin: string; size: number; slippageBps: number; side: "sell" | "buy" }): Promise<PerpOrder> {
  const market = await readPerpMarket(info, p.coin);
  const size = formatSize(p.size, market.szDecimals);
  // Whole basis points keep the product exact (2500 × 1.005 in floats is 2512.4999…, which formatPrice truncates).
  const limitPrice = formatPrice((market.mid * (10_000 + (p.side === "sell" ? -p.slippageBps : p.slippageBps))) / 10_000, market.szDecimals);
  return { ...market, side: p.side, size, limitPrice, notionalUsd: Number(size) * market.mid };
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
