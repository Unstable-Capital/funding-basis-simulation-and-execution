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
import { contextTargets, openContext, runCli } from "./context.ts";
import { engineCommand, openCap, openConfig, openPreflight, runStart } from "./engine-command.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, drill: { type: "boolean", default: false }, fund: { type: "boolean", default: false }, equity: { type: "string" } },
  });
  const ctx = await openContext();
  const requested = values.equity !== undefined ? Number(values.equity) : ctx.store.load().capital?.lendingEquity;
  if (requested === undefined || !(requested > 0)) throw new Error("no equity to deploy: run `npm run deposits` first or pass --equity");
  if (values.execute && values.fund) throw new Error("--fund is for rehearsals only");
  const t = await contextTargets(ctx);
  // P6's checks on each venue first (nothing is sent when the short could not follow), then its effective config.
  let equityUsd = requested;
  await engineCommand(
    ctx,
    {
      execute: values.execute,
      rebind: values.rebind,
      ...(values.fund && { fundUsd: requested }),
      config: async (v) => {
        equityUsd = await openPreflight(ctx, v, t, requested);
        return openConfig(ctx.config, t, equityUsd);
      },
    },
    (ev, report) => runStart(ctx, ev, report, { capBy: openCap(equityUsd) }),
  );
});
