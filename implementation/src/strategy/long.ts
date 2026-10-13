import { parseUnits, type Address, type PublicClient } from "viem";
import type { Config, MarketConfig } from "../config/schema.ts";
import { prepareClose, prepareOpen, type ClosePlan, type OpenPlan } from "../executor/executor.ts";
import { ORACLE_PRICE_SCALE, positionMetrics, ratio } from "../markets/morpho/math.ts";
import type { LendingMarket } from "../markets/types.ts";

export interface LongPlan {
  open: OpenPlan;
  equity: bigint;
  debt: bigint;
  /** LTV and price room if the swaps return the quoted amount, and if they return only the minimum. */
  expected: { ltv: number; priceDropToLiquidation: number };
  worstCase: { ltv: number; priceDropToLiquidation: number };
  /** Reasons not to open; empty when safe. */
  issues: string[];
}

/** Collateral base units valued in loan base units at a Morpho oracle price. */
const atOracle = (collateral: bigint, oraclePrice: bigint) => (collateral * oraclePrice) / ORACLE_PRICE_SCALE;

/** How far `minOut` (in loan units) falls below `input`, as a fraction; an issue when beyond the configured bound. */
function oracleShortfall(config: Config, what: string, minOut: bigint, input: bigint): string | undefined {
  const shortfall = 1 - ratio(minOut, input);
  const max = config.execution.maxOracleDeviationBps / 10_000;
  if (shortfall > max) return `${what} may return ${(shortfall * 100).toFixed(2)}% less than its oracle value, more than the ${(max * 100).toFixed(2)}% allowed`;
}

/**
 * Size and prepare the long leg: `equityUsd` of the deposit asset plus (L − 1)·equity of flash-borrowed
 * loan tokens, swapped into collateral. Stablecoins are taken 1:1. Blocks the plan if the user already has a
 * position, if the least collateral the contract will accept is worth too little at the oracle price, if the
 * worst case lands inside the warn band, or if the market lacks the liquidity to borrow the debt.
 */
export async function planLong(p: {
  config: Config;
  market: MarketConfig;
  lending: LendingMarket;
  client: PublicClient;
  chainId: number;
  executor: Address;
  user: Address;
  equityUsd: number;
}): Promise<LongPlan> {
  const { config, market } = p;
  const L = config.strategy.targetLeverage;
  const deposit = config.strategy.depositAsset;
  const equity = parseUnits(p.equityUsd.toFixed(deposit.decimals), deposit.decimals);
  const debt = parseUnits((p.equityUsd * (L - 1)).toFixed(market.loan.decimals), market.loan.decimals);

  const [snapshot, existing, open] = await Promise.all([
    p.lending.readMarket(),
    p.lending.readPosition(p.user),
    prepareOpen({
      client: p.client, chainId: p.chainId, market, executor: p.executor, user: p.user,
      equityToken: deposit.address, equity, debt, slippageBps: config.execution.slippageBps, excludedSources: config.execution.excludedSources,
    }),
  ]);
  const lltvWad = parseUnits(String(market.lltv), 18);
  const metrics = (collateral: bigint) => {
    const m = positionMetrics(collateral, debt, snapshot.oraclePrice, lltvWad);
    return { ltv: m.ltv, priceDropToLiquidation: m.priceDropToLiquidation };
  };
  const expected = metrics(open.expectedCollateral);
  const worstCase = metrics(open.minCollateral);

  const issues: string[] = [];
  if (existing.collateral > 0n || existing.debt > 0n) issues.push(`${p.user} already has a position on this market; close it first`);
  // Inputs in loan units: the flash-borrowed debt plus the equity at 1:1.
  const input = debt + parseUnits(p.equityUsd.toFixed(market.loan.decimals), market.loan.decimals);
  const shortfall = oracleShortfall(config, "swapping into collateral", atOracle(open.minCollateral, snapshot.oraclePrice), input);
  if (shortfall) issues.push(shortfall);
  if (worstCase.priceDropToLiquidation < config.bands.warn) {
    issues.push(`worst-case price room ${worstCase.priceDropToLiquidation.toFixed(4)} is inside the ${config.bands.warn} warn band`);
  }
  if (snapshot.availableAssets < debt) issues.push(`market has ${snapshot.availableAssets} ${market.loan.symbol} free to borrow, need ${debt}`);
  return { open, equity, debt, expected, worstCase, issues };
}

/** Prepare closing (`fraction` = 1) or shrinking the user's long; throws if the swap back could return too little. */
export async function planClose(p: {
  config: Config;
  market: MarketConfig;
  lending: LendingMarket;
  client: PublicClient;
  chainId: number;
  executor: Address;
  user: Address;
  fraction: number;
}): Promise<ClosePlan> {
  const [position, snapshot] = await Promise.all([p.lending.readPosition(p.user), p.lending.readMarket()]);
  if (position.collateral === 0n && position.debt === 0n) throw new Error(`${p.user} has no position on ${p.market.marketId}`);
  const plan = await prepareClose({
    client: p.client, chainId: p.chainId, market: p.market, executor: p.executor, user: p.user,
    position, fraction: p.fraction, slippageBps: p.config.execution.slippageBps, excludedSources: p.config.execution.excludedSources,
  });
  const shortfall = oracleShortfall(p.config, "swapping collateral back", plan.quote.minAmountOut, atOracle(plan.quote.amountIn, snapshot.oraclePrice));
  if (shortfall) throw new Error(`${shortfall}; nothing sent`);
  return plan;
}
