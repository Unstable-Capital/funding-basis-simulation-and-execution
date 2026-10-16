/**
 * Start from stablecoins (decision 4) on the engine: goal `start` (cli/engine-command.ts runStart). It reads the USDC
 * in the strategy wallet and on Hyperliquid, bridges what the derived split asks to move (grossed up for the
 * transfer's own fee, so both sides hold their share once it lands), waits for it to show on its destination, then
 * opens both legs at their targets: the long from the wallet's USDC, the short at collateral × ratio, its margin to
 * m_t. A start whose short fails after L0 goes flat (L4). Always rehearses first: on a local fork of the market's chain
 * with a paper Hyperliquid (Hyperliquid testnet in mode "testnet") through a fake bridge, on its own throwaway journal.
 * With --execute it then runs for real on the data directory's journal (paths.journal): run it again after a stop and
 * the engine resumes its episode by its keys, following a transfer already sent instead of sending another.
 *
 * Before rehearsing, --execute checks that the Hyperliquid signer acts for HL_ACCOUNT_ADDRESS and that this is the
 * strategy wallet's data directory (claimLive: `--rebind` after moving it), and follows a transfer an earlier run left
 * in flight to its end (so the rehearsal sees the money where it lands). With a position already open the start does
 * nothing. Drills: LFA_FAULTS with --drill (exec/faults.ts).
 *
 *   npm run start                                # rehearse with the real balances
 *   npm run start -- --fund 1000                 # rehearse with 1000 USDC in the fork wallet, none on Hyperliquid
 *   npm run start -- --fund-hyperliquid 1000     # rehearse with 1000 USDC on the paper Hyperliquid only
 *   npm run start -- --execute                   # rehearse, then start for real
 */
import { parseArgs } from "node:util";
import { errorLine, waitForArrival } from "../bridge/types.ts";
import type { Journal } from "../state/journal.ts";
import { openContext, runCli } from "./context.ts";
import { engineJournal, runStart, withEngine } from "./engine-command.ts";
import { claimLive, liveBridge, liveTrader, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, drill: { type: "boolean", default: false }, fund: { type: "string" }, "fund-hyperliquid": { type: "string" } },
  });
  const [chainUsd, perpUsd] = [values.fund, values["fund-hyperliquid"]].map((x) => (x === undefined ? undefined : Number(x)));
  if ([chainUsd, perpUsd].some((x) => x !== undefined && !(x >= 0))) throw new Error("--fund and --fund-hyperliquid take a number of USDC");
  const funded = chainUsd !== undefined || perpUsd !== undefined;
  if (values.execute && funded) throw new Error("--fund and --fund-hyperliquid are for rehearsals only");
  const ctx = await openContext();

  let live: Journal | undefined;
  if (values.execute) {
    // A read: nothing is bridged to an account the signer cannot act for.
    await liveTrader(ctx).checkSigner();
    // Before the journal is opened for writing: this must be the strategy wallet's data directory.
    await claimLive(ctx, { rebind: values.rebind });
    live = engineJournal(ctx);
    // A transfer an earlier run left in flight is followed to its end first, so that the rehearsal sees the money where
    // it lands; the live start then plans from the balances with it in (and sends no other for it).
    const bridge = liveBridge(ctx, live);
    for (const t of bridge.inFlight()) {
      console.log(`Transfer ${t.id} (${t.direction}) is still in flight from an earlier run: following it first.`);
      await waitForArrival(bridge, t.id, { onUpdate: (x) => console.log(`  transfer ${t.id}: ${x.status}${x.note ? ` (${x.note})` : ""}`), onError: (e) => console.log(`  transfer ${t.id}: status check failed, retrying (${errorLine(e)})`) });
    }
  }

  try {
    await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind, fundUsd: funded ? (chainUsd ?? 0) : undefined, fundPerpUsd: funded ? (perpUsd ?? 0) : undefined, lock: false }, async (v) => {
      await withEngine(ctx, v, v.live ? live : undefined, (ev, report) => runStart(ctx, ev, report));
    });
  } finally {
    live?.close();
  }
});
