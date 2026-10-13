/**
 * Position health from one snapshot of both legs. Pure: the monitor reads the venues, this decides how
 * close each leg is to liquidation and which alert band the position is in.
 */

export type Band = "ok" | "warn" | "rebalance" | "emergency";

export interface HealthInput {
  /**
   * Long leg (Morpho), in USD at the lending oracle; `priceDropToLiquidation` is also at the oracle. With
   * `lltv`, the long's room is also measured at the mark price and the smaller of the two counts.
   */
  lending: { collateralValueUsd: number; debtUsd: number; priceDropToLiquidation: number; lltv?: number };
  /** Hedge-coin units the long is exposed to (e.g. ETH for wstETH collateral). */
  longExposure: number;
  /**
   * Hedge-coin position on the perp venue: size > 0 means short this many coins (negative: an unexpected
   * long). Equity is what backs it (isolated margin, unrealized PnL included). Null when there is none.
   */
  short: { size: number; liquidationPrice: number | null; equityUsd: number } | null;
  /** Perp mark price: the price the perp venue liquidates on. */
  markPrice: number;
  /** Hourly funding rate paid to shorts when positive; borrow APY on the long's debt; staking APY on collateral. */
  fundingRateHourly: number;
  borrowApy: number;
  stakingApy: number;
  bands: { warn: number; rebalance: number; emergency: number };
}

export interface Health {
  /**
   * Fraction the price can fall before the long is liquidated: the smaller of the room at the lending oracle
   * (which liquidates) and at the mark price (where a lagging oracle is heading).
   */
  longRoom: number;
  /** Fraction the price can move against the perp position before it is liquidated (1 without one or without a liquidation price). */
  shortRoom: number;
  /** The tighter of the two, and the leg it belongs to. */
  room: number;
  tightestLeg: "long" | "short";
  band: Band;
  /** Long exposure minus short size, in coins, and as a fraction of the larger leg (±1 when one leg is missing). */
  netDelta: number;
  netDeltaRatio: number;
  /** Notional (larger leg) over total equity on both venues. */
  leverage: number;
  equityUsd: number;
  /** Annualized carry on equity at the current rates: funding and staking earned, interest paid. */
  carryApr: number;
}

/** Band for a price room. Written so that a NaN room falls through to "emergency", never "ok". */
export function bandFor(room: number, bands: HealthInput["bands"]): Band {
  if (room >= bands.warn) return "ok";
  if (room >= bands.rebalance) return "warn";
  if (room >= bands.emergency) return "rebalance";
  return "emergency";
}

export function computeHealth(h: HealthInput): Health {
  const { collateralValueUsd, debtUsd, priceDropToLiquidation, lltv } = h.lending;
  const marketRoom = debtUsd > 0 && lltv ? Math.max(0, 1 - debtUsd / (h.longExposure * h.markPrice * lltv)) : 1;
  const longRoom = Math.min(priceDropToLiquidation, marketRoom);
  const shortSize = h.short?.size ?? 0;
  const liq = h.short?.liquidationPrice;
  // A short is liquidated when the mark rises to its liquidation price, a long when it falls to it.
  const shortRoom = shortSize !== 0 && liq ? Math.max(0, shortSize > 0 ? liq / h.markPrice - 1 : 1 - liq / h.markPrice) : 1;
  const tightestLeg = longRoom <= shortRoom ? "long" : "short";
  const room = Math.min(longRoom, shortRoom);

  const netDelta = h.longExposure - shortSize;
  const gross = Math.max(h.longExposure, Math.abs(shortSize));
  const notional = gross * h.markPrice;
  const equityUsd = collateralValueUsd - debtUsd + (h.short?.equityUsd ?? 0);
  const yearly = shortSize * h.markPrice * h.fundingRateHourly * 24 * 365 + collateralValueUsd * h.stakingApy - debtUsd * h.borrowApy;

  return {
    longRoom,
    shortRoom,
    room,
    tightestLeg,
    band: bandFor(room, h.bands),
    netDelta,
    netDeltaRatio: gross > 0 ? netDelta / gross : 0,
    leverage: notional === 0 ? 0 : equityUsd > 0 ? notional / equityUsd : Infinity,
    equityUsd,
    carryApr: equityUsd > 0 ? yearly / equityUsd : 0,
  };
}
