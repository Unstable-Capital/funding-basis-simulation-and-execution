/**
 * Reach flat from any state, on the engine: an episode left open (a rebalance waiting, a start half done, one halted
 * once its keys settled) is ended by the operator, handing over to goal `flat` (an emergency, a hedge restore or a flat
 * runs on), then flat runs (cli/engine-command.ts runFlat): the long's close confirmed on the chain, then the
 * reduce-only buy-back. Keys whose outcome stays unknown stop it with their `lfa resolve` commands; with Hyperliquid
 * down nothing is closed (the long is kept, hedged) and it halts. Always rehearses first on a local fork; --execute for
 * real (mode "live"). `npm run close` finishes an open episode instead of abandoning it, and can consolidate.
 *
 *   npm run flatten
 *   npm run flatten -- --execute
 */
import { parseArgs } from "node:util";
import { openContext, runCli } from "./context.ts";
import { engineCommand, runFlat } from "./engine-command.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, drill: { type: "boolean", default: false } } });
  const ctx = await openContext();
  await engineCommand(ctx, { execute: values.execute, rebind: values.rebind, flat: true }, (ev, report) => runFlat(ctx, ev, report, { flatten: true }));
});
