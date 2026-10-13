import { parseAbi, type PublicClient } from "viem";
import type { MarketConfig } from "../config/schema.ts";

/**
 * Hedge-coin units the collateral is exposed to, e.g. wstETH collateral × stETH per wstETH = ETH to short.
 * stETH is taken 1:1 with ETH; without a configured rate, one collateral unit is one coin.
 */
export async function hedgeExposure(client: PublicClient, market: MarketConfig, collateral: bigint): Promise<number> {
  const units = Number(collateral) / 10 ** market.collateral.decimals;
  const rate = market.hedge.rate;
  if (!rate) return units;
  const wad = await client.readContract({
    address: rate.address,
    abi: parseAbi([`function ${rate.method}() view returns (uint256)`]),
    functionName: rate.method,
  });
  return units * (Number(wad) / 1e18);
}
