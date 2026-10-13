import { getAddress, type Address, type Hex } from "viem";

/** KyberSwap MetaAggregationRouterV2; the API must return this router or the quote is rejected. */
export const KYBERSWAP_ROUTER: Address = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const API = "https://aggregator-api.kyberswap.com";
const CHAIN_SLUGS: Record<number, string> = { 1: "ethereum", 8453: "base" };

export interface SwapRequest {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  /** Address that holds tokenIn and calls the router (our executor contract). */
  sender: Address;
  recipient: Address;
  /** Max slippage in basis points, e.g. 50 = 0.5%. */
  slippageBps: number;
  /** KyberSwap source ids to route around. */
  excludedSources?: string[];
}

export interface SwapQuote {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  /** Lowest output the router will accept. */
  minAmountOut: bigint;
  router: Address;
  data: Hex;
  gas: bigint;
  amountInUsd: number;
  amountOutUsd: number;
}

async function kyber<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { "content-type": "application/json", "x-client-id": "leveraged-funding-arbitrage", ...init?.headers },
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json()) as { code: number; message: string; data: T };
  if (!res.ok || body.code !== 0) throw new Error(`KyberSwap ${path.split("?")[0]}: ${res.status} ${body.message}`);
  return body.data;
}

/** Quote a swap and build router calldata for it. */
export async function buildSwap(r: SwapRequest): Promise<SwapQuote> {
  const chain = CHAIN_SLUGS[r.chainId];
  if (!chain) throw new Error(`KyberSwap: chain ${r.chainId} not supported`);
  const { routeSummary } = await kyber<{ routeSummary: Record<string, unknown> }>(
    `/${chain}/api/v1/routes?tokenIn=${r.tokenIn}&tokenOut=${r.tokenOut}&amountIn=${r.amountIn}` +
      (r.excludedSources?.length ? `&excludedSources=${r.excludedSources.join(",")}` : ""),
  );
  const built = await kyber<{ amountIn: string; amountOut: string; amountInUsd: string; amountOutUsd: string; gas: string; data: Hex; routerAddress: string }>(
    `/${chain}/api/v1/route/build`,
    { method: "POST", body: JSON.stringify({ routeSummary, sender: r.sender, recipient: r.recipient, slippageTolerance: r.slippageBps }) },
  );
  const router = getAddress(built.routerAddress);
  if (router !== KYBERSWAP_ROUTER) throw new Error(`KyberSwap returned unexpected router ${router}`);
  if (BigInt(built.amountIn) !== r.amountIn) throw new Error(`KyberSwap built amountIn ${built.amountIn}, requested ${r.amountIn}`);
  const amountOut = BigInt(built.amountOut);
  return {
    tokenIn: r.tokenIn,
    tokenOut: r.tokenOut,
    amountIn: r.amountIn,
    amountOut,
    minAmountOut: (amountOut * BigInt(10_000 - r.slippageBps)) / 10_000n,
    router,
    data: built.data,
    gas: BigInt(built.gas),
    amountInUsd: Number(built.amountInUsd),
    amountOutUsd: Number(built.amountOutUsd),
  };
}
