import { marketExecutionTerms, setExecutionTerms, withExecutionTerms, type ExecutionTerms } from "../markets/execution-terms.ts";
import { encodeFunctionData, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import type { TxFees } from "../chain/send.ts";
import type { MarketConfig } from "../config/schema.ts";
import type { LongResizer, ShrinkKeep } from "../engine/types.ts";
import { prepareApproval } from "../markets/approval.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE, readMarketParams, withInterestBuffer } from "../markets/morpho/adapter.ts";
import { MORPHO_ACCRUAL_GAS_HEADROOM } from "../markets/morpho/gas.ts";
import type { Call } from "../markets/types.ts";
import { quoteSwap, routersFor, type SwapQuote, type SwapSettings, type SwapToken } from "../swap/aggregator.ts";
import { attachQuotes, type SwapQuoteEvidence } from "../log/telemetry.ts";
import { leverageExecutorAbi, leverageExecutorBytecode } from "./artifact.ts";

/**
 * Deploy a LeverageExecutor owned by the wallet's account, allowing every aggregator router on the chain; `fees` (a fork
 * rehearsal's, cli/venue.ts forkFees) or the wallet's own estimate.
 */
export async function deployExecutor(client: PublicClient, wallet: WalletClient<Transport, Chain, Account>, fees?: () => Promise<TxFees>): Promise<Address> {
  const hash = await wallet.deployContract({
    abi: leverageExecutorAbi,
    bytecode: leverageExecutorBytecode,
    args: [MORPHO_BLUE, wallet.account.address, routersFor(await client.getChainId())],
    ...(fees && (await fees())),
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
    withExecutionTerms({
      to: MORPHO_BLUE,
      data: encodeFunctionData({ abi: morphoBlueAbi, functionName: "setAuthorization", args: [executor, true] }),
      description: `authorize executor ${executor} on Morpho`,
    }, { kind: "morpho-authorization", owner: user, executor, authorized: true }),
  ];
}

/** A quote as the executor's Swap struct. */
export const toSwap = (q: SwapQuote) => ({ router: q.router, tokenIn: q.tokenIn, amountIn: q.amountIn, data: q.data });

/**
 * The executor call with `data`; right before it is sent (see Call.refresh) its swaps are quoted again by `quote`,
 * under the same checks. A fresh quote with issues refuses the call; an accepted one goes to `accepted`, which updates
 * the plan, so that once the call is sent the plan describes it as signed.
 */
function requotedCall<Q extends { data: Hex; issues: string[] }>(executor: Address, description: string, data: Hex, quote: () => Promise<Q>, accepted: (q: Q) => void, accrues = false, evidence?: () => SwapQuoteEvidence[], execution?: { initial: ExecutionTerms; refreshed(q: Q): ExecutionTerms }): Call {
  const call: Call = {
    to: executor,
    data,
    description,
    ...(accrues && { gasHeadroom: MORPHO_ACCRUAL_GAS_HEADROOM }),
    refresh: async () => {
      const q = await quote();
      if (q.issues.length) throw new Error(`re-quoted ${description} refused: ${q.issues.join("; ")}; not sent`);
      const terms = execution?.refreshed(q);
      accepted(q);
      if (terms) setExecutionTerms(call, executor, q.data, terms);
      return q.data;
    },
  };
  if (execution) setExecutionTerms(call, executor, data, execution.initial);
  if (evidence) attachQuotes(call, evidence);
  return call;
}

/** Deliberately excludes router calldata, fallback error messages and service URLs. */
function quoteEvidence(q: SwapQuote, tokenInDecimals: number, tokenOutDecimals: number, slippageBps: number): SwapQuoteEvidence {
  return { aggregator: q.aggregator, via: q.via, tokenIn: q.tokenIn, tokenOut: q.tokenOut, tokenInDecimals, tokenOutDecimals,
    amountIn: String(q.amountIn), amountOut: String(q.amountOut), minAmountOut: String(q.minAmountOut), gasEstimate: String(q.gasEstimate), slippageBps };
}

function swapExecutionTerms(q: SwapQuote, tokenInDecimals: number, tokenOutDecimals: number) {
  return { router: q.router, spender: q.spender, tokenIn: { address: q.tokenIn, decimals: tokenInDecimals }, tokenOut: { address: q.tokenOut, decimals: tokenOutDecimals },
    amountIn: String(q.amountIn), quotedAmountOut: String(q.amountOut), minAmountOut: String(q.minAmountOut) };
}

/** Updated by the re-quote right before the open is sent (see requotedCall): once sent, it describes the signed open. */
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
  p = { ...p, market: structuredClone(p.market), equityToken: structuredClone(p.equityToken), swap: { ...p.swap } };
  const [params, chainId] = await Promise.all([readMarketParams(p.client, p.market.marketId as Hex), p.client.getChainId()]);
  const loan = { address: params.loanToken, decimals: p.market.loan.decimals };
  const collateral = { address: params.collateralToken, decimals: p.market.collateral.decimals };
  const swap = (tokenIn: SwapToken, amountIn: bigint) => quoteSwap(p.swap, { chainId, tokenIn, tokenOut: collateral, amountIn, executor: p.executor });
  const execution = (q: { quotes: SwapQuote[]; minCollateral: bigint }): ExecutionTerms => ({ kind: "executor-open", market: marketExecutionTerms(p.market, params),
    owner: p.user, equityToken: { address: p.equityToken.address, decimals: p.equityToken.decimals }, equity: String(p.equity), debt: String(p.debt),
    minCollateral: String(q.minCollateral), swaps: q.quotes.map(x => swapExecutionTerms(x, x.tokenIn.toLowerCase() === loan.address.toLowerCase() ? loan.decimals : p.equityToken.decimals, collateral.decimals)) });
  const quoteOpen = async () => {
    const quotes = structuredClone(await Promise.all([swap(loan, p.debt), ...(p.equity > 0n ? [swap(p.equityToken, p.equity)] : [])]));
    const minCollateral = quotes.reduce((s, q) => s + q.minAmountOut, 0n);
    const data = encodeFunctionData({
      abi: leverageExecutorAbi,
      functionName: "open",
      args: [params, p.equityToken.address, p.equity, p.debt, quotes.map(toSwap), minCollateral],
    });
    const builder = execution({ quotes, minCollateral });
    return { quotes, expectedCollateral: quotes.reduce((s, q) => s + q.amountOut, 0n), minCollateral, builder, issues: p.check?.(minCollateral) ?? [], data };
  };
  const { data, builder, ...first } = await quoteOpen();
  const plan: OpenPlan = { calls: [], ...first };

  plan.calls = [
    ...(await prepareAuthorization(p.client, p.user, p.executor)),
    ...(await prepareApproval(p.client, p.equityToken.address, p.user, p.executor, p.equity, "equity")),
    requotedCall<Awaited<ReturnType<typeof quoteOpen>>>(p.executor, `open long: ${p.equity} equity + ${p.debt} flash-borrowed ${p.market.loan.symbol} → ${p.market.collateral.symbol}`, data, quoteOpen, (q) =>
      Object.assign(plan, { quotes: q.quotes, expectedCollateral: q.expectedCollateral, minCollateral: q.minCollateral }),
      true,
      () => plan.quotes.map(q => quoteEvidence(q, q.tokenIn.toLowerCase() === loan.address.toLowerCase() ? loan.decimals : p.equityToken.decimals, collateral.decimals, p.swap.slippageBps)),
      { initial: builder, refreshed: q => q.builder },
    ),
  ];
  return plan;
}

/**
 * A close's calls, and its swap's quote with the terms derived from it. The re-quote right before the close is sent
 * replaces the quote and the terms (see requotedCall): once sent, they describe the signed close.
 */
export interface ClosePlan {
  calls: Call[];
  quote: SwapQuote;
  flash: bigint;
  /** The debt repaid: `repayAssets` loan base units, or all of it by shares when `repayShares` > 0. */
  repayAssets: bigint;
  repayShares: bigint;
  /** What the close leaves in the wallet at least, beside the swap's surplus over its minimum: closeKeeps (a shrink's keep). */
  kept: bigint;
}

/** What one close call repays, given its swap's quote. */
export type CloseTerms = Pick<ClosePlan, "flash" | "repayAssets" | "repayShares">;

/**
 * What a signed close leaves in the wallet at least: minLoanOut − flash, or nothing. The contract reverts unless the
 * swap returns out ≥ minLoanOut; the repay takes at most `flash` (repayAssets, or the debt by shares under its flash
 * of debt + 0.1%) and Morpho takes the flash loan back, so out − repaid ≥ minLoanOut − flash is swept to the owner. A
 * shrink that keeps (keepTerms) is staged by it (expect.ts keptBy, from the calldata).
 */
export const closeKeeps = (flash: bigint, minLoanOut: bigint): bigint => (minLoanOut > flash ? minLoanOut - flash : 0n);

/**
 * The executor `close` call selling `collateral` (see prepareClose and prepareShrink): the swap is quoted, `terms`
 * sets the flash loan and the repayment from the quote, `check` judges it, and the same happens again right before
 * the call is sent (see Call.refresh). Throws on the first quote's issues.
 */
async function prepareCloseCall(p: {
  client: PublicClient;
  market: MarketConfig;
  executor: Address;
  user: Address;
  collateral: bigint;
  swap: SwapSettings;
  check?: (q: SwapQuote) => string[];
  /** The terms for a quote, and what is wrong with it. */
  terms: (q: SwapQuote) => CloseTerms & { issues: string[] };
  describe: (t: CloseTerms & Pick<ClosePlan, "kept">) => string;
}): Promise<ClosePlan> {
  p = { ...p, market: structuredClone(p.market), swap: { ...p.swap } };
  const [params, chainId] = await Promise.all([readMarketParams(p.client, p.market.marketId as Hex), p.client.getChainId()]);
  const execution = (q: CloseTerms & { quote: SwapQuote; kept: bigint }): ExecutionTerms => ({ kind: "executor-close", market: marketExecutionTerms(p.market, params), owner: p.user,
    collateral: String(p.collateral), flash: String(q.flash), repayAssets: String(q.repayAssets), repayShares: String(q.repayShares),
    minLoanOut: String(q.quote.minAmountOut), guaranteedKeep: String(q.kept), swaps: [swapExecutionTerms(q.quote, p.market.collateral.decimals, p.market.loan.decimals)] });
  const quoteClose = async () => {
    const quoted = await quoteSwap(p.swap, {
      chainId,
      tokenIn: { address: params.collateralToken, decimals: p.market.collateral.decimals },
      tokenOut: { address: params.loanToken, decimals: p.market.loan.decimals },
      amountIn: p.collateral,
      executor: p.executor,
    });
    const quote = structuredClone(quoted);
    const { issues: wrong, ...terms } = p.terms(structuredClone(quote));
    const issues = [...wrong, ...(p.check?.(structuredClone(quote)) ?? [])];
    // minLoanOut is the quote's minimum for every close (a keeping shrink's too: keepTerms).
    const data = encodeFunctionData({
      abi: leverageExecutorAbi,
      functionName: "close",
      args: [params, terms.flash, terms.repayAssets, terms.repayShares, p.collateral, [toSwap(quote)], quote.minAmountOut],
    });
    const planned = { quote, ...terms, kept: closeKeeps(terms.flash, quote.minAmountOut) };
    return { planned, builder: execution(planned), issues, data };
  };
  const first = await quoteClose();
  if (first.issues.length) throw new Error(`${first.issues.join("; ")}; nothing sent`);
  const plan: ClosePlan = { calls: [], ...first.planned };

  plan.calls = [
    ...(await prepareAuthorization(p.client, p.user, p.executor)),
    requotedCall(p.executor, p.describe(first.planned), first.data, quoteClose, (q) => Object.assign(plan, q.planned), true,
      () => [quoteEvidence(plan.quote, p.market.collateral.decimals, p.market.loan.decimals, p.swap.slippageBps)],
      { initial: first.builder, refreshed: q => q.builder }),
  ];
  return plan;
}

/**
 * Calls to close (`fraction` = 1) or shrink a long in one transaction: flash-borrow loan tokens, repay that
 * share of the debt, withdraw the same share of collateral, swap it back (the contract requires at least the
 * quote's minimum out) and repay the flash loan. Leftover loan tokens are returned to the user. The swap is quoted
 * for the client's chain, and again right before the close is sent (see Call.refresh); every quote must return at
 * least the flash loan and pass `check`. To shrink by an amount with every proceed repaying debt, see prepareShrink.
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
  // In millionths; a fraction that rounds to 1 is a full close (repaying "all" by assets can overshoot the shares).
  const ppm = BigInt(Math.round(p.fraction * 1e6));
  const full = ppm === 1_000_000n;
  const scale = (x: bigint) => (x * ppm) / 1_000_000n;
  const collateral = full ? p.position.collateral : scale(p.position.collateral);
  const repayAssets = full ? 0n : scale(p.position.debt);
  const repayShares = full ? p.position.borrowShares : 0n;
  // A full repay by shares owes a little more interest by the time it lands; flash a 0.1% buffer.
  const flash = full ? withInterestBuffer(p.position.debt) : repayAssets;
  return prepareCloseCall({
    ...p,
    collateral,
    terms: (q) => ({
      flash,
      repayAssets,
      repayShares,
      issues: q.minAmountOut < flash ? [`swapping ${collateral} collateral returns at least ${q.minAmountOut}, less than the ${flash} needed to repay`] : [],
    }),
    describe: () =>
      full
        ? `close long: repay all debt, withdraw ${collateral} ${p.market.collateral.symbol}`
        : `shrink long by ${(p.fraction * 100).toFixed(1)}%: repay ${repayAssets} ${p.market.loan.symbol}, withdraw ${collateral} ${p.market.collateral.symbol}`,
  });
}

/**
 * LongResizer.prepareGrow: grow the long with the executor's `open`, flash-borrowing `debt` loan base units and
 * swapping them, plus `equity` (default 0) pulled from the wallet, into at least the quotes' minimum collateral,
 * supplied for the user, then borrowing `debt` back. Zero equity needs room under the LLTV, so opening from no
 * collateral (goal start) takes equity: the wallet's USDC, the market's deposit asset (P6b: the start opens from the
 * stablecoin it was funded and split with; on Base it is the loan token itself, on the wstETH/USDT market it is USDC,
 * swapped on its own route and valued 1:1 with the loan token, as P6's open did). `check` (buyOracleCheck) is
 * required: it judges the first quote and the re-quote right before the open is sent.
 */
export async function prepareGrow(p: Parameters<LongResizer["prepareGrow"]>[0]): Promise<OpenPlan> {
  const equity = p.equity ?? 0n;
  if (p.debt <= 0n) throw new Error(`grow long: debt must be positive (Morpho refuses an empty flash loan), got ${p.debt}`);
  if (equity < 0n) throw new Error(`grow long: equity must not be negative, got ${equity}`);
  const { depositAsset, loan } = p.market;
  if (equity > 0n && depositAsset.decimals !== loan.decimals) throw new Error(`grow long: equity in ${depositAsset.symbol} (${depositAsset.decimals} decimals) cannot stand 1:1 for ${loan.symbol} (${loan.decimals})`);
  return prepareOpen({ ...p, equityToken: { address: depositAsset.address, decimals: depositAsset.decimals }, equity });
}

/**
 * LongResizer.prepareShrink: sell exactly `collateral` base units with the executor's `close`, every proceed the quote
 * guarantees repaying debt: flash = repayAssets = the quote's minimum out while it is below `position.debt`, so only
 * the swap's surplus over its minimum reaches the wallet (prepareClose with a fraction returns about a quarter). From
 * the debt up, all of it is repaid by shares (borrowShares, read here) on a flash of the debt plus 0.1%, as in a full
 * close, and the rest reaches the wallet; the remaining collateral stays (shrinkTerms). With `keep` (a rise's re-centre)
 * the close repays that much less and leaves it in the wallet (keepTerms). The terms are derived again from the
 * re-quote right before the close is sent (the ClosePlan then describes the signed close). `check` (sellOracleCheck) is
 * required: the terms put no floor under the price.
 */
export async function prepareShrink(p: Parameters<LongResizer["prepareShrink"]>[0]): Promise<ClosePlan> {
  const { collateral, position, market } = p;
  if (collateral <= 0n) throw new Error(`shrink long: collateral to sell must be positive, got ${collateral}`);
  if (collateral > position.collateral) throw new Error(`shrink long: cannot sell ${collateral} ${market.collateral.symbol} base units of a position holding ${position.collateral}`);
  // Only this wallet's own repays and borrows move its shares (one writer), so one read serves every re-quote.
  const [, borrowShares] = await p.client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [market.marketId as Hex, p.user] });
  // The close always repays, and Morpho refuses a repay of nothing.
  if (borrowShares === 0n) throw new Error("shrink long: the long has no debt to repay; the executor's close cannot sell collateral alone");
  if (p.fullRepayment) {
    if (collateral !== position.collateral || p.keep) throw new Error("full close requires all supplied collateral and no kept proceeds");
    return prepareClose({ ...p, position: { ...position, borrowShares }, fraction: 1 });
  }
  if (p.keep && (p.keep.amount < 0n || p.keep.minRepay <= 0n)) throw new Error(`shrink long: keep ${p.keep.amount} with a least repay of ${p.keep.minRepay}: the kept amount must not be negative, the repay positive`);
  return prepareCloseCall({
    ...p,
    terms: (q) => ({
      ...keepTerms(q.minAmountOut, position.debt, borrowShares, p.keep),
      issues: q.minAmountOut === 0n ? [`selling ${collateral} collateral is quoted to return nothing`] : [],
    }),
    describe: (t) =>
      `shrink long: sell ${collateral} ${market.collateral.symbol} base units, ` +
      (t.repayShares > 0n
        ? `repay all the debt (the rest of the quote's minimum to the wallet)`
        : t.kept > 0n
          ? `repay ${t.repayAssets} ${market.loan.symbol}, keep ${t.kept} for the bridge (the quote's minimum less it)`
          : `repay ${t.repayAssets} ${market.loan.symbol} (all the quote's minimum)`),
  });
}

