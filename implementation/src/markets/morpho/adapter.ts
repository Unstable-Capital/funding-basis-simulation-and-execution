import { marketExecutionTerms, withExecutionTerms, type ExecutionTerms } from "../execution-terms.ts";
import { encodeFunctionData, erc20Abi, getAddress, parseUnits, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import type { MarketConfig } from "../../config/schema.ts";
import { prepareApproval, prepareExactApproval } from "../approval.ts";
import type { Call, LendingMarket, MarketSnapshot, PositionSnapshot } from "../types.ts";
import { irmAbi, morphoBlueAbi, oracleAbi } from "./abi.ts";
import { accrue, ORACLE_PRICE_SCALE, positionMetrics, ratio, rateToApy, toAssetsUp, type MarketTotals } from "./math.ts";
import { MORPHO_ACCRUAL_GAS_HEADROOM } from "./gas.ts";

/** Morpho Blue singleton; same address on Ethereum and Base. */
export const MORPHO_BLUE: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";

export interface MarketParams {
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  lltv: bigint;
}

/** The market's parameters, as Morpho's calls take them. */
export async function readMarketParams(client: PublicClient, id: Hex): Promise<MarketParams> {
  const [loanToken, collateralToken, oracle, irm, lltv] = await client.readContract({
    address: MORPHO_BLUE,
    abi: morphoBlueAbi,
    functionName: "idToMarketParams",
    args: [id],
  });
  return { loanToken, collateralToken, oracle, irm, lltv };
}

/**
 * Morpho's market totals accrued to `block` (its timestamp), the oracle price, the IRM's borrow rate and, given `user`,
 * their raw position, all read at that one block. The rate is the IRM's average over the accrual period, as Morpho
 * uses; a market without an IRM accrues no interest.
 */
export async function readMorphoAt(client: PublicClient, id: Hex, params: MarketParams, block: { number: bigint; timestamp: bigint }, user?: Address) {
  const at = { blockNumber: block.number };
  const [raw, price, position] = await Promise.all([
    client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "market", args: [id], ...at }),
    client.readContract({ address: params.oracle, abi: oracleAbi, functionName: "price", ...at }),
    user && client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [id, user], ...at }),
  ]);
  const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee] = raw;
  const stored: MarketTotals = { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee };
  const rate = params.irm === zeroAddress ? 0n : await client.readContract({ address: params.irm, abi: irmAbi, functionName: "borrowRateView", args: [params, stored], ...at });
  return { params, totals: accrue(stored, rate, block.timestamp), rate, price, position };
}

/** A position from Morpho's `position` tuple: its debt (by shares, rounded up) at the accrued totals, and its metrics at `price`. */
export function positionOf(position: readonly [bigint, bigint, bigint], totals: MarketTotals, price: bigint, lltv: bigint): PositionSnapshot {
  const [, borrowShares, collateral] = position;
  const debt = toAssetsUp(borrowShares, totals.totalBorrowAssets, totals.totalBorrowShares);
  return { collateral, debt, borrowShares, ...positionMetrics(collateral, debt, price, lltv) };
}

/**
 * The debt with a 0.1% buffer for the interest until a repay of all of it lands (by shares, Morpho takes only what is
 * owed at the mined block): over an hour of interest even at the IRM's maximum rate (~800% APR). What a repay of all
 * the debt approves, and the flash loan of an executor close that repays all of it.
 */
export const withInterestBuffer = (debt: bigint) => debt + debt / 1000n + 1n;

export class MorphoBlueMarket implements LendingMarket {
  private params?: MarketParams;
  private readonly id: Hex;

  constructor(
    readonly key: string,
    readonly config: MarketConfig,
    private readonly client: PublicClient,
  ) {
    this.id = config.marketId as Hex;
  }

  private async marketParams(): Promise<MarketParams> {
    this.params ??= await readMarketParams(this.client, this.id);
    return this.params;
  }

  async verify(): Promise<void> {
    const p = await this.marketParams();
    const { loan, collateral, lltv } = this.config;
    const decimals = (address: Address) => this.client.readContract({ address, abi: erc20Abi, functionName: "decimals" });
    const problems: string[] = [];
    if (getAddress(p.loanToken) !== loan.address) problems.push(`loan token is ${p.loanToken}, config says ${loan.address}`);
    if (getAddress(p.collateralToken) !== collateral.address) problems.push(`collateral token is ${p.collateralToken}, config says ${collateral.address}`);
    if (p.lltv !== parseUnits(String(lltv), 18)) problems.push(`LLTV is ${Number(p.lltv) / 1e18}, config says ${lltv}`);
    if (!problems.length) {
      // Amounts and the oracle price are scaled by token decimals, so wrong decimals misstate every figure.
      const [loanDecimals, collateralDecimals] = await Promise.all([decimals(loan.address), decimals(collateral.address)]);
      if (loanDecimals !== loan.decimals) problems.push(`${loan.symbol} has ${loanDecimals} decimals, config says ${loan.decimals}`);
      if (collateralDecimals !== collateral.decimals) problems.push(`${collateral.symbol} has ${collateralDecimals} decimals, config says ${collateral.decimals}`);
    }
    if (problems.length) throw new Error(`market ${this.key} (${this.id}) does not match config: ${problems.join("; ")}`);
  }

