import { formatUnits } from "viem";
import { UnconfirmedTransactionError } from "../chain/send.ts";
import { longAmounts, pct, usd } from "../format.ts";
import { readAccount } from "../perp/hyperliquid.ts";
import type { StrategyState } from "../state/store.ts";
import { hedgeExposure } from "../strategy/hedge.ts";
import { planClose, planLong } from "../strategy/long.ts";
import { openHedged } from "../strategy/open.ts";
import { checkShortAccount, closeShort, openShort, planShort, shortMargin } from "../strategy/short.ts";
import type { Context } from "./context.ts";
import { hedgeVenue, type Venue } from "./venue.ts";

/** Equity to open with: `--equity`, else the plan `npm run deposits` recorded. Opening for real needs state "funded". */
export function equityToOpen(ctx: Context, args: { equity?: string; execute: boolean }): number {
  const state = ctx.store.load();
  const equityUsd = args.equity !== undefined ? Number(args.equity) : state.capital?.lendingEquity;
  if (equityUsd === undefined || !(equityUsd > 0)) throw new Error("no equity to deploy: run `npm run deposits` first or pass --equity");
  if (args.execute && state.stage !== "funded") throw new Error(`state is "${state.stage}"; opening for real needs "funded"`);
  return equityUsd;
}

/**
 * Open the leveraged long on `v` if its plan passes the safety checks; live runs record it in state as
 * "long-open". Returns the position and its exposure in the hedge coin. A failure once sending started says
 * UNHEDGED when the long may be open.
 */
export async function openLong(ctx: Context, v: Venue, equityUsd: number) {
  const { config, market, key, store, log } = ctx;
  const plan = await planLong({ ...v, config, market, equityUsd });
  console.log(`Long: ${config.strategy.targetLeverage}x on ${key}, ${usd(equityUsd)} equity + ${formatUnits(plan.debt, market.loan.decimals)} ${market.loan.symbol} flash-borrowed`);
  for (const q of plan.open.quotes) {
    console.log(`  swap ${q.amountInUsd.toFixed(2)} USD → ${q.amountOutUsd.toFixed(2)} USD of ${market.collateral.symbol} (cost ${pct(1 - q.amountOutUsd / q.amountInUsd)})`);
  }
  console.log(`  expected LTV ${pct(plan.expected.ltv)} (worst ${pct(plan.worstCase.ltv)}) · price room ${pct(plan.expected.priceDropToLiquidation)} (worst ${pct(plan.worstCase.priceDropToLiquidation)})`);
  for (const i of plan.issues) console.log(`  Blocked: ${i}`);
  if (plan.issues.length) throw new Error("long plan failed its safety checks; nothing sent");

  try {
    const receipts = await v.send(plan.open.calls);
    const pos = await v.lending.readPosition(v.user);
    // For real, record the long as soon as it exists, so a crash midway leaves an accurate state.
    if (v.live) {
      store.save({
        ...store.load(),
        stage: "long-open",
        long: { openedAt: new Date().toISOString(), collateral: String(pos.collateral), debt: String(pos.debt), txHash: receipts.at(-1)!.transactionHash },
      });
    }
    const exposure = await hedgeExposure(v.client, market, pos.collateral);
    console.log(`  Position: ${longAmounts(market, pos)} · LTV ${pct(pos.ltv)} · price room ${pct(pos.priceDropToLiquidation)} · ${exposure.toFixed(4)} ${market.hedge.coin} exposure`);
    log.info("open_long", { live: v.live, equityUsd, debt: plan.debt, collateral: pos.collateral, ltv: pos.ltv, exposure, txs: receipts.map((r) => r.transactionHash) });
    return { pos, exposure };
  } catch (err) {
    // The open may be pending, or have landed before a later step failed. planLong refused an existing
    // position, so a position now is this one; one that cannot be read may be.
    const open = err instanceof UnconfirmedTransactionError || (await v.lending.readPosition(v.user).then((p) => p.collateral > 0n, () => true));
    if (!open) throw err;
    throw new Error(`UNHEDGED — the long may be open without its short; check \`npm run status\`: ${(err as Error).message}`);
  }
}

/** Open the hedged position on `v` (a fork rehearsal or live): the long, then an equal short; a failed or <95% short unwinds both. */
export async function openPosition(ctx: Context, v: Venue, equityUsd: number) {
  const { config, market, store, log } = ctx;
  const { coin } = market.hedge;
  const { perpLeverage: leverage } = config.strategy;
  const { slippageBps } = config.execution;
  const hedge = hedgeVenue(ctx, v.live);
  const record = (s: Partial<StrategyState>) => {
    if (v.live) store.save({ ...store.load(), ...s });
  };

  // Refuse before opening the long if the Hyperliquid side cannot take the short (notional ≈ equity × leverage).
  if (hedge.exchange) {
    await checkShortAccount(hedge.exchange, hedge.info, hedge.account, { coin, marginUsd: shortMargin(equityUsd * config.strategy.targetLeverage, leverage) });
  }

  const result = await openHedged({
    openLong: () => openLong(ctx, v, equityUsd),
    openShort: async (size) => {
      if (!hedge.exchange) {
        const s = await planShort(hedge.info, { coin, size, leverage, slippageBps });
        console.log(`Short (planned only, not sent): sell ${s.order.size} ${coin} at ≥ ${s.order.limitPrice} on ${hedge.network}, ${leverage}x isolated, margin ${usd(s.marginUsd)}`);
        return { size: Number(s.order.size), avgPrice: s.order.mid };
      }
      const r = await openShort(hedge.exchange, hedge.info, hedge.account, { coin, size, leverage, slippageBps });
      console.log(`Short on ${hedge.network}: sold ${r.filled.size} of ${r.order.size} ${coin} at ${r.filled.avgPrice}, ${leverage}x isolated`);
      return r.filled;
    },
    closeShort: async () => {
      if (hedge.exchange) await closeShort(hedge.exchange, hedge.info, hedge.account, { coin, slippageBps });
    },
    closeLong: async () => {
      console.log("Unwinding the long…");
      await v.send((await planClose({ ...v, config, market, fraction: 1 })).calls);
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
  const hedge = hedgeVenue(ctx, v.live);
  // Plan (quote and check) the long's close before touching the short, so a close that would be refused
  // does not leave the long unhedged. Either leg may already be gone (e.g. after a failed close).
  const existing = await v.lending.readPosition(v.user);
  const plan = existing.collateral > 0n || existing.debt > 0n ? await planClose({ ...v, config, market, fraction: 1 }) : undefined;

  let shortClosed = false;
  if (hedge.exchange) {
    const fill = await closeShort(hedge.exchange, hedge.info, hedge.account, { coin, slippageBps: config.execution.slippageBps });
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
      await v.send(plan.calls);
    } catch (err) {
      if (!shortClosed) throw err;
      throw new Error(`UNHEDGED — the short is closed but closing the long failed; retry with \`npm run close-long\`: ${(err as Error).message}`);
    }
  }
  console.log(`Long remaining: ${longAmounts(market, await v.lending.readPosition(v.user))}`);
  log.info("close", { live: v.live, network: hedge.network });
  if (v.live) {
    store.save({ ...store.load(), stage: "idle", long: undefined, short: undefined, capital: undefined });
    console.log('State is now "idle". Run `npm run deposits` before opening again.');
  }
}
