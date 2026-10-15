/**
 * Rehearse the whole lifecycle on one local fork of the market's chain, sending nothing real: fund the wallet on
 * the fork, open both legs, take one monitor reading with its rebalancing plan, close both legs, and report what
 * the long's round trip cost. The short goes to a paper Hyperliquid (mode "fork" or "live") or to Hyperliquid
 * testnet (mode "testnet"), and is closed again.
 *
 *   npm run rehearse                    # 1000 USDC of lending equity
 *   npm run rehearse -- --equity 5000
 */
import { parseArgs } from "node:util";
import { erc20Abi, formatEther, formatUnits, isAddressEqual, type Address } from "viem";
import { pct, usd } from "../format.ts";
import { computeHealth } from "../monitor/health.ts";
import { readSnapshot, stakingRate } from "../monitor/snapshot.ts";
import { planRebalance, rebalancePolicy } from "../rebalance/policy.ts";
import { contextTargets, openContext, runCli } from "./context.ts";
import { closePosition, openPosition } from "./lifecycle.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { equity: { type: "string", default: "1000" } } });
  const equityUsd = Number(values.equity);
  if (!(equityUsd > 0)) throw new Error("--equity must be a positive number of USDC");
  const ctx = await openContext();
  const { config, market } = ctx;
  const deposit = market.depositAsset;

  // Never `execute`: the body runs on the fork only, and the short never goes to Hyperliquid mainnet.
  await rehearseThenExecute(ctx, { execute: false, fundUsd: equityUsd }, async (v) => {
    const perp = await v.perp();
    const balanceOf = async (token: { address: Address; decimals: number }) =>
      Number(formatUnits(await v.client.readContract({ address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [v.user] }), token.decimals));
    // Stablecoins in the wallet: the deposit asset plus the loan token a close returns, at 1:1 (once if the same token).
    const sameToken = isAddressEqual(market.loan.address, deposit.address);
    const stables = async () => (await balanceOf(deposit)) + (sameToken ? 0 : await balanceOf(market.loan));
    const ethBefore = await v.client.getBalance({ address: v.user });
    const stablesBefore = await stables();

    console.log("\n1. Open");
    await openPosition(ctx, v, equityUsd);

    try {
      console.log("\n2. Monitor reading");
      const stakingApy = stakingRate(market, (err) => console.log(`  (staking APR unavailable, counted as 0: ${(err as Error).message})`));
      const snap = await readSnapshot({ config, market, lending: v.lending, client: v.client, perp, user: v.user, hlAccount: perp.account, stakingApy });
      const policy = rebalancePolicy(config, await contextTargets(ctx));
      const h = computeHealth(snap.input);
      console.log(`  ${h.band}: long room ${pct(h.longRoom)} · short room ${pct(h.shortRoom)} · net delta ${pct(h.netDeltaRatio)} · leverage ${h.leverage.toFixed(2)}x on ${usd(h.equityUsd)} · carry ${pct(h.carryApr)} APR`);
      const plan = planRebalance({ ...snap.legs, inFlight: false }, policy);
      console.log(`  rebalance: ${plan.kind} — ${plan.reason}`);
    } finally {
      // Also after a failed reading, so that a testnet short is not left open.
      console.log("\n3. Close");
      await closePosition(ctx, v);
    }

    const cost = stablesBefore - (await stables());
    const gasEth = Number(formatEther(ethBefore - (await v.client.getBalance({ address: v.user }))));
    console.log("\n4. Round trip of the long (Hyperliquid fees on the short not included)");
    console.log(`  swaps and slippage: ${usd(cost)} (${((cost / equityUsd) * 10_000).toFixed(1)} bps of the equity; ${deposit.symbol} in, ${sameToken ? deposit.symbol : `${deposit.symbol} + ${market.loan.symbol} at 1:1`} back)`);
    // Gas is paid in ETH on Ethereum and on Base: valued at Hyperliquid's ETH mark.
    const ethUsd = (await ctx.perp.readMarket("ETH")).mark;
    console.log(`  gas: ${gasEth.toFixed(6)} ETH ≈ ${usd(gasEth * ethUsd)} at the fork's gas price (executor deployment not included)`);
  });
});
