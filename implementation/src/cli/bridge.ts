/**
 * Move USDC between the strategy wallet and the Hyperliquid account (src/bridge/command.ts): `--to hl` from the wallet
 * on the market's chain to Hyperliquid perps, `--to base` back to the wallet (Hyperliquid takes its $1 fee on top of
 * the amount, from perps; a standard account's spot USDC is moved there first). `--usd N`, or `--all` (all of the
 * wallet's USDC, or all of Hyperliquid's but the fee). Always rehearses first, on a local fork of the market's chain
 * with a fake bridge and a paper Hyperliquid holding the real account's free USDC (Hyperliquid testnet's own float in
 * mode "testnet"); with --execute it then bridges for real (config.bridge, mode "live"), journaled in paths.journal:
 * run it again after a stop and it follows the transfer it started instead of sending another. It never touches the
 * executor contract, and refuses --execute while a start-up or an engine episode is open (their bridge steps rely on
 * the balances and adopt the transfers they find).
 *
 *   npm run bridge -- --to hl --usd 10                # rehearse
 *   npm run bridge -- --to base --usd 8 --execute     # rehearse, then bridge for real
 *   npm run bridge -- --to base --all --execute
 */
import { parseArgs } from "node:util";
import { parseTransferRequest, resumeTransfer, runTransfer, venueTransferSteps } from "../bridge/command.ts";
import type { Bridge } from "../bridge/types.ts";
import { EPISODE_KIND } from "../engine/types.ts";
import { STARTUP_KIND } from "../startup/plan.ts";
import { Journal } from "../state/journal.ts";
import { openContext, runCli } from "./context.ts";
import { withRehearsalJournal } from "./engine-venue.ts";
import { claimLive, liveBridge, liveTrader, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { to: { type: "string" }, usd: { type: "string" }, all: { type: "boolean", default: false }, execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false } },
  });
  const request = parseTransferRequest(values);
  const ctx = await openContext();

  let live: { journal: Journal; bridge: Bridge } | undefined;
  if (values.execute) {
    // A read: nothing is bridged from or to an account the signer cannot act for (a withdrawal needs its own key).
    await liveTrader(ctx).checkSigner();
    // Before the journal is opened for writing: this must be the strategy wallet's data directory.
    await claimLive(ctx, { rebind: values.rebind });
    const journal = new Journal(ctx.path(ctx.config.paths.journal));
    const open = [...journal.open(STARTUP_KIND), ...journal.open(EPISODE_KIND)];
    if (open.length > 0) {
      journal.close();
      throw new Error(
        `${open.map((a) => `${a.kind} ${a.id}`).join(", ")} is open: its bridge step relies on these balances and would take a transfer sent now as its own. ` +
          "Finish it first (`npm run start -- --execute` or `npm run close -- --execute` resumes an engine episode; `lfa resolve` settles its open keys; `npm run close -- --execute` ends P6's start-up once both legs are flat), then bridge.",
      );
    }
    live = { journal, bridge: liveBridge(ctx, journal) };
    // A command a stopped run left open is resumed on the live venues (its transfer followed, never sent again), and
    // this run's request is not acted on: run again for another transfer.
    const resumed = await resumeTransfer(live);
    if (resumed) {
      ctx.log.info("bridge_command", { live: true, request, id: resumed.id, resumed: true, transfer: resumed.transfer?.id, status: resumed.transfer?.status });
      return;
    }
  }

  // The executor contract is not this command's: neither deployed nor set up, on the fork or live.
  await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind, executor: false, lock: false }, async (v) => {
    // A rehearsal journals in a throwaway file (removed afterwards), through the fake bridge: its transfer exists only on this fork.
    const r = v.live ? await runTransfer(venueTransferSteps(ctx, v, live!), request) : await withRehearsalJournal(async (journal) => runTransfer(venueTransferSteps(ctx, v, { journal, bridge: await v.bridge(journal) }), request));
    ctx.log.info("bridge_command", { live: v.live, request, id: r.id, resumed: r.resumed, transfer: r.transfer?.id, status: r.transfer?.status });
  });
});
