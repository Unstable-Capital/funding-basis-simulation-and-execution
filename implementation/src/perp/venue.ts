import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import type { Address } from "viem";
import type { HyperliquidNetwork } from "./hyperliquid.ts";

/** Hyperliquid's base taker fee, as simulated. */
export const TAKER_FEE = 0.00045;

/** Hyperliquid's maintenance margin over notional: half the initial margin at the coin's max leverage. */
export const maintenanceMargin = (maxLeverage: number) => 1 / (2 * maxLeverage);

/**
 * Smallest order Hyperliquid takes, in USDC, reduce-only included; an order for at least the whole remaining size is
 * the one exception (R0b, test/testnet/HL-RULES.md test 1): a partial reduction under it is refused, never trimmed.
 */
export const MIN_ORDER_USD = 10;

/**
 * Whether Hyperliquid takes an order moving a position of `from` coins to `to`, judged as it is sent: whole lots of
 * `lot` coins (the change rounded down), at least one, and either closing the position (an order for the remaining
 * size) or worth at least MIN_ORDER_USD at `price`. R0b did not measure which price Hyperliquid values an order at
 * (the mark, the mid or its limit, which sits the slippage under the mid for a sell): callers pass the least they
 * expect (the policy's orderPrice).
 */
export function orderable(from: number, to: number, price: number, lot: number): boolean {
  const lots = Math.floor(Math.abs(to - from) / lot + 1e-9);
  return lots >= 1 && (to === 0 || lots * lot * price >= MIN_ORDER_USD);
}

/**
 * `coins` rounded to the nearest whole number of lots (10^−szDecimals), as the exact decimal a float holds
 * (k / 10^szDecimals): sizes on the lot grid, and the order for a change between two of them.
 */
export const wholeLots = (coins: number, szDecimals: number) => Math.round(coins * 10 ** szDecimals) / 10 ** szDecimals;

/**
 * One lot of a coin with `szDecimals`, 10^−szDecimals coins, as 1 / 10^szDecimals: correctly rounded on every Node
 * (`10 ** -5` is not, and Node 22 and 24 round it differently).
 */
export const lotOf = (szDecimals: number) => 1 / 10 ** szDecimals;

/**
 * An IOC's limit price `bps` beyond the mid (under it for a sell, over it for a buy), formatted to the coin's tick.
 * Whole basis points keep the product exact (2500 × 1.005 in floats is 2512.4999…, which formatPrice truncates).
 */
export const limitPriceFor = (mid: number, side: "sell" | "buy", bps: number, szDecimals: number) =>
  formatPrice((mid * (10_000 + (side === "sell" ? -bps : bps))) / 10_000, szDecimals);

/** Hyperliquid releases margin (withdrawals, isolated-margin removal) only down to max(notional / leverage, 10% of notional). */
export const REMOVAL_FLOOR = 0.1;
export const removalFloor = (notionalUsd: number, leverage: number) => Math.max(notionalUsd / leverage, REMOVAL_FLOOR * notionalUsd);

/**
 * The least isolated leverage setting the strategy uses: 1 / REMOVAL_FLOOR = 10x. R0b measured on testnet
 * (test/testnet/HL-RULES.md tests 2 and 3) that at a setting of 10x or more the removal floor is 10% of notional, the
 * least it can be, and that raising the setting on an open position keeps its margin (lowering it needs margin ≥
 * notional / new setting already on it). So the setting is max(ceil(1 / m_t), 10), the margin is still topped up to
 * m_t × notional, and the setting is never lowered: it is raised (to this or the target's) only to grow a short.
 */
export const MIN_LEVERAGE_SETTING = Math.round(1 / REMOVAL_FLOOR);

export interface PerpPosition {
  coin: string;
  /** Signed size in coins; negative for a short. */
  size: number;
  entryPrice: number;
  liquidationPrice: number | null;
  /** Isolated: the position's margin with unrealized PnL. Cross: its initial margin. */
  marginUsed: number;
  /** Funding paid since this position opened (received is negative): HL-RULES test 11, -userFunding.usdc. Unknown on older snapshots. */
  fundingSinceOpen?: number;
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
  /** The price positions are margined and liquidated on. */
  mark: number;
  /** Current hourly funding rate, paid by longs to shorts when positive. */
  fundingRateHourly: number;
  maxLeverage: number;
  /** Order sizes are rounded to this many decimals. */
  szDecimals: number;
}

export interface PerpOrder extends PerpMarket {
  side: "sell" | "buy";
  /** Size in coins, formatted to the asset's lot size (truncated, never rounded up). */
  size: string;
  /** IOC limit price: the worst fill accepted, `slippageBps` beyond the mid. */
  limitPrice: string;
  notionalUsd: number;
}

export interface Fill {
  size: number;
  avgPrice: number;
}

/** Where the short is read: Hyperliquid mainnet or testnet, or the paper venue. */
export interface PerpVenue {
  readonly network: HyperliquidNetwork | "paper";
  /** The coin's perp market; throws if it is unknown or delisted. */
  readMarket(coin: string): Promise<PerpMarket>;
  readAccount(user: Address): Promise<HyperliquidAccount>;
}

/** A perp venue that trades for `account`: what the strategy calls, on Hyperliquid or on paper. */
export interface PerpTrader extends PerpVenue {
  readonly account: Address;
  /** Throws unless the signer trades `account`. An API wallet (`apiWallet`) can trade but cannot move USDC. */
  checkSigner(): Promise<{ apiWallet: boolean }>;
  /**
   * Send an IOC order. Returns what filled, which may be less than asked; an order that fills nothing throws, as
   * does anything else (an order left resting must not count as "nothing happened").
   */
  order(o: PerpOrder, reduceOnly?: boolean): Promise<Fill>;
  /** Set the asset's isolated leverage (a whole number). */
  updateLeverage(asset: number, leverage: number): Promise<void>;
  /** Add (> 0) or remove (< 0) USDC of isolated margin on the asset's short. */
  updateIsolatedMargin(asset: number, usd: number): Promise<void>;
  /** Move USDC from the spot account to perps (needs the account's own key). */
  transferToPerp(usd: number): Promise<void>;
}

/**
 * Size a market-like IOC order of `size` coins: a sell at mid − slippage, or a buy at mid + slippage. The size is
 * truncated to whole lots: a size computed as a difference of two sizes (a float a hair under a whole number of lots)
 * would lose a lot here, so such a caller passes {@link wholeLots} of it.
 */
export async function planPerpOrder(venue: PerpVenue, p: { coin: string; size: number; slippageBps: number; side: "sell" | "buy" }): Promise<PerpOrder> {
  const market = await venue.readMarket(p.coin);
  const size = formatSize(p.size, market.szDecimals);
  const limitPrice = limitPriceFor(market.mid, p.side, p.slippageBps, market.szDecimals);
  return { ...market, side: p.side, size, limitPrice, notionalUsd: Number(size) * market.mid };
}
