/**
 * Rehearse the whole lifecycle on one local fork of the market's chain, on the engine, sending nothing real: fund the
 * wallet on the fork, open both legs (goal start with no transfer, as `open`), take one monitor reading with its
 * rebalancing plan, close both legs (goal flat), and report what the long's round trip cost. The short goes to a
 * paper Hyperliquid (mode "fork" or "live") or to Hyperliquid testnet (mode "testnet"), and is closed again. The engine
 * journals in a throwaway journal of its own.
 *
 *   npm run rehearse                    # 1000 USDC of lending equity
 *   npm run rehearse -- --equity 5000
 */
import { parseArgs } from "node:util";
import { formatEther, isAddressEqual } from "viem";
import { tokenBalance } from "../capital/deposits.ts";
import { pct, usd } from "../format.ts";
import { computeHealth } from "../monitor/health.ts";
import { readSnapshot, stakingRate } from "../monitor/snapshot.ts";
import { planRebalance, rebalancePolicy } from "../rebalance/policy.ts";
import { contextTargets, openContext, runCli } from "./context.ts";
import { openCap, openConfig, openPreflight, runFlat, runStart, withEngine } from "./engine-command.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { equity: { type: "string", default: "1000" } } });
  const equityUsd = Number(values.equity);
  if (!(equityUsd > 0)) throw new Error("--equity must be a positive number of USDC");
  const ctx = await openContext();
  const { config, market } = ctx;
  const deposit = market.depositAsset;
  const t = await contextTargets(ctx);

  // Never `execute`: the body runs on the fork only, and the short never goes to Hyperliquid mainnet.
  await rehearseThenExecute(ctx, { execute: false, fundUsd: equityUsd }, async (v) => {
    const perp = await v.perp();
    // Stablecoins in the wallet: the deposit asset plus the loan token a close returns, at 1:1 (once if the same token).
    const sameToken = isAddressEqual(market.loan.address, deposit.address);
    const stables = async () => (await tokenBalance(v.client, deposit, v.user)) + (sameToken ? 0 : await tokenBalance(v.client, market.loan, v.user));
    const ethBefore = await v.client.getBalance({ address: v.user });
    const stablesBefore = await stables();

    console.log("\n1. Open");
    const equity = await openPreflight(ctx, v, t, equityUsd);
    await withEngine(
      ctx,
      v,
      undefined,
      async (ev, report) => {
        await runStart(ctx, ev, report, { capBy: openCap(equity) });
        try {
          console.log("\n2. Monitor reading");
          const stakingApy = stakingRate(market, (err) => console.log(`  (staking APR unavailable, counted as 0: ${(err as Error).message})`));
          const snap = await readSnapshot({ config, market, lending: v.lending, client: v.client, perp, user: v.user, hlAccount: perp.account, stakingApy });
          const policy = rebalancePolicy(config, t);
          const h = computeHealth(snap.input);
          console.log(`  ${h.band}: long room ${pct(h.longRoom)} · short room ${pct(h.shortRoom)} · net delta ${pct(h.netDeltaRatio)} · leverage ${h.leverage.toFixed(2)}x on ${usd(h.equityUsd)} · carry ${pct(h.carryApr)} APR`);
          const plan = planRebalance({ ...snap.legs, inFlight: false }, policy);
          console.log(`  rebalance: ${plan.kind} — ${plan.reason}`);
        } finally {
          // Also after a failed reading, so that a testnet short is not left open.
          console.log("\n3. Close");
          await runFlat(ctx, ev, report);
        }
      },
      { config: openConfig(config, t, equity) },
    );

    const cost = stablesBefore - (await stables());
    const gasEth = Number(formatEther(ethBefore - (await v.client.getBalance({ address: v.user }))));
    console.log("\n4. Round trip of the long (Hyperliquid fees on the short not included)");
    console.log(`  swaps and slippage: ${usd(cost)} (${((cost / equityUsd) * 10_000).toFixed(1)} bps of the equity; ${deposit.symbol} in, ${sameToken ? deposit.symbol : `${deposit.symbol} + ${market.loan.symbol} at 1:1`} back)`);
    // Gas is paid in ETH on Ethereum and on Base: valued at Hyperliquid's ETH mark.
    const ethUsd = (await ctx.perp.readMarket("ETH")).mark;
    console.log(`  gas: ${gasEth.toFixed(6)} ETH ≈ ${usd(gasEth * ethUsd)} at the fork's gas price (executor deployment not included)`);
  });
});
