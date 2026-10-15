import { encodeFunctionData, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import type { MarketConfig } from "../config/schema.ts";
import { prepareApproval } from "../markets/approval.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE, readMarketParams } from "../markets/morpho/adapter.ts";
import type { Call } from "../markets/types.ts";
import { quoteSwap, routersFor, type SwapQuote, type SwapSettings, type SwapToken } from "../swap/aggregator.ts";
import { leverageExecutorAbi, leverageExecutorBytecode } from "./artifact.ts";

/** Deploy a LeverageExecutor owned by the wallet's account, allowing every aggregator router on the chain. */
export async function deployExecutor(client: PublicClient, wallet: WalletClient<Transport, Chain, Account>): Promise<Address> {
  const hash = await wallet.deployContract({
    abi: leverageExecutorAbi,
    bytecode: leverageExecutorBytecode,
    args: [MORPHO_BLUE, wallet.account.address, routersFor(await client.getChainId())],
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

/** `setRouter` calls (as the owner) for the chain's aggregator routers that `executor` does not allow yet. */
export async function prepareRouters(client: PublicClient, executor: Address): Promise<Call[]> {
  const routers = routersFor(await client.getChainId());
  const allowed = await Promise.all(routers.map((r) => client.readContract({ address: executor, abi: leverageExecutorAbi, functionName: "allowedRouter", args: [r] })));
  return routers
    .filter((_, i) => !allowed[i])
    .map((router) => ({
      to: executor,
      data: encodeFunctionData({ abi: leverageExecutorAbi, functionName: "setRouter", args: [router, true] }),
      description: `allow aggregator router ${router} on executor ${executor}`,
    }));
}

/** The Morpho authorization the executor needs to act on the user's position, if not yet given. */
export async function prepareAuthorization(client: PublicClient, user: Address, executor: Address): Promise<Call[]> {
  const authorized = await client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "isAuthorized", args: [user, executor] });
  if (authorized) return [];
  return [
    {
      to: MORPHO_BLUE,
      data: encodeFunctionData({ abi: morphoBlueAbi, functionName: "setAuthorization", args: [executor, true] }),
      description: `authorize executor ${executor} on Morpho`,
    },
  ];
}

/** A quote as the executor's Swap struct. */
export const toSwap = (q: SwapQuote) => ({ router: q.router, tokenIn: q.tokenIn, amountIn: q.amountIn, data: q.data });

/**
 * The executor call with `data`; right before it is sent (see Call.refresh) its swaps are quoted again by `quote`,
 * under the same checks, and a fresh quote with issues refuses the call.
 */
function requotedCall(executor: Address, description: string, data: Hex, quote: () => Promise<{ data: Hex; issues: string[] }>): Call {
  return {
    to: executor,
    data,
    description,
    refresh: async () => {
      const q = await quote();
      if (q.issues.length) throw new Error(`re-quoted ${description} refused: ${q.issues.join("; ")}; not sent`);
      return q.data;
    },
  };
}

export interface OpenPlan {
  calls: Call[];
  quotes: SwapQuote[];
  /** Collateral the swaps are expected to return, and the least the contract will accept. */
  expectedCollateral: bigint;
  minCollateral: bigint;
  /** What `check` found wrong with the quotes; the caller must not send the calls then (see planLong). */
  issues: string[];
}

/**
 * Calls to open a leveraged long in one transaction: the executor pulls `equity` of `equityToken` from the
 * user, flash-borrows `debt` loan tokens, swaps both into collateral, supplies it and borrows `debt` back.
 * Swaps are quoted for the client's chain, and quoted again right before the open is sent (see Call.refresh);
 * `check` judges the least collateral of every quote.
 */
export async function prepareOpen(p: {
  client: PublicClient;
  market: MarketConfig;
  executor: Address;
  user: Address;
  equityToken: SwapToken;
  equity: bigint;
  debt: bigint;
  swap: SwapSettings;
  check?: (minCollateral: bigint) => string[];
}): Promise<OpenPlan> {
  const [params, chainId] = await Promise.all([readMarketParams(p.client, p.market.marketId as Hex), p.client.getChainId()]);
  const loan = { address: params.loanToken, decimals: p.market.loan.decimals };
  const collateral = { address: params.collateralToken, decimals: p.market.collateral.decimals };
  const swap = (tokenIn: SwapToken, amountIn: bigint) => quoteSwap(p.swap, { chainId, tokenIn, tokenOut: collateral, amountIn, executor: p.executor });
  const quoteOpen = async () => {
    const quotes = await Promise.all([swap(loan, p.debt), ...(p.equity > 0n ? [swap(p.equityToken, p.equity)] : [])]);
    const minCollateral = quotes.reduce((s, q) => s + q.minAmountOut, 0n);
    const data = encodeFunctionData({
      abi: leverageExecutorAbi,
      functionName: "open",
      args: [params, p.equityToken.address, p.equity, p.debt, quotes.map(toSwap), minCollateral],
    });
    return { quotes, expectedCollateral: quotes.reduce((s, q) => s + q.amountOut, 0n), minCollateral, issues: p.check?.(minCollateral) ?? [], data };
  };
  const { data, ...first } = await quoteOpen();
  const calls: Call[] = [
    ...(await prepareAuthorization(p.client, p.user, p.executor)),
    ...(await prepareApproval(p.client, p.equityToken.address, p.user, p.executor, p.equity, "equity")),
    requotedCall(p.executor, `open long: ${p.equity} equity + ${p.debt} flash-borrowed ${p.market.loan.symbol} → ${p.market.collateral.symbol}`, data, quoteOpen),
  ];
  return { calls, ...first };
}

export interface ClosePlan {
  calls: Call[];
  quote: SwapQuote;
  flash: bigint;
}

/**
 * Calls to close (`fraction` = 1) or shrink a long in one transaction: flash-borrow loan tokens, repay that
 * share of the debt, withdraw the same share of collateral, swap it back (the contract requires at least the
 * quote's minimum out) and repay the flash loan. Leftover loan tokens are returned to the user. The swap is quoted
 * for the client's chain, and again right before the close is sent (see Call.refresh); every quote must return at
 * least the flash loan and pass `check`.
 */
export async function prepareClose(p: {
  client: PublicClient;
  market: MarketConfig;
  executor: Address;
  user: Address;
  position: { collateral: bigint; debt: bigint; borrowShares: bigint };
  fraction: number;
  swap: SwapSettings;
  check?: (q: SwapQuote) => string[];
}): Promise<ClosePlan> {
  if (!(p.fraction > 0 && p.fraction <= 1)) throw new Error(`fraction must be in (0, 1], got ${p.fraction}`);
  const [params, chainId] = await Promise.all([readMarketParams(p.client, p.market.marketId as Hex), p.client.getChainId()]);
  // In millionths; a fraction that rounds to 1 is a full close (repaying "all" by assets can overshoot the shares).
  const ppm = BigInt(Math.round(p.fraction * 1e6));
  const full = ppm === 1_000_000n;
  const scale = (x: bigint) => (x * ppm) / 1_000_000n;
  const collateral = full ? p.position.collateral : scale(p.position.collateral);
  const repayAssets = full ? 0n : scale(p.position.debt);
  const repayShares = full ? p.position.borrowShares : 0n;
  // A full repay by shares owes a little more interest by the time it lands; flash a 0.1% buffer.
  const flash = full ? p.position.debt + p.position.debt / 1000n + 1n : repayAssets;
  const quoteClose = async () => {
    const quote = await quoteSwap(p.swap, {
      chainId,
      tokenIn: { address: params.collateralToken, decimals: p.market.collateral.decimals },
      tokenOut: { address: params.loanToken, decimals: p.market.loan.decimals },
      amountIn: collateral,
      executor: p.executor,
    });
    const issues = p.check?.(quote) ?? [];
    if (quote.minAmountOut < flash) issues.unshift(`swapping ${collateral} collateral returns at least ${quote.minAmountOut}, less than the ${flash} needed to repay`);
    const data = encodeFunctionData({
      abi: leverageExecutorAbi,
      functionName: "close",
      args: [params, flash, repayAssets, repayShares, collateral, [toSwap(quote)], quote.minAmountOut],
    });
    return { quote, issues, data };
  };
  const first = await quoteClose();
  if (first.issues.length) throw new Error(`${first.issues.join("; ")}; nothing sent`);
  const description = full
    ? `close long: repay all debt, withdraw ${collateral} ${p.market.collateral.symbol}`
    : `shrink long by ${(p.fraction * 100).toFixed(1)}%: repay ${repayAssets} ${p.market.loan.symbol}, withdraw ${collateral} ${p.market.collateral.symbol}`;
  const calls = [...(await prepareAuthorization(p.client, p.user, p.executor)), requotedCall(p.executor, description, first.data, quoteClose)];
  return { calls, quote: first.quote, flash };
}

export interface SwapPlan {
  calls: Call[];
  quote: SwapQuote;
}

/**
 * Calls to swap `amountIn` of the user's `tokenIn` into `tokenOut` through the executor, e.g. USDT ↔ USDC around a
 * bridge transfer: approve the executor, which pulls the input, swaps it through an allow-listed router, requires
 * the quote's minimum and sends everything back. The minimum may fall at most `maxDeviationBps` below `fairOut`
 * (default: the input at 1:1, for stablecoins), checked on the first quote and on the re-quote right before
 * sending (see Call.refresh).
 */
export async function prepareSwap(p: {
  client: PublicClient;
  executor: Address;
  user: Address;
  tokenIn: SwapToken & { symbol: string };
  tokenOut: SwapToken & { symbol: string };
  amountIn: bigint;
  swap: SwapSettings;
  maxDeviationBps: number;
  fairOut?: bigint;
}): Promise<SwapPlan> {
  const chainId = await p.client.getChainId();
  const fairOut = p.fairOut ?? (p.amountIn * 10n ** BigInt(p.tokenOut.decimals)) / 10n ** BigInt(p.tokenIn.decimals);
  const floor = (fairOut * BigInt(10_000 - p.maxDeviationBps)) / 10_000n;
  const quoteThis = async () => {
    const quote = await quoteSwap(p.swap, { chainId, tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: p.amountIn, executor: p.executor });
    const issues =
      quote.minAmountOut < floor
        ? [`swapping ${p.amountIn} ${p.tokenIn.symbol} may return ${quote.minAmountOut} ${p.tokenOut.symbol}, below ${floor} (${p.maxDeviationBps} bps under its fair value ${fairOut})`]
        : [];
    const data = encodeFunctionData({ abi: leverageExecutorAbi, functionName: "swap", args: [[toSwap(quote)], p.tokenOut.address, quote.minAmountOut] });
    return { quote, issues, data };
  };
  const first = await quoteThis();
  if (first.issues.length) throw new Error(`${first.issues.join("; ")}; nothing sent`);
  const calls = [
    ...(await prepareApproval(p.client, p.tokenIn.address, p.user, p.executor, p.amountIn, p.tokenIn.symbol)),
    requotedCall(p.executor, `swap ${p.amountIn} ${p.tokenIn.symbol} base units → ${p.tokenOut.symbol}`, first.data, quoteThis),
  ];
  return { calls, quote: first.quote };
}
