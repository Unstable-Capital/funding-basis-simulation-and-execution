/**
 * Position health from one snapshot of both legs. Pure: the monitor reads the venues, this decides how
 * close each leg is to liquidation (the distances of strategy/targets.ts) and which band the position is in.
 */
import { lendingDistance, perpDistance, type Distances } from "../strategy/targets.ts";

/** "rebalance": a leg is closer than its trigger; "emergency": closer than its emergency distance. */
export type Band = "ok" | "rebalance" | "emergency";

/** Bands from best to worst. */
export const RANK: Record<Band, number> = { ok: 0, rebalance: 1, emergency: 2 };

export type Thresholds = Pick<Distances, "trigger" | "emergency">;

export interface HealthInput {
  /** Long leg (Morpho), in USD at the lending oracle; `priceDropToLiquidation` is also at the oracle. */
  lending: { collateralValueUsd: number; debtUsd: number; priceDropToLiquidation: number; lltv: number };
  /** Hedge-coin units the long is exposed to (e.g. ETH for wstETH collateral). */
  longExposure: number;
  /**
   * Hedge-coin position on the perp venue: size > 0 means short this many coins (negative: an unexpected
   * long). Equity is what backs it (isolated margin, unrealized PnL included). Null when there is none.
   */
  short: { size: number; equityUsd: number } | null;
  /** USDC beside the positions, counted in equity: free on Hyperliquid and in the strategy's wallet. */
  freeUsd: number;
  /** Perp mark price: the price the perp venue liquidates on, and the market price the long is valued at. */
  markPrice: number;
  /** Perp maintenance margin over notional, 1 / (2 × max leverage). */
  maintenanceMargin: number;
  /** Hourly funding rate paid to shorts when positive; borrow APY on the long's debt; staking APY on collateral. */
  fundingRateHourly: number;
  borrowApy: number;
  stakingApy: number;
  /** Per-leg distances (config.rebalance). */
  thresholds: { lending: Thresholds; perp: Thresholds };
}

export interface Health {
  /** Fraction the price can fall before the long is liquidated, at the Morpho oracle (which liquidates): d_L. */
  longRoom: number;
  /** The same at the perp mark, where a lagging oracle is heading. Alert-only: the oracle decides. */
  longMarkRoom: number;
  /** The mark puts the long inside its trigger while the oracle does not yet. */
  markInsideTrigger: boolean;
  /** Fraction the price can move against the perp position before it is liquidated, d_P (1 without one). */
  shortRoom: number;
  /** The leg in the worse band (on a tie, the one with less room relative to its trigger), its room and band. */
  room: number;
  tightestLeg: "long" | "short";
  band: Band;
  /** Long exposure minus short size, in coins, and as a fraction of the larger leg (±1 when one leg is missing). */
  netDelta: number;
  netDeltaRatio: number;
  /** Notional (larger leg) over total equity on both venues, the collateral valued at its market price. */
  leverage: number;
  equityUsd: number;
  /** Annualized carry on equity at the current rates: funding and staking earned, interest paid. */
  carryApr: number;
}

/** Band for a distance. Written so that a NaN room falls through to "emergency", never "ok". */
export function bandFor(room: number, t: Thresholds): Band {
  if (room >= t.trigger) return "ok";
  if (room >= t.emergency) return "rebalance";
  return "emergency";
}

export function computeHealth(h: HealthInput): Health {
  const { debtUsd, priceDropToLiquidation, lltv } = h.lending;
  const { lending, perp } = h.thresholds;
  const collateralUsd = h.longExposure * h.markPrice;
  const longRoom = priceDropToLiquidation;
  const longMarkRoom = debtUsd > 0 ? Math.max(0, lendingDistance(debtUsd / collateralUsd, lltv)) : 1;
  const shortSize = h.short?.size ?? 0;
  const shortNotional = Math.abs(shortSize) * h.markPrice;
  // d_P for a short (liquidated on a rise), or for an unexpected long (liquidated on a fall).
  const shortRoom = shortSize !== 0 ? Math.max(0, perpDistance(h.short!.equityUsd / shortNotional, h.maintenanceMargin, shortSize > 0 ? 1 : -1)) : 1;

  const longBand = bandFor(longRoom, lending);
  const shortBand = bandFor(shortRoom, perp);
  const longTighter = RANK[longBand] !== RANK[shortBand] ? RANK[longBand] > RANK[shortBand] : longRoom / lending.trigger <= shortRoom / perp.trigger;

  const netDelta = h.longExposure - shortSize;
  const gross = Math.max(h.longExposure, Math.abs(shortSize));
  const notional = gross * h.markPrice;
  const equityUsd = collateralUsd - debtUsd + (h.short?.equityUsd ?? 0) + h.freeUsd;
  const yearly = shortSize * h.markPrice * h.fundingRateHourly * 24 * 365 + collateralUsd * h.stakingApy - debtUsd * h.borrowApy;

  return {
    longRoom,
    longMarkRoom,
    markInsideTrigger: longMarkRoom < lending.trigger && longRoom >= lending.trigger,
    shortRoom,
    room: longTighter ? longRoom : shortRoom,
    tightestLeg: longTighter ? "long" : "short",
    band: longTighter ? longBand : shortBand,
    netDelta,
    netDeltaRatio: gross > 0 ? netDelta / gross : 0,
    leverage: notional === 0 ? 0 : equityUsd > 0 ? notional / equityUsd : Infinity,
    equityUsd,
    carryApr: equityUsd > 0 ? yearly / equityUsd : 0,
  };
}
