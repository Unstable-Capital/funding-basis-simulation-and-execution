/**
 * Open the hedged position: the leveraged long, then an equal short. If the short fails or fills less than
 * 95%, both legs are unwound. Always rehearses first (long on a mainnet fork; short on Hyperliquid testnet
 * when configured, otherwise only planned); sends for real only with --execute.
 *
 *   npm run open                              # rehearse with the planned equity from `npm run deposits`
 *   npm run open -- --equity 1000 --fund      # rehearse 1000 USDC with fork-funded balances
 *   npm run open -- --execute                 # rehearse, then open for real
 */
import { parseArgs } from "node:util";
import { formatUnits, parseUnits } from "viem";
import { sendCalls } from "../chain/send.ts";
import { hedgeExposure } from "../strategy/hedge.ts";
import { planClose, planLong } from "../strategy/long.ts";
import { openHedged } from "../strategy/open.ts";
import { checkShortAccount, closeShort, openShort, planShort, shortMargin } from "../strategy/short.ts";
import type { StrategyState } from "../state/store.ts";
import { openContext, pct, runCli, usd } from "./context.ts";
import { hedgeVenue } from "./hedge-venue.ts";
import { rehearseThenExecute } from "./venue.ts";

const MIN_FILL_RATIO = 0.95;

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } } });
  const ctx = await openContext();
  const { config, market, key, store, log } = ctx;
  const state = store.load();
  const equityUsd = values.equity !== undefined ? Number(values.equity) : state.capital?.lendingEquity;
  if (!equityUsd || !(equityUsd > 0)) throw new Error("no equity to deploy: run `npm run deposits` first or pass --equity");
  if (values.execute && state.stage !== "funded") throw new Error(`state is "${state.stage}"; opening for real needs "funded"`);
  const deposit = config.strategy.depositAsset;
  const { coin } = market.hedge;
  const { perpLeverage: leverage } = config.strategy;
  const { slippageBps, gasMultiplier } = config.execution;
  const fundUsdc = values.fund ? parseUnits(equityUsd.toFixed(deposit.decimals), deposit.decimals) : undefined;

  // Fail on missing live prerequisites before rehearsing.
  if (values.execute) hedgeVenue(ctx, true);

  await rehearseThenExecute(ctx, { execute: values.execute, fundUsdc }, async (v) => {
    const hedge = hedgeVenue(ctx, v.live);
    const send = (calls: Parameters<typeof sendCalls>[2]) =>
      sendCalls(v.client, v.wallet, calls, { gasMultiplier, onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`) });
    // For real, record each leg as soon as it exists, so a crash midway leaves an accurate state.
    const record = (s: Partial<StrategyState>) => {
      if (v.live) store.save({ ...store.load(), ...s });
    };

    // Refuse before opening the long if the Hyperliquid side cannot take the short (notional ≈ equity × leverage).
    if (hedge.exchange && hedge.account) {
      await checkShortAccount(hedge.exchange, hedge.info, hedge.account, { coin, marginUsd: shortMargin(equityUsd * config.strategy.targetLeverage, leverage) });
    }

    const result = await openHedged({
      minFillRatio: MIN_FILL_RATIO,
      openLong: async () => {
        const plan = await planLong({ config, market, lending: v.lending, client: v.client, chainId: 1, executor: v.executor, user: v.user, equityUsd });
        console.log(`Long: ${config.strategy.targetLeverage}x on ${key}, ${usd(equityUsd)} equity + ${formatUnits(plan.debt, market.loan.decimals)} ${market.loan.symbol} flash-borrowed`);
        for (const i of plan.issues) console.log(`  Blocked: ${i}`);
        if (plan.issues.length) throw new Error("long plan failed its safety checks; nothing sent");
        const receipts = await send(plan.open.calls);
        const pos = await v.lending.readPosition(v.user);
        record({ stage: "long-open", long: { openedAt: new Date().toISOString(), collateral: String(pos.collateral), debt: String(pos.debt), txHash: receipts.at(-1)!.transactionHash } });
        const exposure = await hedgeExposure(v.client, market, pos.collateral);
        console.log(`  ${formatUnits(pos.collateral, market.collateral.decimals)} ${market.collateral.symbol} (${exposure.toFixed(4)} ${coin} exposure) · LTV ${pct(pos.ltv)} · price room ${pct(pos.priceDropToLiquidation)}`);
        return { exposure };
      },
      openShort: async (size) => {
        if (!hedge.exchange || !hedge.account) {
          const s = await planShort(hedge.info, { coin, size, leverage, slippageBps });
          console.log(`Short (planned only, not sent): sell ${s.order.size} ${coin} at ≥ ${s.order.limitPrice} on ${hedge.network}, ${leverage}x isolated, margin ${usd(s.marginUsd)}`);
          return { size: Number(s.order.size), avgPrice: s.order.mid };
        }
        const r = await openShort(hedge.exchange, hedge.info, hedge.account, { coin, size, leverage, slippageBps });
        console.log(`Short on ${hedge.network}: sold ${r.filled.size} of ${r.order.size} ${coin} at ${r.filled.avgPrice}, ${leverage}x isolated`);
        return r.filled;
      },
      closeShort: async () => {
        if (hedge.exchange && hedge.account) await closeShort(hedge.exchange, hedge.info, hedge.account, { coin, slippageBps });
      },
      closeLong: async () => {
        console.log("Unwinding the long…");
        await send((await planClose({ config, market, lending: v.lending, client: v.client, chainId: 1, executor: v.executor, user: v.user, fraction: 1 })).calls);
        // Balances changed (swap costs, fees): plan again with `npm run deposits`.
        record({ stage: "idle", long: undefined, capital: undefined });
      },
    });

    log.info("open", { live: v.live, equityUsd, exposure: result.exposure, short: result.short, network: hedge.network });
    console.log(`Hedged: ${result.exposure.toFixed(4)} ${coin} long vs ${result.short.size} ${coin} short.`);
    if (v.live) {
      record({ stage: "hedged", short: { openedAt: new Date().toISOString(), coin, size: result.short.size, avgPrice: result.short.avgPrice } });
      console.log('State is now "hedged".');
    }
  });
});
