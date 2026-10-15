import { quote as quoteInProcess, quoteViaService, type AggregatorName, type QuoteRequest, type QuoteResult, type Route } from "aggregator-service";
import { isAddressEqual, type Address } from "viem";
import type { Config } from "../config/schema.ts";

/**
 * The router (call target = spender) of every aggregator aggregator-service may return, per chain; the executor
 * allow-lists all of them. Each was checked on both chains by aggregator-service (2026-10-15), which pins the same
 * addresses: a unit test compares this table with its exported ROUTERS, so a dependency bump cannot change the
 * executor's allow-list unnoticed.
 */
const ROUTER_ADDRESSES = {
  kyberswap: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", // MetaAggregationRouterV2
  paraswap: "0x6A000F20005980200259B80c5102003040001068", // Augustus v6.2
  zerox: "0x0000000000001fF3684f28c67538d4D072C22734", // AllowanceHolder (Cancun); the service passes only its calls to 0x's genuine Settler
  oneinch: "0x111111125421cA6dc452d289314280a0f8842A65", // AggregationRouterV6
} as const satisfies Record<AggregatorName, Address>;
export const ROUTERS: Record<number, Record<AggregatorName, Address>> = { 1: ROUTER_ADDRESSES, 8453: ROUTER_ADDRESSES };

/** Every aggregator router on `chainId`, for the executor's allow-list. */
export function routersFor(chainId: number): Address[] {
  const routers = ROUTERS[chainId];
  if (!routers) throw new Error(`no aggregator routers known for chain ${chainId}`);
  return Object.values(routers);
}

/** How long the local service gets before the quote is made in-process (it answers within its 8 s per-aggregator limit). */
const SERVICE_TIMEOUT_MS = 10_000;

export interface SwapSettings {
  /** The local aggregator-service; when it does not answer, the same quoter runs in-process. */
  serviceUrl: string;
  /** Max slippage in basis points, e.g. 50 = 0.5%. */
  slippageBps: number;
  /** Ask only these aggregators (default: every one enabled). */
  aggregators?: AggregatorName[];
  /**
   * Fork only: quote every swap with this instead of the aggregators (src/fork/scripted.ts, through the fork's
   * MockRouter at the scripted price). Only a mode "fork" venue gets it (cli/venue.ts `venueSwap`); modes testnet
   * and live refuse it.
   */
  scripted?: ScriptedQuoter;
}

/**
 * A stand-in for the aggregators on a fork (src/fork/scripted.ts): routes through its own `router`, which only a
 * fork's executor allow-lists.
 */
export interface ScriptedQuoter {
  /** The call target and spender of every route it returns. */
  readonly router: Address;
  quote(req: QuoteRequest): Promise<SwapQuote>;
}

export const swapSettings = (config: Config): SwapSettings => ({ serviceUrl: config.execution.swapServiceUrl, slippageBps: config.execution.slippageBps });

export interface SwapToken {
  address: Address;
  decimals: number;
}

export interface SwapRequest {
  chainId: number;
  tokenIn: SwapToken;
  tokenOut: SwapToken;
  amountIn: bigint;
  /** The executor contract: it holds tokenIn, calls the router and receives tokenOut. */
  executor: Address;
}

/**
 * A route the executor can run, and who quoted it: the service, the library in-process when the service did not
 * answer, or on a fork the scripted quoter (aggregator "scripted").
 */
export type SwapQuote = Omit<Route, "aggregator"> & { aggregator: AggregatorName | "scripted"; via: "service" | "library" | "scripted"; fallbackReason?: string };

/**
 * The quote request: the executor is sender and recipient, and the decimals are always given (ParaSwap needs them
 * for tokens outside its list, USDC and cbBTC on Base among them). RFQ/PMM and other off-chain-priced sources are
 * excluded by aggregator-service itself.
 */
export function quoteRequest(s: SwapSettings, r: SwapRequest): QuoteRequest {
  return {
    chainId: r.chainId,
    tokenIn: r.tokenIn.address,
    tokenOut: r.tokenOut.address,
    amountIn: r.amountIn,
    sender: r.executor,
    recipient: r.executor,
    slippageBps: s.slippageBps,
    tokenInDecimals: r.tokenIn.decimals,
    tokenOutDecimals: r.tokenOut.decimals,
    ...(s.aggregators && { aggregators: s.aggregators }),
  };
}

/**
 * The best-ranked route the executor can run: through its aggregator's allow-listed router, approving that same
 * address, for exactly the requested tokens and amount. aggregator-service checks more (calldata decoded, minimum
 * consistent); this re-checks what the executor relies on, as the service is another process. Throws with each
 * aggregator's reason when no route qualifies.
 */
export function selectRoute(req: QuoteRequest, result: QuoteResult): Route {
  const usable = (r: Route) => {
    const router = ROUTERS[req.chainId]?.[r.aggregator];
    return (
      router !== undefined && isAddressEqual(r.router, router) && isAddressEqual(r.spender, router) && r.value === 0n &&
      isAddressEqual(r.tokenIn, req.tokenIn) && isAddressEqual(r.tokenOut, req.tokenOut) && r.amountIn === req.amountIn
    );
  };
  const route = result.routes.find(usable);
  if (route) return route;
  const reasons = [
    ...result.routes.map((r) => `${r.aggregator}: route through ${r.router} not usable by the executor`),
    ...result.skipped.map((s) => `${s.aggregator}: ${s.reason}`),
  ];
  throw new Error(`no swap route for ${req.amountIn} of ${req.tokenIn} → ${req.tokenOut} on chain ${req.chainId}${reasons.length ? `: ${reasons.join("; ")}` : ""}`);
}

/** An error's message, with the cause undici hides behind "fetch failed" (e.g. ECONNREFUSED: the service is not running). */
const reason = (err: unknown) => {
  const { message, cause } = err as Error & { cause?: { code?: string } };
  return cause?.code ? `${message} (${cause.code})` : message;
};

/**
 * Quote a swap for the executor through the local aggregator-service, or in-process with the same library when the
 * service is down, slow, failing or has no usable route, so a swap (an emergency included) never depends on a second
 * process. `local` is the in-process quoter (replaced in tests). With `s.scripted` (a fork only) that quoter answers
 * instead, and no aggregator is asked.
 */
export async function quoteSwap(s: SwapSettings, r: SwapRequest, local: (req: QuoteRequest) => Promise<QuoteResult> = quoteInProcess): Promise<SwapQuote> {
  const req = quoteRequest(s, r);
  if (s.scripted) return checkScripted(req, s.scripted.router, await s.scripted.quote(req));
  try {
    return { ...selectRoute(req, await quoteViaService(s.serviceUrl, req, SERVICE_TIMEOUT_MS)), via: "service" };
  } catch (err) {
    return { ...selectRoute(req, await local(req)), via: "library", fallbackReason: reason(err) };
  }
}

/** The scripted quoter's route, held to what the executor relies on, as selectRoute holds the aggregators'. */
function checkScripted(req: QuoteRequest, router: Address, q: SwapQuote): SwapQuote {
  const ok =
    q.aggregator === "scripted" && q.via === "scripted" && isAddressEqual(q.router, router) && isAddressEqual(q.spender, router) && q.value === 0n &&
    isAddressEqual(q.tokenIn, req.tokenIn) && isAddressEqual(q.tokenOut, req.tokenOut) && q.amountIn === req.amountIn && q.minAmountOut <= q.amountOut;
  if (!ok) throw new Error(`the scripted quoter returned a route the executor cannot use for ${req.amountIn} of ${req.tokenIn} → ${req.tokenOut}`);
  return q;
}