/**
 * What a shrink selling for at least `minOut` repays when it keeps `keep` (a rise's re-centre: the shrink and the
 * borrow after it, in one close). It keeps k = min(keep.amount, maxDebt − (debt − minOut), minOut − minRepay): the debt
 * after it, debt − (minOut − k), at most maxDebt (as the borrow after a shrink is capped on the fresh oracle, which also
 * keeps the close's withdrawal, made before its swap on the debt less repayAssets, healthy), and the close still
 * repaying minRepay (policy.ts MIN_KEEP_REPAY_USD: Morpho reverts a flash loan or a repay of nothing). Then flash =
 * repayAssets = minOut − k, the call's minLoanOut the quote's minOut as every shrink's (prepareCloseCall), so at the
 * slippage bound (the swap returning exactly minOut, the least the contract accepts):
 * - the flash loan is repaid: out ≥ minOut > repayAssets = flash, and the repay spent the flash loan itself;
 * - the wallet gets out − repayAssets ≥ k: no tolerance is taken off k; above the bound, k plus the swap's surplus over
 *   its minimum. That is the shrink's and a borrow of k's (minOut repaid, then k borrowed): debt D − minOut + k, the
 *   wallet the surplus + k. The bridge then sends what is staged, k (closeKeeps: minLoanOut − flash, read back off the
 *   calldata by expect.ts keptBy), never more than its plan.
 * k < keep.amount where the quote's minimum less the least repay is short of it (a pure rise sells about what it
 * bridges: k ≈ keep less the sale's slippage and costs and minRepay). Against the shrink and a borrow of keep.amount
 * (capped at maxDebt as here): the same collateral and wallet surplus, the debt and the USDC bridged lower by
 * min(keep.amount, maxDebt − (debt − minOut)) − k, at most keep.amount − k. Nothing to keep (k ≤ 0, or no keep), or a
 * repay reaching the debt: shrinkTerms (the latter repays all the debt by shares and leaves at least minOut − flash,
 * which closeKeeps also counts).
 */
