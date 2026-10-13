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
import { parseUnits } from "viem";
import { openContext, runCli } from "./context.ts";
import { hedgeVenue } from "./hedge-venue.ts";
import { openPosition } from "./lifecycle.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } } });
  const ctx = await openContext();
  const state = ctx.store.load();
  const equityUsd = values.equity !== undefined ? Number(values.equity) : state.capital?.lendingEquity;
  if (!equityUsd || !(equityUsd > 0)) throw new Error("no equity to deploy: run `npm run deposits` first or pass --equity");
  if (values.execute && state.stage !== "funded") throw new Error(`state is "${state.stage}"; opening for real needs "funded"`);
  const deposit = ctx.config.strategy.depositAsset;
  const fundUsdc = values.fund ? parseUnits(equityUsd.toFixed(deposit.decimals), deposit.decimals) : undefined;

  // Fail on missing live prerequisites before rehearsing.
  if (values.execute) hedgeVenue(ctx, true);

  await rehearseThenExecute(ctx, { execute: values.execute, fundUsdc }, async (v) => {
    await openPosition(ctx, v, equityUsd);
  });
});
