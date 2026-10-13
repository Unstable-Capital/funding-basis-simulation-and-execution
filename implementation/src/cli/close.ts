/**
 * Close the hedged position: quote the long's close, buy back the short, then unwind the long; either leg
 * may already be gone. Always rehearses the long on a mainnet fork first (the short on testnet when
 * configured, otherwise only planned); --execute for real.
 *
 *   npm run close
 *   npm run close -- --execute
 */
import { parseArgs } from "node:util";
import { formatUnits } from "viem";
import { sendCalls } from "../chain/send.ts";
import { readAccount } from "../perp/hyperliquid.ts";
import { planClose } from "../strategy/long.ts";
import { closeShort } from "../strategy/short.ts";
import { openContext, runCli } from "./context.ts";
import { hedgeVenue } from "./hedge-venue.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false } } });
  const ctx = await openContext();
  const { config, market, store, log } = ctx;
  const { coin } = market.hedge;
  const { slippageBps, gasMultiplier } = config.execution;

  if (values.execute) hedgeVenue(ctx, true); // fail on missing live prerequisites before rehearsing

  await rehearseThenExecute(ctx, { execute: values.execute }, async (v) => {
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
  });
});
