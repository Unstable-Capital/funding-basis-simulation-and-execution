/**
 * How much of the deposited USDC to deploy on each leg.
 *
 * With lending equity E at lending leverage L, the long (and so the short) is L·E notional,
 * and the short at perp leverage p needs margin M = L·E / p. A fraction of each side's
 * balance is held back as a reserve for rebalancing; the side that runs out first sets the size.
 */
export interface CapitalInput {
  /** USDC available in the strategy wallet on Ethereum. */
  lendingUsdc: number;
  /** USDC on Hyperliquid free to margin the short (`freePerpUsdc`). */
  perpUsdc: number;
  leverage: number;
  perpLeverage: number;
  /** Fraction of each side kept back as a rebalancing reserve, e.g. 0.1. */
  reserveFraction: number;
}

export interface CapitalPlan {
  /** USDC turned into the leveraged long (before leverage). */
  lendingEquity: number;
  /** USDC posted as margin for the short. */
  perpMargin: number;
  /** Size of each leg in USDC. */
  notional: number;
  /** USDC left on each side after deploying (reserve plus any excess). */
  lendingIdle: number;
  perpIdle: number;
  /** Side whose balance capped the size. */
  limitedBy: "lending" | "perp";
}

export function planCapital(c: CapitalInput): CapitalPlan {
  const ratio = c.leverage / c.perpLeverage; // perp margin needed per USDC of lending equity
  const lendingCap = c.lendingUsdc * (1 - c.reserveFraction);
  const perpCap = c.perpUsdc * (1 - c.reserveFraction);
  const limitedBy = lendingCap * ratio <= perpCap ? "lending" : "perp";
  const lendingEquity = limitedBy === "lending" ? lendingCap : perpCap / ratio;
  const perpMargin = lendingEquity * ratio;
  return {
    lendingEquity,
    perpMargin,
    notional: lendingEquity * c.leverage,
    lendingIdle: c.lendingUsdc - lendingEquity,
    perpIdle: c.perpUsdc - perpMargin,
    limitedBy,
  };
}

/** Deposits needed on each side, reserves included, to open a leg of `notional` USDC. */
export function requiredDeposits(notional: number, leverage: number, perpLeverage: number, reserveFraction: number) {
  return {
    lendingUsdc: notional / leverage / (1 - reserveFraction),
    perpUsdc: notional / perpLeverage / (1 - reserveFraction),
  };
}
