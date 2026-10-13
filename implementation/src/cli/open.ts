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
import { openContext, runCli } from "./context.ts";
import { equityToOpen, openPosition } from "./lifecycle.ts";
import { hedgeVenue, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } } });
  const ctx = await openContext();
  const equityUsd = equityToOpen(ctx, values);
  if (values.execute) hedgeVenue(ctx, true); // fail on missing live prerequisites before rehearsing

  await rehearseThenExecute(ctx, { execute: values.execute, fundUsd: values.fund ? equityUsd : undefined }, async (v) => {
    await openPosition(ctx, v, equityUsd);
  });
});
