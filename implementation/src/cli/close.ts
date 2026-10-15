/**
 * Close the hedged position chain first: the long's close is quoted, sent and confirmed, and only then the short
 * bought back; a refused or unconfirmed close leaves the short in place (still hedged). Either leg may already be
 * gone. Always rehearses the long on a local fork first (the short on testnet in mode "testnet", otherwise on a paper
 * Hyperliquid, which holds no short); --execute for real.
 *
 *   npm run close
 *   npm run close -- --execute
 */
import { parseArgs } from "node:util";
import { openContext, runCli } from "./context.ts";
import { closePosition } from "./lifecycle.ts";
import { liveTrader, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false } } });
  const ctx = await openContext();
  if (values.execute) liveTrader(ctx); // fail on missing live prerequisites before rehearsing
  await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind }, async (v) => void (await closePosition(ctx, v)));
});
