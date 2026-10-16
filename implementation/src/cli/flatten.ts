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
import type { Journal } from "../state/journal.ts";
import { openContext, runCli } from "./context.ts";
import { engineJournal, runFlat, withEngine } from "./engine-command.ts";
import { claimLive, liveTrader, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, drill: { type: "boolean", default: false } } });
  const ctx = await openContext();
  let live: Journal | undefined;
  if (values.execute) {
    await liveTrader(ctx).checkSigner();
    await claimLive(ctx, { rebind: values.rebind });
    live = engineJournal(ctx);
  }
  try {
    await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind, lock: false }, async (v) => {
      await withEngine(ctx, v, v.live ? live : undefined, (ev, report) => runFlat(ctx, ev, report, { flatten: true }));
    });
  } finally {
    live?.close();
  }
});
