/**
 * Open the hedged position from the balances as they are, on the engine: goal start for `--equity` of lending equity
 * (else the plan `npm run deposits` recorded), with no transfer (cli/engine-command.ts openConfig): the long, then the
 * short at collateral × ratio with its margin to m_t. P6's checks come first (openPreflight): Hyperliquid must hold the
 * margin of that short, or nothing is sent. A short that fails after L0 goes flat (L4): the long is closed again.
 * Always rehearses first (long on a local fork of the market's chain; short on Hyperliquid testnet in mode "testnet",
 * otherwise on a paper Hyperliquid); sends for real only with --execute. `npm run start` also bridges to the split.
 *
 *   npm run open                              # rehearse with the planned equity from `npm run deposits`
 *   npm run open -- --equity 1000 --fund      # rehearse 1000 USDC with fork-funded balances
 *   npm run open -- --execute                 # rehearse, then open for real
 */
import { parseArgs } from "node:util";
import type { Journal } from "../state/journal.ts";
import { contextTargets, openContext, runCli } from "./context.ts";
import { engineJournal, openConfig, openPreflight, runStart, withEngine } from "./engine-command.ts";
import { claimLive, liveTrader, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, drill: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } },
  });
  const ctx = await openContext();
  const requested = values.equity !== undefined ? Number(values.equity) : ctx.store.load().capital?.lendingEquity;
  if (requested === undefined || !(requested > 0)) throw new Error("no equity to deploy: run `npm run deposits` first or pass --equity");
  if (values.execute && values.fund) throw new Error("--fund is for rehearsals only");
  let live: Journal | undefined;
  if (values.execute) {
    await liveTrader(ctx).checkSigner();
    await claimLive(ctx, { rebind: values.rebind });
    live = engineJournal(ctx);
  }
  const t = await contextTargets(ctx);
  try {
    await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind, fundUsd: values.fund ? requested : undefined, lock: false }, async (v) => {
      const equityUsd = await openPreflight(ctx, v, t, requested);
      await withEngine(ctx, v, v.live ? live : undefined, (ev, report) => runStart(ctx, ev, report), { config: openConfig(ctx.config, t, equityUsd) });
    });
  } finally {
    live?.close();
  }
});
