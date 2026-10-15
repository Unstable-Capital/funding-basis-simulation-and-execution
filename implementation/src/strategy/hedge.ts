import { parseAbi, type PublicClient } from "viem";
import type { MarketConfig } from "../config/schema.ts";

/** Hedge-coin units per collateral unit (`hedge.ratio`): a constant, or the token's official on-chain rate (WAD). */
export async function hedgeRatio(client: PublicClient, market: MarketConfig): Promise<number> {
  const ratio = market.hedge.ratio;
  if (ratio.type === "fixed") return ratio.value;
  const wad = await client.readContract({
    address: ratio.address,
    abi: parseAbi([`function ${ratio.method}() view returns (uint256)`]),
    functionName: ratio.method,
  });
  return Number(wad) / 1e18;
}

/** Hedge-coin units the collateral is exposed to, e.g. wstETH collateral × stETH per wstETH = ETH to short. */
export async function hedgeExposure(client: PublicClient, market: MarketConfig, collateral: bigint): Promise<number> {
  return (Number(collateral) / 10 ** market.collateral.decimals) * (await hedgeRatio(client, market));
}
