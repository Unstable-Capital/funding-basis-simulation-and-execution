/**
 * Deploy the strategy wallet's LeverageExecutor and prove it with a $20 canary (src/executor/deploy.ts): the executor
 * (the one recorded in state, verified, or a new one), every aggregator router allowed, Morpho's authorization given,
 * then a $20 long opened and closed through a real KyberSwap route. Always rehearses first on a local fork of the
 * market's chain as the strategy wallet (impersonated: its real balances, gas given on the fork); with --execute it
 * then deploys for real (mode "live"), records the executor in state, and runs the same canary on mainnet.
 *
 *   npm run deploy                                         # rehearse on a fork
 *   LFA_CONFIG=config/g0.live.json npm run deploy -- --execute
 */
import { parseArgs } from "node:util";
import type { AggregatorName } from "aggregator-service";
import { deployAndCanary } from "../executor/deploy.ts";
import { openContext, runCli } from "./context.ts";
import { rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, aggregator: { type: "string", multiple: true } },
  });
  const ctx = await openContext();
  const aggregators = values.aggregator as AggregatorName[] | undefined;
  await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind }, async (v) => {
    await deployAndCanary(ctx, v, { ...(aggregators && { aggregators }) });
  });
});
