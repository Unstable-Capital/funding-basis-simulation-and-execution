import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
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
  unrealizedPnl: number;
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
      unrealizedPnl: Number(p.unrealizedPnl),
    })),
  };
}

export async function readPerpMarket(info: InfoClient, coin: string): Promise<PerpMarket> {
  const [mids, meta] = await Promise.all([info.allMids(), info.meta()]);
  const asset = meta.universe.find((u) => u.name === coin);
  const mid = mids[coin];
  if (!asset || mid === undefined) throw new Error(`Hyperliquid has no perp market for ${coin}`);
  return { coin, mid: Number(mid), maxLeverage: asset.maxLeverage, szDecimals: asset.szDecimals };
}
