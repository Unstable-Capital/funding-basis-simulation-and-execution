/**
 * Close the position on the engine: goal `flat` (cli/engine-command.ts runFlat). The long's close is quoted, sent and
 * confirmed on the chain, and only then the short bought back (reduce-only, at 50, then 150, then 300 bps); a refused
 * or unconfirmed close leaves the short in place (still hedged). Either leg may already be gone. An episode the engine
 * left open (a rebalance, a start) is finished first, by its keys; `npm run flatten` abandons it instead.
 * `--consolidate` then bridges Hyperliquid's free USDC to the chain (less the withdrawal's reserve), journaled as the
 * flat's bridge step, and waits for it to arrive. Always rehearses first on a local fork (the short on testnet in mode
 * "testnet", otherwise on a paper Hyperliquid, which holds no short); --execute for real.
 *
 *   npm run close
 *   npm run close -- --consolidate --execute
 */
import { parseArgs } from "node:util";
import { openContext, runCli } from "./context.ts";
import { engineCommand, runFlat } from "./engine-command.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, consolidate: { type: "boolean", default: false }, drill: { type: "boolean", default: false } },
  });
  const ctx = await openContext();
  await engineCommand(ctx, { execute: values.execute, rebind: values.rebind, flat: true }, (ev, report) => runFlat(ctx, ev, report, { consolidate: values.consolidate }));
});
