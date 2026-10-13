/**
 * Close (or shrink with --fraction) the leveraged long in one transaction. Always rehearses on a local
 * mainnet fork first; sends for real only with --execute (mode "live").
 *
 *   npm run close-long                       # rehearse closing the whole position
 *   npm run close-long -- --fraction 0.25    # rehearse shrinking it by a quarter
 *   npm run close-long -- --execute          # rehearse, then close for real
 */
import { parseArgs } from "node:util";
import { formatUnits } from "viem";
import { sendCalls } from "../chain/send.ts";
import { planClose } from "../strategy/long.ts";
import { openContext, pct, runCli } from "./context.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, fraction: { type: "string", default: "1" } } });
  const fraction = Number(values.fraction);
  const ctx = await openContext();
  const { config, market, store, log } = ctx;

  await rehearseThenExecute(ctx, { execute: values.execute }, async (v) => {
    const plan = await planClose({ config, market, lending: v.lending, client: v.client, chainId: 1, executor: v.executor, user: v.user, fraction });
    console.log(`${fraction === 1 ? "Close" : `Shrink by ${pct(fraction)}`}: flash ${formatUnits(plan.flash, market.loan.decimals)} ${market.loan.symbol}, swap back ${formatUnits(plan.quote.amountIn, market.collateral.decimals)} ${market.collateral.symbol}`);
    const receipts = await sendCalls(v.client, v.wallet, plan.calls, {
      gasMultiplier: config.execution.gasMultiplier,
      onSent: (c, r) => console.log(`  ✓ ${c.description} (gas ${r.gasUsed})`),
    });
    const pos = await v.lending.readPosition(v.user);
    console.log(`  Remaining: ${formatUnits(pos.collateral, market.collateral.decimals)} ${market.collateral.symbol} · ${formatUnits(pos.debt, market.loan.decimals)} ${market.loan.symbol} debt`);
    log.info("close_long", { live: v.live, fraction, txs: receipts.map((r) => r.transactionHash) });
    if (v.live && fraction === 1) {
      store.save({ ...store.load(), stage: "idle", long: undefined, capital: undefined });
      console.log('State is now "idle". Run `npm run deposits` before opening again.');
    }
  });
});
