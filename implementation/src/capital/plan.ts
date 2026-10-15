import { allocate, notionalForLendingEquity, shortMargin, sizeLegs, type Allocation, type Prices, type Targets } from "../strategy/targets.ts";

/**
 * How much of the deposited USDC to deploy on each leg, at the derived split (strategy/targets.ts): total equity E
 * puts E × lendingShare into the long and the rest into the short's margin, for E × leverage of notional. All of it
 * is deployed, as simulated (the gap between trigger and target is the reserve), except that Hyperliquid also keeps
 * the MARGIN_BUFFER which opening the short checks for; without a transfer between the venues, the side that runs
 * out first sets the size.
 */
export interface CapitalPlan extends Allocation {
  /** USDC left on each side after deploying (on Hyperliquid, including the MARGIN_BUFFER headroom). */
  lendingIdle: number;
  perpIdle: number;
  /** Side whose balance capped the size. */
  limitedBy: "lending" | "perp";
}

/** `lendingUsdc`: USDC in the strategy wallet; `perpUsdc`: USDC on Hyperliquid free to margin the short. */
export function planCapital(c: { lendingUsdc: number; perpUsdc: number }, t: Targets): CapitalPlan {
  const byLending = c.lendingUsdc / t.lendingShare;
  // Each unit of total equity carries t.leverage of notional, whose short needs this much free USDC to open.
  const byPerp = c.perpUsdc / shortMargin(t.leverage, t.perpMarginRatio, t.perpLeverage);
  const a = allocate(t, Math.min(byLending, byPerp));
  return { ...a, lendingIdle: c.lendingUsdc - a.lendingEquity, perpIdle: c.perpUsdc - a.perpMargin, limitedBy: byLending <= byPerp ? "lending" : "perp" };
}

/** Deposits needed on each side to open legs of `notional` USDC. */
export function requiredDeposits(notional: number, t: Targets) {
  return { lendingUsdc: allocate(t, notional / t.leverage).lendingEquity, perpUsdc: shortMargin(notional, t.perpMarginRatio, t.perpLeverage) };
}

/** Where `totalUsd` of stablecoins should sit to be deployed in full: the deposits of the largest position they fund. */
export function splitDeposits(totalUsd: number, t: Targets) {
  const perNotional = requiredDeposits(1, t);
  return requiredDeposits(totalUsd / (perNotional.lendingUsdc + perNotional.perpUsdc), t);
}

/**
 * The lending equity to open with when Hyperliquid has `freePerpUsdc`: `equityUsd`, or less when the short it pairs
 * with at these prices needs more than that. The deposit plan covers the short at oracle = market price; a gap
 * between the two moves the notional a lending equity buys (by about LTV_t / (1 − LTV_t) times the gap), and only
 * that is cut. A larger shortfall is left for the account check to refuse.
 */
export function equityForPerp(t: Targets, equityUsd: number, freePerpUsdc: number, p: Prices): number {
  const margin = (notional: number) => shortMargin(notional, t.perpMarginRatio, t.perpLeverage);
  if (margin(notionalForLendingEquity(t, equityUsd, p)) <= freePerpUsdc) return equityUsd;
  // Within a cent, a plan made from this balance covers it; what fits stays a cent under it despite rounding.
  if (freePerpUsdc + 0.01 < margin(equityUsd / (1 - t.targetLtv))) return equityUsd;
  return sizeLegs(t, (freePerpUsdc - 0.01) / margin(1), p).lendingEquity;
}
