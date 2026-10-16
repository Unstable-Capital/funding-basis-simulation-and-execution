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
 * in flight to its end (so the rehearsal sees the money where it lands) (cli/engine-command.ts engineCommand). Before
 * anything is sent on each venue, the Hyperliquid account must hold no position in the hedge coin (nor use portfolio
 * margin), and the open must be able to run on the balances the transfer leaves (gas, the minimum notional): nothing
 * is bridged for an open that would be refused. With a position already open the start does nothing. Drills:
 * LFA_FAULTS with --drill (exec/faults.ts), armed for the live run with --execute, else for the rehearsal.
 *
 *   npm run start                                # rehearse with the real balances
 *   npm run start -- --fund 1000                 # rehearse with 1000 USDC in the fork wallet, none on Hyperliquid
 *   npm run start -- --fund-hyperliquid 1000     # rehearse with 1000 USDC on the paper Hyperliquid only
 *   npm run start -- --execute                   # rehearse, then start for real
 */
import { parseArgs } from "node:util";
import { errorLine, waitForArrival } from "../bridge/types.ts";
import { openContext, runCli } from "./context.ts";
import { engineCommand, runStart } from "./engine-command.ts";
import { liveBridge } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({
    options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, drill: { type: "boolean", default: false }, fund: { type: "string" }, "fund-hyperliquid": { type: "string" } },
  });
  const [chainUsd, perpUsd] = [values.fund, values["fund-hyperliquid"]].map((x) => (x === undefined ? undefined : Number(x)));
  if ([chainUsd, perpUsd].some((x) => x !== undefined && !(x >= 0))) throw new Error("--fund and --fund-hyperliquid take a number of USDC");
  const funded = chainUsd !== undefined || perpUsd !== undefined;
  if (values.execute && funded) throw new Error("--fund and --fund-hyperliquid are for rehearsals only");
  const ctx = await openContext();
  await engineCommand(
    ctx,
    {
      execute: values.execute,
      rebind: values.rebind,
      ...(funded && { fundUsd: chainUsd ?? 0, fundPerpUsd: perpUsd ?? 0 }),
      // A transfer an earlier run left in flight is followed to its end first, so that the rehearsal sees the money
      // where it lands; the live start then plans from the balances with it in (and sends no other for it).
      prepare: async (live) => {
        const bridge = liveBridge(ctx, live);
        for (const t of bridge.inFlight()) {
          console.log(`Transfer ${t.id} (${t.direction}) is still in flight from an earlier run: following it first.`);
          await waitForArrival(bridge, t.id, { onUpdate: (x) => console.log(`  transfer ${t.id}: ${x.status}${x.note ? ` (${x.note})` : ""}`), onError: (e) => console.log(`  transfer ${t.id}: status check failed, retrying (${errorLine(e)})`) });
        }
      },
    },
    (ev, report) => runStart(ctx, ev, report),
  );
});
