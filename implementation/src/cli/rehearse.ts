/**
 * Rehearse the whole lifecycle on one local mainnet fork, sending nothing real: fund the wallet on the fork,
 * open both legs, take one monitor reading with its rebalance decision, close both legs, and report what the
 * long's round trip cost. The short goes to Hyperliquid testnet when configured (and is closed again);
 * otherwise it is planned only, and the reading uses the planned short.
 *
 *   npm run rehearse                    # 1000 USDC of lending equity
 *   npm run rehearse -- --equity 5000
 */
import { parseArgs } from "node:util";
import { erc20Abi, formatEther, formatUnits, isAddressEqual, parseUnits, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { computeHealth } from "../monitor/health.ts";
import { hourly, lidoStakingApy, readSnapshot } from "../monitor/snapshot.ts";
import { readPerpMarket } from "../perp/hyperliquid.ts";
import { decideRebalance, rebalancePolicy } from "../rebalance/decide.ts";
import { openContext, pct, runCli, usd } from "./context.ts";
import { hedgeVenue } from "./hedge-venue.ts";
import { closePosition, openPosition } from "./lifecycle.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { equity: { type: "string", default: "1000" } } });
  const equityUsd = Number(values.equity);
  if (!(equityUsd > 0)) throw new Error("--equity must be a positive number of USDC");
  const ctx = await openContext();
  const { config, market } = ctx;
  const deposit = config.strategy.depositAsset;
  const { coin } = market.hedge;

  // Never `execute`: the body runs on the fork only, and the short only ever goes to testnet or is planned.
  await rehearseThenExecute(ctx, { execute: false, fundUsdc: parseUnits(equityUsd.toFixed(deposit.decimals), deposit.decimals) }, async (v) => {
    const hedge = hedgeVenue(ctx, false);
    const balanceOf = async (token: { address: Address; decimals: number }) =>
      Number(formatUnits(await v.client.readContract({ address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [v.user] }), token.decimals));
    // Stablecoins in the wallet: the deposit asset plus the loan token a close returns, at 1:1 (once if the same token).
    const stables = async () => (await balanceOf(deposit)) + (isAddressEqual(market.loan.address, deposit.address) ? 0 : await balanceOf(market.loan));
    const ethBefore = await v.client.getBalance({ address: v.user });
    const stablesBefore = await stables();

    console.log("\n1. Open");
    const opened = await openPosition(ctx, v, equityUsd);

    let mark = 0;
    try {
      console.log("\n2. Monitor reading");
      // Read the testnet account the short was sent to; otherwise a fresh address (never a real account's
      // position), and substitute the planned short.
      const hlAccount = hedge.exchange && hedge.account ? hedge.account : privateKeyToAccount(generatePrivateKey()).address;
      const stakingApy = market.collateralYield === "lido" ? hourly(lidoStakingApy, (err) => console.log(`  (staking APR unavailable, counted as 0: ${(err as Error).message})`)) : async () => 0;
      const snap = await readSnapshot({ config, market, lending: v.lending, client: v.client, info: hedge.info, user: v.user, hlAccount, stakingApy });
      const policy = rebalancePolicy(config, market.lltv, (await readPerpMarket(hedge.info, coin)).maxLeverage);
      mark = snap.input.markPrice;
      if (!hedge.exchange) {
        // Isolated, as Hyperliquid would margin it: margin E = N / leverage on notional N = S·P at entry price P,
        // liquidated at P + (E − mm·N) / (S·(1 + mm)) (see decide.ts); its equity is E plus unrealized PnL S·(P − mark).
        const { size: s, avgPrice: p } = opened.short;
        const n = s * p;
        const e = n / config.strategy.perpLeverage;
        const mm = policy.maintenanceMargin;
        snap.input.short = { size: s, liquidationPrice: p + (e - mm * n) / (s * (1 + mm)), equityUsd: e + s * (p - mark) };
        console.log("  (short leg: the planned short, as if filled at its planned price)");
      }
      const h = computeHealth(snap.input);
      console.log(`  ${h.band}: long room ${pct(h.longRoom)} · short room ${pct(h.shortRoom)} · net delta ${pct(h.netDeltaRatio)} · leverage ${h.leverage.toFixed(2)}x on ${usd(h.equityUsd)} · carry ${pct(h.carryApr)} APR`);
      const action = decideRebalance(snap.input, h, policy);
      console.log(`  rebalance: ${action.kind} — ${action.reason}`);
    } finally {
      // Also after a failed reading, so that a testnet short is not left open.
      console.log("\n3. Close");
      await closePosition(ctx, v);
    }

    const cost = stablesBefore - (await stables());
    const gasEth = Number(formatEther(ethBefore - (await v.client.getBalance({ address: v.user }))));
    console.log("\n4. Round trip of the long (Hyperliquid fees on the short not included)");
    console.log(`  swaps and slippage: ${usd(cost)} (${((cost / equityUsd) * 10_000).toFixed(1)} bps of the equity; ${deposit.symbol} in, ${deposit.symbol} + ${market.loan.symbol} back at 1:1)`);
    console.log(`  gas: ${gasEth.toFixed(6)} ETH ≈ ${usd(gasEth * mark)} at the fork's gas price (executor deployment not included)`);
  });
});
