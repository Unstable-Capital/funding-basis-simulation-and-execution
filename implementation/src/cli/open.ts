/**
 * Open the hedged position: the leveraged long, then an equal short. If the short fails or fills less than
 * 95%, both legs are unwound. Always rehearses first (long on a local fork of the market's chain; short on
 * Hyperliquid testnet in mode "testnet", otherwise on a paper Hyperliquid); sends for real only with --execute.
 *
 *   npm run open                              # rehearse with the planned equity from `npm run deposits`
 *   npm run open -- --equity 1000 --fund      # rehearse 1000 USDC with fork-funded balances
 *   npm run open -- --execute                 # rehearse, then open for real
 */
import { parseArgs } from "node:util";
import { openContext, runCli } from "./context.ts";
import { equityToOpen, openPosition } from "./lifecycle.ts";
import { liveTrader, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } } });
  const ctx = await openContext();
  const equityUsd = equityToOpen(ctx, values);
  if (values.execute) liveTrader(ctx); // fail on missing live prerequisites before rehearsing

  await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind, fundUsd: values.fund ? equityUsd : undefined }, async (v) => {
    await openPosition(ctx, v, equityUsd);
  });
});
