import { formatUnits } from "viem";
import { sendCalls } from "../chain/send.ts";
import { readAccount } from "../perp/hyperliquid.ts";
import { hedgeExposure } from "../strategy/hedge.ts";
import { planClose, planLong } from "../strategy/long.ts";
import { openHedged } from "../strategy/open.ts";
import { checkShortAccount, closeShort, openShort, planShort, shortMargin } from "../strategy/short.ts";
import type { StrategyState } from "../state/store.ts";
import { pct, usd, type openContext } from "./context.ts";
import { hedgeVenue } from "./hedge-venue.ts";
import type { Venue } from "./venue.ts";

type Context = Awaited<ReturnType<typeof openContext>>;

const MIN_FILL_RATIO = 0.95;

/**
 * Open the hedged position on `v` (a fork rehearsal or live): the long, then an equal short; a failed or
 * <95% short unwinds both. Live runs record each leg in state as soon as it exists.
 */
export async function openPosition(ctx: Context, v: Venue, equityUsd: number) {
  const { config, market, key, store, log } = ctx;
  const { coin } = market.hedge;
  const { perpLeverage: leverage } = config.strategy;
  const { slippageBps, gasMultiplier } = config.execution;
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
  return result;
}

/**
 * Close the hedged position on `v`: quote the long's close, buy back the short, then unwind the long;
 * either leg may already be gone.
 */
export async function closePosition(ctx: Context, v: Venue) {
  const { config, market, store, log } = ctx;
  const { coin } = market.hedge;
  const { slippageBps, gasMultiplier } = config.execution;
  const hedge = hedgeVenue(ctx, v.live);
  // Plan (quote and check) the long's close before touching the short, so a close that would be refused
  // does not leave the long unhedged. Either leg may already be gone (e.g. after a failed close).
  const existing = await v.lending.readPosition(v.user);
  const plan = existing.collateral > 0n || existing.debt > 0n
    ? await planClose({ config, market, lending: v.lending, client: v.client, chainId: 1, executor: v.executor, user: v.user, fraction: 1 })
    : undefined;

  let shortClosed = false;
  if (hedge.exchange && hedge.account) {
    const fill = await closeShort(hedge.exchange, hedge.info, hedge.account, { coin, slippageBps });
    shortClosed = fill !== null;
    console.log(fill ? `Short on ${hedge.network}: bought back ${fill.size} ${coin} at ${fill.avgPrice}` : `No ${coin} short on ${hedge.network}.`);
    if (v.live && plan) store.save({ ...store.load(), stage: "long-open", short: undefined });
  } else if (hedge.account) {
    const short = (await readAccount(hedge.info, hedge.account)).positions.find((p) => p.coin === coin && p.size < 0);
    console.log(`Short (planned only, not sent): buy back ${short ? -short.size : 0} ${coin} on ${hedge.network}`);
  }

  if (!plan) console.log("No long position.");
  else {
    try {
      await sendCalls(v.client, v.wallet, plan.calls, { gasMultiplier, onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`) });
    } catch (err) {
      if (!shortClosed) throw err;
      throw new Error(`UNHEDGED — the short is closed but closing the long failed; retry with \`npm run close-long\`: ${(err as Error).message}`);
    }
  }
  const pos = await v.lending.readPosition(v.user);
  console.log(`Long remaining: ${formatUnits(pos.collateral, market.collateral.decimals)} ${market.collateral.symbol} · ${formatUnits(pos.debt, market.loan.decimals)} ${market.loan.symbol} debt`);
  log.info("close", { live: v.live, network: hedge.network });
  if (v.live) {
    store.save({ ...store.load(), stage: "idle", long: undefined, short: undefined, capital: undefined });
    console.log('State is now "idle". Run `npm run deposits` before opening again.');
  }
}