export function keepTerms(minOut: bigint, debt: bigint, borrowShares: bigint, keep: ShrinkKeep | undefined): CloseTerms {
  let k = keep?.amount ?? 0n;
  if (keep?.maxDebt !== undefined && keep.maxDebt - debt + minOut < k) k = keep.maxDebt - debt + minOut;
  if (keep && minOut - keep.minRepay < k) k = minOut - keep.minRepay;
  if (k <= 0n || minOut - k >= debt) return shrinkTerms(minOut, debt, borrowShares);
  return { flash: minOut - k, repayAssets: minOut - k, repayShares: 0n };
}

/**
 * What a shrink selling for at least `minOut` repays: all of it while it is below `debt` (flash = repayAssets = minOut);
 * from the debt up, all the debt by its `borrowShares` (repaying the whole debt by assets could round to more shares
 * than the user owes), on a flash of the debt plus the interest buffer, the rest of the proceeds to the wallet.
 */
export function shrinkTerms(minOut: bigint, debt: bigint, borrowShares: bigint): CloseTerms {
  const all = minOut >= debt;
  return { flash: all ? withInterestBuffer(debt) : minOut, repayAssets: all ? 0n : minOut, repayShares: all ? borrowShares : 0n };
}

/** The resize API the engine's ensureLong uses (engine/types.ts LongResizer). */
export const longResizer: LongResizer = { prepareGrow, prepareShrink,
  prepareWalletSale: async p => {
    // The oracle belongs to this Morpho market; reject mismatched configured tokens before approval.
    marketExecutionTerms(p.market, await readMarketParams(p.client, p.market.marketId as Hex));
    return prepareSwap({ ...p, tokenIn: p.market.collateral, tokenOut: p.market.loan });
  },
};

