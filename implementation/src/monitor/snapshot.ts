import { erc20Abi, formatUnits, isAddressEqual, type Address, type PublicClient } from "viem";
import type { Config, MarketConfig } from "../config/schema.ts";
import type { LendingMarket, PositionSnapshot } from "../markets/types.ts";
import { lotOf, maintenanceMargin, type PerpPosition, type PerpVenue } from "../perp/venue.ts";
import type { PolicyState } from "../rebalance/policy.ts";
import { hedgeRatio } from "../strategy/hedge.ts";
import { perpUsable } from "../strategy/short.ts";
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
  /** Both legs as the rebalancing policy reads them; whether a transfer is in flight comes from the journal. */
  legs: Omit<PolicyState, "inFlight"> & { lot: number };
  position: PositionSnapshot;
  /** The account's position in the hedge coin, whichever side (a long there is a mistake the net delta shows). */
  short: PerpPosition | null;
}

/**
 * Read both legs, the stablecoins beside them (free on Hyperliquid, in the wallet), the hedge coin's mark price and
 * funding, and the lending rates: the policy's reading of the legs and one health input.
 */
export async function readSnapshot(p: {
  config: Config;
  market: MarketConfig;
  lending: LendingMarket;
  client: PublicClient;
  perp: PerpVenue;
  user: Address;
  hlAccount: Address;
  stakingApy: () => Promise<number>;
}): Promise<Snapshot> {
  const { coin } = p.market.hedge;
  const { loan, depositAsset } = p.market;
  // Stablecoins in the wallet: the deposit asset (bridged USDC) and the loan token, once if the same, at 1:1.
  const stables = isAddressEqual(loan.address, depositAsset.address) ? [loan] : [depositAsset, loan];
  const balance = async (t: { address: Address; decimals: number }) =>
    Number(formatUnits(await p.client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [p.user] }), t.decimals));
  const [position, lendingMarket, account, perpMarket, stakingApy, ratio, wallet] = await Promise.all([
    p.lending.readPosition(p.user),
    p.lending.readMarket(),
    p.perp.readAccount(p.hlAccount),
    p.perp.readMarket(coin),
    p.stakingApy(),
    hedgeRatio(p.client, p.market),
    Promise.all(stables.map(balance)),
  ]);
  const short = account.positions.find((x) => x.coin === coin && x.size !== 0) ?? null;
  const cross = short?.leverage.type === "cross";
  const loanUsd = (x: bigint) => Number(formatUnits(x, loan.decimals)); // stablecoin debt taken at 1 USD
  const legs: Snapshot["legs"] = {
    collateral: Number(formatUnits(position.collateral, p.market.collateral.decimals)),
    debt: loanUsd(position.debt),
    oracle: lendingMarket.collateralPrice,
    mark: perpMarket.mark,
    lot: lotOf(perpMarket.szDecimals),
    ratio,
    // A perp long comes out as a negative short (the policy refuses it).
    short: short ? -short.size : 0,
    // Isolated marginUsed is the position's own margin with unrealized PnL (rawUsd + szi × mark); a cross
    // position's marginUsed is only its initial margin, and the whole perp account backs it.
    margin: short ? (cross ? account.perpEquity : short.marginUsed) : 0,
    // A cross position's equity is the whole perp account: nothing is free beside it.
    freeMargin: cross ? 0 : perpUsable(account),
    wallet: wallet.reduce((a, b) => a + b, 0),
    ...(short && { perpLeverage: short.leverage.value, cross, entryPrice: short.entryPrice }),
  };
  return {
    at: new Date().toISOString(),
    position,
    short,
    legs,
    input: {
      lending: {
        collateralValueUsd: loanUsd(position.collateralValue),
        debtUsd: legs.debt,
        priceDropToLiquidation: position.priceDropToLiquidation,
        lltv: lendingMarket.lltv,
      },
      longExposure: legs.collateral * legs.ratio,
      short: short ? { size: legs.short, equityUsd: legs.margin } : null,
      freeUsd: legs.freeMargin + legs.wallet,
      markPrice: legs.mark,
      maintenanceMargin: maintenanceMargin(perpMarket.maxLeverage),
      fundingRateHourly: perpMarket.fundingRateHourly,
      borrowApy: lendingMarket.borrowApy,
      stakingApy,
      thresholds: { lending: p.config.rebalance.lending, perp: p.config.rebalance.perp },
    },
  };
}
