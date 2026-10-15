/**
 * Everything the rebalancing setup (rebalance.lending/perp: trigger + gap = target) fixes, as simulated in
 * simulation/4_simulate/rebalance_sim.py. A distance is the price move left before a leg is liquidated:
 *
 *   lending  d_L = 1 − LTV / LLTV                      (LTV at the Morpho oracle)
 *   perp     d_P = (margin / notional − mm) / (1 + mm)  (at the Hyperliquid mark; margin includes unrealized PnL)
 *
 * with mm = 1 / (2 × the coin's max leverage), Hyperliquid's maintenance margin. Leverage and the capital split
 * follow from the two targets; nothing else is configured.
 */
import type { Config } from "../config/schema.ts";
import { maintenanceMargin, MIN_LEVERAGE_SETTING, REMOVAL_FLOOR } from "../perp/venue.ts";

/**
 * Free USDC a short needs over the margin it ends up holding, for the taker fee and the mark moving before the fill:
 * the deposit plan reserves it and the check before the long opens asks for it.
 */
export const MARGIN_BUFFER = 1.02;

/**
 * Free USDC a short of `notionalUsd` needs to open at `leverage` (which takes notional / leverage) and end with
 * `marginRatio` × notional of isolated margin, with MARGIN_BUFFER on top.
 */
export const shortMargin = (notionalUsd: number, marginRatio: number, leverage: number) => notionalUsd * Math.max(marginRatio, 1 / leverage) * MARGIN_BUFFER;

export interface Distances {
  trigger: number;
  target: number;
  emergency: number;
}

export interface Targets {
  lending: Distances;
  perp: Distances;
  lltv: number;
  /** Perp maintenance margin over notional (ETH: 25x max → 2%). */
  maintenanceMargin: number;
  /** LTV the long is opened and re-centred at: LLTV × (1 − lending target). */
  targetLtv: number;
  /** Perp margin over notional at the perp target, m_t = mm + target × (1 + mm). */
  perpMarginRatio: number;
  /** Notional over total equity: 1 / (1 − LTV_t + m_t). */
  leverage: number;
  /** Share of total equity on the lending side, (1 − LTV_t) / (1 − LTV_t + m_t); the rest is perp margin. */
  lendingShare: number;
  /**
   * Hyperliquid isolated leverage setting, max(ceil(1 / m_t), MIN_LEVERAGE_SETTING = 10) at most the coin's max (R0b:
   * from 10x the removal floor is 10% of notional); the margin is then topped up to m_t.
   */
  perpLeverage: number;
  /** Leverage is restored when it falls below `leverage` × (1 − relever). */
  relever: number;
  /** Settings that work but break an assumption of the simulation. */
  warnings: string[];
}

export const lendingDistance = (ltv: number, lltv: number) => 1 - ltv / lltv;
/** LTV that leaves `distance` of price fall before liquidation (the inverse of lendingDistance). */
export const ltvFor = (distance: number, lltv: number) => lltv * (1 - distance);
/** `side` 1 for a short (liquidated on a rise); −1 for a long, liquidated on a fall, (margin / notional − mm) / (1 − mm) below the mark. */
export const perpDistance = (marginRatio: number, mm: number, side: 1 | -1 = 1) => (marginRatio - mm) / (1 + side * mm);
/** Perp margin over notional that leaves `distance` of price move before liquidation. */
export const perpMarginFor = (distance: number, mm: number) => mm + distance * (1 + mm);

export function deriveTargets(rebalance: Config["rebalance"], lltv: number, perpMaxLeverage: number): Targets {
  const mm = maintenanceMargin(perpMaxLeverage);
  const { lending, perp } = rebalance;
  const targetLtv = ltvFor(lending.target, lltv);
  const perpMarginRatio = perpMarginFor(perp.target, mm);
  const room = 1 - targetLtv + perpMarginRatio;
  // 1e-9 keeps a float like 4.000000000000001 from rounding up to 5. Never under 10x (MIN_LEVERAGE_SETTING, R0b): the
  // removal floor is then 10% of notional rather than notional / setting.
  const perpLeverage = Math.min(Math.max(Math.ceil(1 / perpMarginRatio - 1e-9), MIN_LEVERAGE_SETTING), perpMaxLeverage);
  const warnings: string[] = [];
  if (perpMarginRatio < REMOVAL_FLOOR) {
    warnings.push(
      `perp target margin ${(perpMarginRatio * 100).toFixed(2)}% of notional is below Hyperliquid's 10% removal floor: margin above target can only be withdrawn down to 10%`,
    );
  }
  return {
    lending: { trigger: lending.trigger, target: lending.target, emergency: lending.emergency },
    perp: { trigger: perp.trigger, target: perp.target, emergency: perp.emergency },
    lltv,
    maintenanceMargin: mm,
    targetLtv,
    perpMarginRatio,
    leverage: 1 / room,
    lendingShare: (1 - targetLtv) / room,
    perpLeverage,
    relever: rebalance.relever,
    warnings,
  };
}

export interface Allocation {
  /** Stablecoins turned into the leveraged long (before leverage). */
  lendingEquity: number;
  /** Stablecoins posted as the short's margin. */
  perpMargin: number;
  /** Size of each leg in USD. */
  notional: number;
}

/** Split total equity across the venues at the targets. Does not depend on price. */
export function allocate(t: Targets, totalEquity: number): Allocation {
  const lendingEquity = totalEquity * t.lendingShare;
  return { lendingEquity, perpMargin: totalEquity - lendingEquity, notional: totalEquity * t.leverage };
}

export interface Prices {
  /** Hedge coin's mark on Hyperliquid, USD. */
  mark: number;
  /** Hedge-coin units per collateral unit (hedge.ratio). */
  ratio: number;
  /** Morpho oracle price of one collateral token, in loan tokens (taken as USD). */
  oracle: number;
}

export interface LegSizes {
  /** Collateral tokens bought, at the collateral's market price (mark × ratio). */
  collateral: number;
  /** Debt in loan tokens: the target LTV on the oracle. */
  debt: number;
  /** Stablecoins the long takes: what the collateral costs minus the debt. */
  lendingEquity: number;
  /** Hedge coins to short: collateral × ratio. */
  short: number;
  /** Isolated margin for the short: m_t × notional. */
  perpMargin: number;
}

/** Both legs for `notional` USD at these prices. */
export function sizeLegs(t: Targets, notional: number, p: Prices): LegSizes {
  const collateral = notional / (p.mark * p.ratio);
  const debt = t.targetLtv * collateral * p.oracle;
  return { collateral, debt, lendingEquity: notional - debt, short: collateral * p.ratio, perpMargin: t.perpMarginRatio * notional };
}

/** The notional whose long takes exactly `lendingEquity` of stablecoins at these prices (the inverse of sizeLegs). */
export const notionalForLendingEquity = (t: Targets, lendingEquity: number, p: Prices) =>
  lendingEquity / (1 - (t.targetLtv * p.oracle) / (p.mark * p.ratio));