/** Updated by the re-quote right before the swap is sent (see requotedCall): once sent, `quote` is the signed one. */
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
  p = { ...p, tokenIn: { ...p.tokenIn }, tokenOut: { ...p.tokenOut }, swap: { ...p.swap } };
  if (p.amountIn <= 0n || !Number.isInteger(p.maxDeviationBps) || p.maxDeviationBps < 0 || p.maxDeviationBps >= 10000) throw new Error("swap: invalid amount or deviation");
  const chainId = await p.client.getChainId();
  const fairOut = p.fairOut ?? (p.amountIn * 10n ** BigInt(p.tokenOut.decimals)) / 10n ** BigInt(p.tokenIn.decimals);
  const floor = (fairOut * BigInt(10_000 - p.maxDeviationBps)) / 10_000n;
  const quoteThis = async () => {
    const quote = await quoteSwap(p.swap, { chainId, tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: p.amountIn, executor: p.executor });
    const issues =
      quote.minAmountOut <= 0n || quote.minAmountOut < floor
        ? [`swapping ${p.amountIn} ${p.tokenIn.symbol} may return ${quote.minAmountOut} ${p.tokenOut.symbol}, below ${floor} (${p.maxDeviationBps} bps under its fair value ${fairOut})`]
        : [];
    const data = encodeFunctionData({ abi: leverageExecutorAbi, functionName: "swap", args: [[toSwap(quote)], p.tokenOut.address, quote.minAmountOut] });
    const builder: ExecutionTerms = { kind: "executor-swap", owner: p.user, tokenOut: { address: p.tokenOut.address, decimals: p.tokenOut.decimals },
      minAmountOut: String(quote.minAmountOut), fairOut: String(fairOut), maxDeviationBps: p.maxDeviationBps, swaps: [swapExecutionTerms(quote, p.tokenIn.decimals, p.tokenOut.decimals)] };
    return { quote, issues, data, builder };
  };
  const first = await quoteThis();
  if (first.issues.length) throw new Error(`${first.issues.join("; ")}; nothing sent`);
  const plan: SwapPlan = { calls: [], quote: first.quote };
  plan.calls = [
    ...(await prepareApproval(p.client, p.tokenIn.address, p.user, p.executor, p.amountIn, p.tokenIn.symbol)),
    requotedCall(p.executor, `swap ${p.amountIn} ${p.tokenIn.symbol} base units → ${p.tokenOut.symbol}`, first.data, quoteThis, (q) => (plan.quote = q.quote), false,
      () => [quoteEvidence(plan.quote, p.tokenIn.decimals, p.tokenOut.decimals, p.swap.slippageBps)],
      { initial: first.builder, refreshed: q => q.builder }),
  ];
  return plan;
}
