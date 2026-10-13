/**
 * Close the hedged position: quote the long's close, buy back the short, then unwind the long; either leg
 * may already be gone. Always rehearses the long on a mainnet fork first (the short on testnet when
 * configured, otherwise only planned); --execute for real.
 *
 *   npm run close
 *   npm run close -- --execute
 */
import { parseArgs } from "node:util";
import { openContext, runCli } from "./context.ts";
import { closePosition } from "./lifecycle.ts";
import { hedgeVenue, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false } } });
  const ctx = await openContext();
  if (values.execute) hedgeVenue(ctx, true); // fail on missing live prerequisites before rehearsing
  await rehearseThenExecute(ctx, { execute: values.execute }, (v) => closePosition(ctx, v));
});
