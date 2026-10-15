/**
 * The scripted quoter (fork only): every swap is routed through the fork's MockRouter (contracts/test/MockRouter.sol)
 * at the price the fork price kit set on it (src/fork/price.ts), so a fork run can move the collateral's market price
 * together with the Morpho oracle and the paper Hyperliquid mark. It plugs in where aggregator quotes come from:
 * `SwapSettings.scripted` (src/swap/aggregator.ts `quoteSwap`), and so into every executor `prepare*`. Only the fork
 * venue factory (cli/venue.ts `venueSwap`) hands it out; the testnet and live factories refuse it.
 */
import type { QuoteRequest } from "aggregator-service";
import { encodeFunctionData, type Address, type PublicClient } from "viem";
import type { ScriptedQuoter, SwapQuote } from "../swap/aggregator.ts";
import { mockRouterAbi } from "./mocks.ts";

/** Gas a MockRouter swap takes, about (two token transfers and a quote): for display only. */
const MOCK_SWAP_GAS = 120_000n;

/**
 * Quotes through the MockRouter at `router` on `client`'s fork: the output its `quote` gives at the scripted price
 * (exact, read on chain), and a minimum `slippageBps` below it, as an aggregator would set it.
 */
export function scriptedQuoter(client: PublicClient, router: Address): ScriptedQuoter {
  return {
    kind: "scripted",
    router,
    async quote(req: QuoteRequest): Promise<SwapQuote> {
      const amountOut = await client.readContract({ address: router, abi: mockRouterAbi, functionName: "quote", args: [req.tokenIn, req.tokenOut, req.amountIn] });
      const minAmountOut = (amountOut * BigInt(10_000 - req.slippageBps)) / 10_000n;
      return {
        aggregator: "scripted",
        via: "scripted",
        router,
        spender: router,
        data: encodeFunctionData({ abi: mockRouterAbi, functionName: "swap", args: [req.tokenIn, req.tokenOut, req.amountIn, minAmountOut, req.recipient] }),
        value: 0n,
        tokenIn: req.tokenIn,
        tokenOut: req.tokenOut,
        amountIn: req.amountIn,
        amountOut,
        minAmountOut,
        gasEstimate: MOCK_SWAP_GAS,
        sources: ["MockRouter"],
        netAmountOut: amountOut,
      };
    },
  };
}
