/**
 * Open the leveraged long alone, in one transaction (`npm run open` opens it hedged). Always rehearses on a
 * local fork of the market's chain first; sends for real only with --execute (mode "live", state "funded").
 *
 *   npm run open-long                      # rehearse with the planned equity from `npm run deposits`
 *   npm run open-long -- --equity 1000 --fund   # rehearse 1000 USDC with fork-funded balances
 *   npm run open-long -- --execute         # rehearse, then open for real
 */
import { parseArgs } from "node:util";
import { openContext, runCli } from "./context.ts";
import { equityToOpen, openLong } from "./lifecycle.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } } });
  const ctx = await openContext();
  const equityUsd = equityToOpen(ctx, values);

  await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind, fundUsd: values.fund ? equityUsd : undefined }, async (v) => {
    const { exposure } = await openLong(ctx, v, equityUsd);
    const { coin } = ctx.market.hedge;
    if (v.live) console.log(`State is now "long-open". Nothing hedges it: short ${exposure.toFixed(6)} ${coin} yourself, or close it with \`npm run close -- --execute\`.`);
  });
});
