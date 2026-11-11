import type { Address, Hex } from "viem";
import type { MarketConfig } from "../config/schema.ts";

/** One transaction to send, prepared but not executed. */
export interface Call {
  to: Address;
  data: Hex;
  description: string;
  /** Trusted protocol-specific gas absent from the estimated state; added before the normal gas multiplier. */
  gasHeadroom?: bigint;
  /**
   * Build `data` again right before sending: aggregator calldata goes stale within minutes, so a swap is quoted
   * again (under the same checks, which may refuse it by throwing) once the calls before it have confirmed.
   */
  refresh?: () => Promise<Hex>;
}

/** Market-wide state, with interest accrued up to the block timestamp. Amounts are in loan-token base units. */
export interface MarketSnapshot {
  totalSupplyAssets: bigint;
  totalBorrowAssets: bigint;
  /** Liquidity that can still be borrowed. */
  availableAssets: bigint;
  utilization: number;
  borrowApy: number;
  supplyApy: number;
  /** Price of 1 collateral base unit in loan base units, scaled by 1e36 (Morpho oracle convention). */
  oraclePrice: bigint;
  /** Price of 1 whole collateral token in whole loan tokens. */
  collateralPrice: number;
  lltv: number;
}

export interface PositionSnapshot {
  /** Collateral in collateral base units. */
  collateral: bigint;
  /** Debt in loan base units, interest included, rounded up. */
  debt: bigint;
  borrowShares: bigint;
  /** Collateral valued in loan base units at the oracle price. */
  collateralValue: bigint;
  /** debt / collateralValue; 0 without debt. */
  ltv: number;
  /** collateralValue × LLTV / debt; Infinity without debt. Liquidatable below 1. */
  healthFactor: number;
  /** Fraction the collateral price can fall before liquidation: 1 − LTV / LLTV. */
  priceDropToLiquidation: number;
  /** Extra debt that would put the position at LLTV (loan base units). Morpho rounds against the borrower, so borrowing all of it can revert by a unit or two. */
  borrowCapacityToLltv: bigint;
}

/**
 * A lending market the strategy can use for its long leg. Adapters exist per protocol;
 * write methods return the calls to send (approvals included) instead of sending them.
 */
export interface LendingMarket {
  readonly key: string;
  readonly config: MarketConfig;
  /** Check the on-chain market matches the configured tokens and LLTV. */
  verify(): Promise<void>;
  readMarket(): Promise<MarketSnapshot>;
  readPosition(user: Address): Promise<PositionSnapshot>;
  prepareSupplyCollateral(user: Address, amount: bigint): Promise<Call[]>;
  prepareWithdrawCollateral(user: Address, amount: bigint, receiver?: Address): Promise<Call[]>;
  prepareBorrow(user: Address, amount: bigint, receiver?: Address): Promise<Call[]>;
  /** Repay assets or all exact shares. An optional all-share cap must be enforced by the actual token allowance. */
  prepareRepay(user: Address, amount: bigint | "all", options?: { maximumAssets: bigint }): Promise<Call[]>;
}
