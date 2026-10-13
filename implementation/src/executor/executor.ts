import { encodeFunctionData, parseAbi, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import type { MarketConfig } from "../config/schema.ts";
import { prepareApproval } from "../markets/approval.ts";
import { MORPHO_BLUE, readMarketParams } from "../markets/morpho/adapter.ts";
import type { Call } from "../markets/types.ts";
import { buildSwap, KYBERSWAP_ROUTER, type SwapQuote } from "../swap/kyberswap.ts";
import { leverageExecutorAbi, leverageExecutorBytecode } from "./artifact.ts";

const authorizationAbi = parseAbi([
  "function isAuthorized(address authorizer, address authorized) view returns (bool)",
  "function setAuthorization(address authorized, bool newIsAuthorized)",
]);

/** Deploy a LeverageExecutor owned by the wallet's account, allowing the KyberSwap router. */
export async function deployExecutor(client: PublicClient, wallet: WalletClient<Transport, Chain, Account>): Promise<Address> {
  const hash = await wallet.deployContract({
    abi: leverageExecutorAbi,
    bytecode: leverageExecutorBytecode,
    args: [MORPHO_BLUE, wallet.account.address, [KYBERSWAP_ROUTER]],
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`executor deployment ${hash} failed`);
  return receipt.contractAddress;
}

/** Check that `executor` is a LeverageExecutor owned by `user` on the expected Morpho. */
export async function verifyExecutor(client: PublicClient, executor: Address, user: Address): Promise<void> {
  const [owner, morpho] = await Promise.all([
    client.readContract({ address: executor, abi: leverageExecutorAbi, functionName: "owner" }),
    client.readContract({ address: executor, abi: leverageExecutorAbi, functionName: "morpho" }),
  ]);
  if (owner !== user) throw new Error(`executor ${executor} is owned by ${owner}, not ${user}`);
  if (morpho !== MORPHO_BLUE) throw new Error(`executor ${executor} points at Morpho ${morpho}`);
}

/** The Morpho authorization the executor needs to act on the user's position, if not yet given. */
export async function prepareAuthorization(client: PublicClient, user: Address, executor: Address): Promise<Call[]> {
  const authorized = await client.readContract({ address: MORPHO_BLUE, abi: authorizationAbi, functionName: "isAuthorized", args: [user, executor] });
  if (authorized) return [];
  return [
    {
      to: MORPHO_BLUE,
      data: encodeFunctionData({ abi: authorizationAbi, functionName: "setAuthorization", args: [executor, true] }),
      description: `authorize executor ${executor} on Morpho`,
    },
  ];
}

/** A quote as the executor's Swap struct. */
export const toSwap = (q: SwapQuote) => ({ router: q.router, tokenIn: q.tokenIn, amountIn: q.amountIn, data: q.data });

export interface OpenPlan {
  calls: Call[];
  quotes: SwapQuote[];
  /** Collateral the swaps are expected to return, and the least the contract will accept. */
  expectedCollateral: bigint;
  minCollateral: bigint;
}

/**
 * Calls to open a leveraged long in one transaction: the executor pulls `equity` of `equityToken` from the
 * user, flash-borrows `debt` loan tokens, swaps both into collateral, supplies it and borrows `debt` back.
 */
export async function prepareOpen(p: {
  client: PublicClient;
  chainId: number;
  market: MarketConfig;
  executor: Address;
  user: Address;
  equityToken: Address;
  equity: bigint;
  debt: bigint;
  slippageBps: number;
  excludedSources?: string[];
}): Promise<OpenPlan> {
  const params = await readMarketParams(p.client, p.market.marketId as Hex);
  const swap = (tokenIn: Address, amountIn: bigint) =>
    buildSwap({ chainId: p.chainId, tokenIn, tokenOut: params.collateralToken, amountIn, sender: p.executor, recipient: p.executor, slippageBps: p.slippageBps, excludedSources: p.excludedSources });
  const quotes = await Promise.all([swap(params.loanToken, p.debt), ...(p.equity > 0n ? [swap(p.equityToken, p.equity)] : [])]);
  const expectedCollateral = quotes.reduce((s, q) => s + q.amountOut, 0n);
  const minCollateral = quotes.reduce((s, q) => s + q.minAmountOut, 0n);
  const calls: Call[] = [
    ...(await prepareAuthorization(p.client, p.user, p.executor)),
    ...(await prepareApproval(p.client, p.equityToken, p.user, p.executor, p.equity, "equity")),
    {
      to: p.executor,
      data: encodeFunctionData({
        abi: leverageExecutorAbi,
        functionName: "open",
        args: [params, p.equityToken, p.equity, p.debt, quotes.map(toSwap), minCollateral],
      }),
      description: `open long: ${p.equity} equity + ${p.debt} flash-borrowed ${p.market.loan.symbol} → ≥${minCollateral} ${p.market.collateral.symbol}`,
    },
  ];
  return { calls, quotes, expectedCollateral, minCollateral };
}

export interface ClosePlan {
  calls: Call[];
  quote: SwapQuote;
  flash: bigint;
}

/**
 * Calls to close (`fraction` = 1) or shrink a long in one transaction: flash-borrow loan tokens, repay that
 * share of the debt, withdraw the same share of collateral, swap it back (the contract requires at least the
 * quote's minimum out) and repay the flash loan. Leftover loan tokens are returned to the user.
 */
export async function prepareClose(p: {
  client: PublicClient;
  chainId: number;
  market: MarketConfig;
  executor: Address;
  user: Address;
  position: { collateral: bigint; debt: bigint; borrowShares: bigint };
  fraction: number;
  slippageBps: number;
  excludedSources?: string[];
}): Promise<ClosePlan> {
  if (!(p.fraction > 0 && p.fraction <= 1)) throw new Error(`fraction must be in (0, 1], got ${p.fraction}`);
  const params = await readMarketParams(p.client, p.market.marketId as Hex);
  // In millionths; a fraction that rounds to 1 is a full close (repaying "all" by assets can overshoot the shares).
  const ppm = BigInt(Math.round(p.fraction * 1e6));
  const full = ppm === 1_000_000n;
  const scale = (x: bigint) => (x * ppm) / 1_000_000n;
  const collateral = full ? p.position.collateral : scale(p.position.collateral);
  const repayAssets = full ? 0n : scale(p.position.debt);
  const repayShares = full ? p.position.borrowShares : 0n;
  // A full repay by shares owes a little more interest by the time it lands; flash a 0.1% buffer.
  const flash = full ? p.position.debt + p.position.debt / 1000n + 1n : repayAssets;
  const quote = await buildSwap({
    chainId: p.chainId,
    tokenIn: params.collateralToken,
    tokenOut: params.loanToken,
    amountIn: collateral,
    sender: p.executor,
    recipient: p.executor,
    slippageBps: p.slippageBps,
    excludedSources: p.excludedSources,
  });
  if (quote.minAmountOut < flash) {
    throw new Error(`swapping ${collateral} collateral returns at least ${quote.minAmountOut}, less than the ${flash} needed to repay`);
  }
  const calls: Call[] = [
    ...(await prepareAuthorization(p.client, p.user, p.executor)),
    {
      to: p.executor,
      data: encodeFunctionData({
        abi: leverageExecutorAbi,
        functionName: "close",
        args: [params, flash, repayAssets, repayShares, collateral, [toSwap(quote)], quote.minAmountOut],
      }),
      description: full
        ? `close long: repay all debt, withdraw ${collateral} ${p.market.collateral.symbol}`
        : `shrink long by ${(p.fraction * 100).toFixed(1)}%: repay ${repayAssets} ${p.market.loan.symbol}, withdraw ${collateral} ${p.market.collateral.symbol}`,
    },
  ];
  return { calls, quote, flash };
}