  /**
   * Totals accrued to the latest block, plus the oracle price, the borrow rate and (given `user`) their
   * position, all read at that one block.
   */
  private async state(user?: Address) {
    const block = await this.client.getBlock({ blockTag: "latest" });
    return readMorphoAt(this.client, this.id, await this.marketParams(), block, user);
  }

  async readMarket(): Promise<MarketSnapshot> {
    const { params, totals, rate, price } = await this.state();
    const utilization = ratio(totals.totalBorrowAssets, totals.totalSupplyAssets);
    const borrowApy = rateToApy(rate);
    const { collateral, loan } = this.config;
    return {
      totalSupplyAssets: totals.totalSupplyAssets,
      totalBorrowAssets: totals.totalBorrowAssets,
      availableAssets: totals.totalSupplyAssets - totals.totalBorrowAssets,
      utilization,
      borrowApy,
      supplyApy: borrowApy * utilization * (1 - Number(totals.fee) / 1e18),
      oraclePrice: price,
      collateralPrice: ratio(price * 10n ** BigInt(collateral.decimals), ORACLE_PRICE_SCALE * 10n ** BigInt(loan.decimals)),
      lltv: Number(params.lltv) / 1e18,
    };
  }

  async readPosition(user: Address): Promise<PositionSnapshot> {
    const { params, totals, price, position } = await this.state(user);
    return positionOf(position!, totals, price, params.lltv);
  }

  private call(description: string, data: Hex, terms: ExecutionTerms, accrues = false): Call {
    return withExecutionTerms({ to: MORPHO_BLUE, data, description, ...(accrues && { gasHeadroom: MORPHO_ACCRUAL_GAS_HEADROOM }) }, terms);
  }

  async prepareSupplyCollateral(user: Address, amount: bigint): Promise<Call[]> {
    const p = await this.marketParams();
    const { collateral } = this.config;
    return [
      ...(await prepareApproval(this.client, p.collateralToken, user, MORPHO_BLUE, amount, collateral.symbol)),
      this.call(
        `supply ${amount} ${collateral.symbol} base units as collateral`,
        encodeFunctionData({ abi: morphoBlueAbi, functionName: "supplyCollateral", args: [p, amount, user, "0x"] }),
        { kind: "morpho", method: "supplyCollateral", market: marketExecutionTerms(this.config, p), owner: user, receiver: user, assets: String(amount), shares: "0", pullAllowance: String(amount), observedDebt: null },
      ),
    ];
  }

  async prepareWithdrawCollateral(user: Address, amount: bigint, receiver: Address = user): Promise<Call[]> {
    const p = await this.marketParams();
    return [
      this.call(
        `withdraw ${amount} ${this.config.collateral.symbol} base units of collateral`,
        encodeFunctionData({ abi: morphoBlueAbi, functionName: "withdrawCollateral", args: [p, amount, user, receiver] }),
        { kind: "morpho", method: "withdrawCollateral", market: marketExecutionTerms(this.config, p), owner: user, receiver: receiver, assets: String(amount), shares: "0", pullAllowance: null, observedDebt: null },
        true,
      ),
    ];
  }

  async prepareBorrow(user: Address, amount: bigint, receiver: Address = user): Promise<Call[]> {
    const p = await this.marketParams();
    return [
      this.call(
        `borrow ${amount} ${this.config.loan.symbol} base units`,
        encodeFunctionData({ abi: morphoBlueAbi, functionName: "borrow", args: [p, amount, 0n, user, receiver] }),
        { kind: "morpho", method: "borrow", market: marketExecutionTerms(this.config, p), owner: user, receiver: receiver, assets: String(amount), shares: "0", pullAllowance: null, observedDebt: null },
        true,
      ),
    ];
  }

  async prepareRepay(user: Address, amount: bigint | "all", options?: { maximumAssets: bigint }): Promise<Call[]> {
    const maximumAssets = options?.maximumAssets;
    if (options !== undefined && (amount !== "all" || typeof maximumAssets !== "bigint" || maximumAssets <= 0n || maximumAssets >= 2n ** 256n)) throw new Error("invalid full repayment asset cap");
    const p = await this.marketParams();
    const { loan } = this.config;
    let assets = 0n;
    let shares = 0n;
    let pull: bigint;
    let observedDebt: string | null = null;
    if (amount === "all") {
      // Repaying by shares clears the debt exactly, whatever interest accrues before the call is included.
      const pos = await this.readPosition(user);
      shares = pos.borrowShares;
      observedDebt = String(pos.debt);
      if (maximumAssets !== undefined && maximumAssets < pos.debt) throw new Error("full repayment exceeds original asset cap");
      pull = maximumAssets ?? withInterestBuffer(pos.debt);
    } else {
      assets = amount;
      pull = amount;
    }
    if (assets === 0n && shares === 0n) return [];
    return [
      ...(await (maximumAssets === undefined ? prepareApproval : prepareExactApproval)(this.client, p.loanToken, user, MORPHO_BLUE, pull, loan.symbol)),
      this.call(
        amount === "all" ? `repay all ${loan.symbol} debt (${shares} shares)` : `repay ${assets} ${loan.symbol} base units`,
        encodeFunctionData({ abi: morphoBlueAbi, functionName: "repay", args: [p, assets, shares, user, "0x"] }),
        { kind: "morpho", method: "repay", market: marketExecutionTerms(this.config, p), owner: user, receiver: user, assets: String(assets), shares: String(shares), pullAllowance: String(pull), observedDebt: observedDebt },
        true,
      ),
    ];
  }
}
