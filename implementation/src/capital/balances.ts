import type { InfoClient } from "@nktkas/hyperliquid";
import { erc20Abi, formatEther, formatUnits, type Address, type PublicClient } from "viem";
import type { Config } from "../config/schema.ts";
import type { LendingMarket } from "../markets/types.ts";
import { readAccount } from "../perp/hyperliquid.ts";
import type { DepositBalances } from "./deposits.ts";

/** Read everything the deposit check needs from both venues. */
export async function readDepositBalances(
  config: Config,
  client: PublicClient,
  lending: LendingMarket,
  info: InfoClient,
  wallet: Address,
  hlAccount: Address,
): Promise<DepositBalances> {
  const usdc = config.strategy.depositAsset;
  const [eth, walletUsdc, decimals, hyperliquid, lendingPosition] = await Promise.all([
    client.getBalance({ address: wallet }),
    client.readContract({ address: usdc.address, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
    client.readContract({ address: usdc.address, abi: erc20Abi, functionName: "decimals" }),
    readAccount(info, hlAccount),
    lending.readPosition(wallet),
  ]);
  if (decimals !== usdc.decimals) throw new Error(`${usdc.symbol} has ${decimals} decimals, config says ${usdc.decimals}`);
  return {
    walletEth: Number(formatEther(eth)),
    walletUsdc: Number(formatUnits(walletUsdc, usdc.decimals)),
    hyperliquid,
    lendingPosition,
  };
}
