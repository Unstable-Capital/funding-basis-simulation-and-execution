import type { InfoClient } from "@nktkas/hyperliquid";
import { formatUnits, type Address, type PublicClient } from "viem";
import type { Config, MarketConfig } from "../config/schema.ts";
import type { LendingMarket, PositionSnapshot } from "../markets/types.ts";
import { readAccount, type PerpPosition } from "../perp/hyperliquid.ts";
import { hedgeExposure } from "../strategy/hedge.ts";
import type { HealthInput } from "./health.ts";

const LIDO_APR = "https://eth-api.lido.fi/v1/protocol/steth/apr/sma";
const HOUR_MS = 3_600_000;

/** Lido's 7-day average stETH staking APR, as a fraction. */
async function lidoStakingApy(): Promise<number> {
  const res = await fetch(LIDO_APR, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Lido APR ${res.status}`);
  const apr = ((await res.json()) as { data?: { smaApr?: unknown } }).data?.smaApr;
  if (typeof apr !== "number" || !Number.isFinite(apr)) throw new Error("Lido APR response has no smaApr");
  return apr / 100;
}

/**
 * A slow-moving rate read at most hourly. A failed read keeps the last value (0 before the first) and is
 * reported to `onError`: it only feeds the carry estimate and must never block a risk reading.
 */
export function hourly(read: () => Promise<number>, onError: (err: unknown) => void): () => Promise<number> {
  let value = 0;
  let readAt = -Infinity;
  return async () => {
    if (Date.now() - readAt < HOUR_MS) return value;
    readAt = Date.now();
    try {
      value = await read();
    } catch (err) {
      onError(err);
    }
    return value;
  };
}

/** The collateral's own yield (`collateralYield`) for the carry estimate, read at most hourly; 0 without one. */
export const stakingRate = (market: MarketConfig, onError: (err: unknown) => void): (() => Promise<number>) =>
  market.collateralYield === "lido" ? hourly(lidoStakingApy, onError) : async () => 0;

export interface Snapshot {
  at: string;
  input: HealthInput;
  position: PositionSnapshot;
  /** The account's position in the hedge coin, whichever side (a long there is a mistake the net delta shows). */
  short: PerpPosition | null;
}

/** Read both legs, the hedge coin's mark price and funding, and the lending rates into one health input. */
export async function readSnapshot(p: {
  config: Config;
  market: MarketConfig;
  lending: LendingMarket;
  client: PublicClient;
  info: InfoClient;
  user: Address;
  hlAccount: Address;
  stakingApy: () => Promise<number>;
}): Promise<Snapshot> {
  const { coin } = p.market.hedge;
  const [position, lendingMarket, account, [meta, ctxs], stakingApy] = await Promise.all([
    p.lending.readPosition(p.user),
    p.lending.readMarket(),
    readAccount(p.info, p.hlAccount),
    p.info.metaAndAssetCtxs(),
    p.stakingApy(),
  ]);
  const ctx = ctxs[meta.universe.findIndex((u) => u.name === coin)];
  if (!ctx) throw new Error(`Hyperliquid has no perp market for ${coin}`);
  const short = account.positions.find((x) => x.coin === coin && x.size !== 0) ?? null;
  // Isolated marginUsed is the position's own margin with unrealized PnL (rawUsd + szi × mark); a cross
  // position's marginUsed is only its initial margin, and the whole perp account backs it.
  const shortEquity = short?.leverage.type === "isolated" ? short.marginUsed : account.perpEquity;
  const loanUsd = (x: bigint) => Number(formatUnits(x, p.market.loan.decimals)); // stablecoin debt taken at 1 USD
  return {
    at: new Date().toISOString(),
    position,
    short,
    input: {
      lending: {
        collateralValueUsd: loanUsd(position.collateralValue),
        debtUsd: loanUsd(position.debt),
        priceDropToLiquidation: position.priceDropToLiquidation,
        lltv: lendingMarket.lltv,
      },
      longExposure: await hedgeExposure(p.client, p.market, position.collateral),
      short: short ? { size: -short.size, liquidationPrice: short.liquidationPrice, equityUsd: shortEquity } : null,
      markPrice: Number(ctx.markPx),
      fundingRateHourly: Number(ctx.funding),
      borrowApy: lendingMarket.borrowApy,
      stakingApy,
      bands: p.config.bands,
    },
  };
}
