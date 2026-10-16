import { formatUnits } from "viem";
import { freePerpUsdc } from "../capital/deposits.ts";
import { equityForPerp } from "../capital/plan.ts";
import { UnconfirmedTransactionError } from "../chain/send.ts";
import { longAmounts, pct, swapLine, usd } from "../format.ts";
import type { StrategyState } from "../state/store.ts";
import { hedgeExposure, hedgeRatio } from "../strategy/hedge.ts";
import { planClose, planLong } from "../strategy/long.ts";
import { closeChainFirst, LongStillOpenError, openHedged } from "../strategy/open.ts";
import { checkShortAccount, closeShort, openShort } from "../strategy/short.ts";
import { deriveTargets, notionalForLendingEquity, shortMargin, type Prices } from "../strategy/targets.ts";
import type { Context } from "./context.ts";
import type { Venue } from "./venue.ts";

/** Equity to open with: `--equity`, else the plan `npm run deposits` recorded. Opening for real needs state "funded". */
export function equityToOpen(ctx: Context, args: { equity?: string; execute: boolean }): number {
  const state = ctx.store.load();
  const equityUsd = args.equity !== undefined ? Number(args.equity) : state.capital?.lendingEquity;
  if (equityUsd === undefined || !(equityUsd > 0)) throw new Error("no equity to deploy: run `npm run deposits` first or pass --equity");
  if (args.execute && state.stage !== "funded") throw new Error(`state is "${state.stage}"; opening for real needs "funded"`);
  return equityUsd;
}

/**
 * Open the leveraged long on `v` at the target LTV if its plan passes the safety checks; live runs record it in
 * state as "long-open". Returns the position and its exposure in the hedge coin. A failure once sending started
 * says UNHEDGED when the long may be open.
 */
