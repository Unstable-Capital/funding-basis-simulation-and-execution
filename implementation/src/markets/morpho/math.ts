/** Fixed-point helpers mirroring Morpho Blue's SharesMathLib / MathLib, plus position metrics. */

export const WAD = 10n ** 18n;
export const ORACLE_PRICE_SCALE = 10n ** 36n;
export const SECONDS_PER_YEAR = 31_536_000n;
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;

const mulDivDown = (x: bigint, y: bigint, d: bigint) => (x * y) / d;
const mulDivUp = (x: bigint, y: bigint, d: bigint) => (x * y + d - 1n) / d;

export const toSharesDown = (assets: bigint, totalAssets: bigint, totalShares: bigint) =>
  mulDivDown(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS);
export const toAssetsDown = (shares: bigint, totalAssets: bigint, totalShares: bigint) =>
  mulDivDown(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);
export const toAssetsUp = (shares: bigint, totalAssets: bigint, totalShares: bigint) =>
  mulDivUp(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);

/** e^(rate·n) − 1 as a 3-term Taylor series in WAD, as Morpho uses to accrue interest. */
export function wTaylorCompounded(ratePerSecond: bigint, seconds: bigint): bigint {
  const first = ratePerSecond * seconds;
  const second = mulDivDown(first, first, 2n * WAD);
  const third = mulDivDown(second, first, 3n * WAD);
  return first + second + third;
}

/** Continuously compounded APY from a per-second WAD rate. */
export const rateToApy = (ratePerSecond: bigint) => Math.expm1((Number(ratePerSecond) / 1e18) * Number(SECONDS_PER_YEAR));

/** Ratio of two bigints as a float, without losing precision on large values. */
export const ratio = (num: bigint, den: bigint) => (den === 0n ? 0 : Number((num * WAD) / den) / 1e18);

export interface MarketTotals {
  totalSupplyAssets: bigint;
  totalSupplyShares: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  lastUpdate: bigint;
  fee: bigint;
}

/**
 * Totals with interest accrued from lastUpdate to `now` at `ratePerSecond`, as Morpho's _accrueInterest does:
 * both asset totals grow by the interest; the fee is paid by minting supply shares to the fee recipient.
 */
export function accrue(m: MarketTotals, ratePerSecond: bigint, now: bigint): MarketTotals {
  const elapsed = now > m.lastUpdate ? now - m.lastUpdate : 0n;
  const interest = mulDivDown(m.totalBorrowAssets, wTaylorCompounded(ratePerSecond, elapsed), WAD);
  const totalSupplyAssets = m.totalSupplyAssets + interest;
  const feeAmount = mulDivDown(interest, m.fee, WAD);
  const feeShares = toSharesDown(feeAmount, totalSupplyAssets - feeAmount, m.totalSupplyShares);
  return {
    ...m,
    totalBorrowAssets: m.totalBorrowAssets + interest,
    totalSupplyAssets,
    totalSupplyShares: m.totalSupplyShares + feeShares,
    lastUpdate: now,
  };
}

export function positionMetrics(collateral: bigint, debt: bigint, oraclePrice: bigint, lltvWad: bigint) {
  const collateralValue = mulDivDown(collateral, oraclePrice, ORACLE_PRICE_SCALE);
  const maxDebt = mulDivDown(collateralValue, lltvWad, WAD);
  // Debt against worthless collateral (oracle at 0) is infinitely levered, not unlevered.
  const ltv = debt > 0n && collateralValue === 0n ? Infinity : ratio(debt, collateralValue);
  const lltv = Number(lltvWad) / 1e18;
  return {
    collateralValue,
    ltv,
    healthFactor: debt === 0n ? Infinity : ratio(maxDebt, debt),
    priceDropToLiquidation: debt === 0n ? 1 : Math.max(0, 1 - ltv / lltv),
    borrowCapacityToLltv: maxDebt > debt ? maxDebt - debt : 0n,
  };
}
