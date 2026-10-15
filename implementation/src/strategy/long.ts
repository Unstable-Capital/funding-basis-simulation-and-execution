import { parseUnits, type Address, type PublicClient } from "viem";
import type { Config, MarketConfig } from "../config/schema.ts";
import { prepareClose, prepareOpen, type ClosePlan, type OpenPlan } from "../executor/executor.ts";
import { ORACLE_PRICE_SCALE, positionMetrics, ratio } from "../markets/morpho/math.ts";
import type { LendingMarket } from "../markets/types.ts";
import type { SwapQuote, SwapSettings } from "../swap/aggregator.ts";
import { hedgeRatio } from "./hedge.ts";
import { notionalForLendingEquity, sizeLegs, type Targets } from "./targets.ts";

export interface LongPlan {
  open: OpenPlan;
  equity: bigint;
  debt: bigint;
  /** Collateral bought, in USD at its market price. */
  notionalUsd: number;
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
 * The oracle-deviation check of swaps into collateral (prepareOpen's and prepareGrow's `check`): the least collateral
 * the quotes accept, valued at the Morpho oracle price, may fall at most maxOracleDeviationBps below `input`, the loan
 * base units swapped (the flash-borrowed debt plus any equity at 1:1).
 */
export const buyOracleCheck = (config: Config, oraclePrice: bigint, input: bigint) => (minCollateral: bigint): string[] =>
  [oracleShortfall(config, "swapping into collateral", atOracle(minCollateral, oraclePrice), input)].filter((i) => i !== undefined);

/** The oracle-deviation check of a sale of collateral (prepareClose's and prepareShrink's `check`): its minimum out against the collateral's oracle value. */
export const sellOracleCheck = (config: Config, oraclePrice: bigint) => (q: SwapQuote): string[] =>
  [oracleShortfall(config, "swapping collateral back", q.minAmountOut, atOracle(q.amountIn, oraclePrice))].filter((i) => i !== undefined);

/**
 * Size and prepare the long leg: `equityUsd` of the deposit asset plus flash-borrowed loan tokens, swapped into
 * collateral at its market price (the hedge coin's `mark` × the hedge ratio), with the debt at the target LTV on the
 * Morpho oracle. Stablecoins are taken 1:1. Blocks the plan if the user already has a position, if the least
 * collateral the contract will accept is worth too little at the oracle price, if the worst case lands inside the
 * lending trigger, or if the market lacks the liquidity to borrow the debt.
 */
export async function planLong(p: {
  config: Config;
  market: MarketConfig;
  lending: LendingMarket;
  client: PublicClient;
  executor: Address;
  user: Address;
  /** How the swaps are quoted: the venue's (Venue.swap), else swapSettings(config). */
  swap: SwapSettings;
  equityUsd: number;
  targets: Targets;
  mark: number;
}): Promise<LongPlan> {
  const { config, market, targets } = p;
  const deposit = market.depositAsset;
  const equity = parseUnits(p.equityUsd.toFixed(deposit.decimals), deposit.decimals);
  const [snapshot, existing, hedge] = await Promise.all([p.lending.readMarket(), p.lending.readPosition(p.user), hedgeRatio(p.client, market)]);
  const prices = { mark: p.mark, ratio: hedge, oracle: snapshot.collateralPrice };
  const notionalUsd = notionalForLendingEquity(targets, p.equityUsd, prices);
  if (!(notionalUsd > 0 && Number.isFinite(notionalUsd))) throw new Error(`cannot size the long: oracle ${prices.oracle}, market price ${prices.mark * prices.ratio}`);
  const debt = parseUnits(sizeLegs(targets, notionalUsd, prices).debt.toFixed(market.loan.decimals), market.loan.decimals);
  const lltvWad = parseUnits(String(market.lltv), 18);
  const metrics = (collateral: bigint) => {
    const m = positionMetrics(collateral, debt, snapshot.oraclePrice, lltvWad);
    return { ltv: m.ltv, priceDropToLiquidation: m.priceDropToLiquidation };
  };
  // Inputs in loan units: the flash-borrowed debt plus the equity at 1:1.
  const input = debt + parseUnits(p.equityUsd.toFixed(market.loan.decimals), market.loan.decimals);
  // Judges the first quote and the re-quote right before the open is sent.
  const check = (minCollateral: bigint) => {
    const found = buyOracleCheck(config, snapshot.oraclePrice, input)(minCollateral);
    const room = metrics(minCollateral).priceDropToLiquidation;
    if (room < targets.lending.trigger) found.push(`worst-case price room ${room.toFixed(4)} is inside the ${targets.lending.trigger} lending trigger`);
    return found;
  };
  const open = await prepareOpen({
    client: p.client, market, executor: p.executor, user: p.user,
    equityToken: deposit, equity, debt, swap: p.swap, check,
  });

  const issues: string[] = [];
  if (existing.collateral > 0n || existing.debt > 0n) issues.push(`${p.user} already has a position on this market; close it first`);
  issues.push(...open.issues);
  if (snapshot.availableAssets < debt) issues.push(`market has ${snapshot.availableAssets} ${market.loan.symbol} free to borrow, need ${debt}`);
  return { open, equity, debt, notionalUsd, expected: metrics(open.expectedCollateral), worstCase: metrics(open.minCollateral), issues };
}

/**
 * Prepare closing (`fraction` = 1) or shrinking the user's long; throws if the swap back could return too little
 * (below the flash loan, or its minimum too far below the collateral's oracle value).
 */
export async function planClose(p: {
  config: Config;
  market: MarketConfig;
  lending: LendingMarket;
  client: PublicClient;
  executor: Address;
  user: Address;
  /** How the swap is quoted: the venue's (Venue.swap), else swapSettings(config). */
  swap: SwapSettings;
  fraction: number;
}): Promise<ClosePlan> {
  const [position, snapshot] = await Promise.all([p.lending.readPosition(p.user), p.lending.readMarket()]);
  if (position.collateral === 0n && position.debt === 0n) throw new Error(`${p.user} has no position on ${p.market.marketId}`);
  return prepareClose({
    client: p.client, market: p.market, executor: p.executor, user: p.user, position, fraction: p.fraction, swap: p.swap,
    // On the first quote and on the re-quote right before the close is sent.
    check: sellOracleCheck(p.config, snapshot.oraclePrice),
  });
}