export async function openLong(ctx: Context, v: Venue, equityUsd: number) {
  const { config, market, key, store, log } = ctx;
  const perpMarket = await ctx.perp.readMarket(market.hedge.coin);
  const targets = deriveTargets(config.rebalance, market.lltv, perpMarket.maxLeverage);
  const plan = await planLong({ ...v, config, market, equityUsd, targets, mark: perpMarket.mark });
  console.log(`Long on ${key}: ${usd(equityUsd)} equity + ${formatUnits(plan.debt, market.loan.decimals)} ${market.loan.symbol} flash-borrowed, ${usd(plan.notionalUsd)} of ${market.collateral.symbol}`);
  for (const q of plan.open.quotes) console.log(`  swap ${swapLine(q, market.collateral.symbol)}`);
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
    console.log(`  Position: ${longAmounts(market, pos)} · LTV ${pct(pos.ltv)} (target ${pct(targets.targetLtv)}) · price room ${pct(pos.priceDropToLiquidation)} · ${exposure.toFixed(6)} ${market.hedge.coin} exposure`);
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

/**
 * Open the hedged position on `v` (a fork rehearsal or live): the long, then a short of its exposure (collateral ×
 * hedge ratio) at the derived leverage setting, its margin topped up to the target; a failed or <95% short unwinds
 * both.
 */
export async function openPosition(ctx: Context, v: Venue, requestedUsd: number) {
  const { market, store, log } = ctx;
  const { coin } = market.hedge;
  const { slippageBps } = ctx.config.execution;
  const perp = await v.perp();
  const [perpMarket, lending, ratio, account] = await Promise.all([ctx.perp.readMarket(coin), v.lending.readMarket(), hedgeRatio(v.client, market), perp.readAccount(perp.account)]);
  const t = deriveTargets(ctx.config.rebalance, market.lltv, perpMarket.maxLeverage);
  // The prices the legs are sized at on `v`.
  const prices: Prices = { mark: perpMarket.mark, ratio, oracle: lending.collateralPrice };
  for (const w of t.warnings) console.log(`Note: ${w}`);
  const record = (s: Partial<StrategyState>) => {
    if (v.live) store.save({ ...store.load(), ...s });
  };

  // Refuse before opening the long if the Hyperliquid side cannot take the short of the notional it will open. An
  // oracle above the market price makes that notional larger than the deposit plan's: the equity is cut to fit.
  const free = freePerpUsdc(account);
  const equityUsd = equityForPerp(t, requestedUsd, free, prices);
  if (equityUsd < requestedUsd) {
    console.log(`Note: Hyperliquid's ${usd(free)} free margins the short of ${usd(equityUsd)} of lending equity at these prices: opening with that, not ${usd(requestedUsd)}`);
  }
  await checkShortAccount(perp, { coin, marginUsd: shortMargin(notionalForLendingEquity(t, equityUsd, prices), t.perpMarginRatio, t.perpLeverage) });

  const result = await openHedged({
    openLong: () => openLong(ctx, v, equityUsd),
    openShort: async (size) => {
      const r = await openShort(perp, { coin, size, leverage: t.perpLeverage, marginRatio: t.perpMarginRatio, slippageBps });
      console.log(
        `Short on ${perp.network}: sold ${r.filled.size} of ${r.order.size} ${coin} at ${r.filled.avgPrice}, ${r.leverage}x isolated, ` +
          `margin ${usd(r.margin)} = ${pct(r.margin / r.notional)} of notional (target ${pct(t.perpMarginRatio)})`,
      );
      if (r.missing > 0) console.log(`  Warning: the margin is ${usd(r.missing)} under target: Hyperliquid had no more free USDC; add it to the position`);
      return r.filled;
    },
    closeShort: async () => {
      await closeShort(perp, { coin, slippageBps });
    },
    closeLong: async () => {
      console.log("Unwinding the long…");
      await v.send((await planClose({ ...v, config: ctx.config, market, fraction: 1 })).calls);
      // Balances changed (swap costs, fees): plan again with `npm run deposits`.
      record({ stage: "idle", long: undefined, capital: undefined });
    },
  });

  log.info("open", { live: v.live, equityUsd, exposure: result.exposure, short: result.short, network: perp.network });
  console.log(`Hedged: ${result.exposure.toFixed(6)} ${coin} long vs ${result.short.size} ${coin} short.`);
  if (v.live) {
    record({ stage: "hedged", short: { openedAt: new Date().toISOString(), coin, size: result.short.size, avgPrice: result.short.avgPrice } });
    console.log('State is now "hedged".');
  }
  return result;
}

/**
 * Close the hedged position on `v`, chain first (closeChainFirst): quote and send the long's close, and buy back the
 * short only once its receipt is in. A close refused (a wallet transaction still pending, its quote, its re-quote or
 * its simulation) or not confirmed leaves the short in place: the position stays hedged. Either leg may already be
 * gone (a close run again after a failure closes what is left).
 */
export async function closePosition(ctx: Context, v: Venue) {
  const { config, market, store, log } = ctx;
  const { coin } = market.hedge;
  const perp = await v.perp();
  // A signer that cannot trade the account is refused before the long is touched: the buy-back must be possible.
  await perp.checkSigner();
  const closed = await closeChainFirst({
    closeLong: async () => {
      const [existing, sent, mined] = await Promise.all([
        v.lending.readPosition(v.user),
        v.client.getTransactionCount({ address: v.user, blockTag: "pending" }),
        v.client.getTransactionCount({ address: v.user }),
      ]);
      // A close whose outcome is unknown is never followed by another (decision 5, principle 2).
      if (sent > mined) throw new Error("a transaction from the strategy wallet is still pending (it may be the long's close): run close again once it is mined or dropped");
      if (existing.collateral === 0n && existing.debt === 0n) {
        console.log("No long position.");
        return false;
      }
      await v.send((await planClose({ ...v, config, market, fraction: 1 })).calls);
      return true;
    },
    afterLong: async () => {
      // For real, recorded as soon as it is closed (a failed buy-back then leaves an accurate state), unless the read
      // still shows it: then the short stays (a read that fails cannot tell, and the buy-back goes ahead).
      const forget = () => v.live && store.save({ ...store.load(), long: undefined });
      const left = await v.lending.readPosition(v.user).catch((err: unknown) => {
        forget();
        throw err;
      });
      if (left.collateral > 0n || left.debt > 0n) throw new LongStillOpenError(`the long's close was confirmed, but the position still shows ${longAmounts(market, left)}`);
      forget();
      console.log(`Long remaining: ${longAmounts(market, left)}`);
    },
    closeShort: async () => {
      const fill = await closeShort(perp, { coin, slippageBps: config.execution.slippageBps });
      console.log(fill ? `Short on ${perp.network}: bought back ${fill.size} ${coin} at ${fill.avgPrice}` : `No ${coin} short on ${perp.network}.`);
      return fill;
    },
  });
  // A paper venue does not hold the real account's short: say what a live close would buy back.
  if (perp.network === "paper" && ctx.env.HL_ACCOUNT_ADDRESS) {
    const real = (await ctx.perp.readAccount(ctx.env.HL_ACCOUNT_ADDRESS)).positions.find((p) => p.coin === coin && p.size < 0);
    if (real) console.log(`  (live, the real account's ${-real.size} ${coin} short on Hyperliquid ${ctx.perp.network} is bought back)`);
  }
  log.info("close", { live: v.live, network: perp.network, long: closed.long, short: closed.short });
  if (v.live) {
    store.save({ ...store.load(), stage: "idle", long: undefined, short: undefined, capital: undefined });
    console.log('State is now "idle". Run `npm run deposits` before opening again.');
  }
  return closed;
}
