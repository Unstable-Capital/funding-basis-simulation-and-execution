/**
 * Start from stablecoins: read the USDC in the strategy wallet and on Hyperliquid, bridge what the derived split asks
 * to move, then open both legs at their targets (src/startup/start.ts). Always rehearses first: the long on a local
 * fork of the market's chain, the short on a paper Hyperliquid (Hyperliquid testnet in mode "testnet"), through a
 * fake bridge. With --execute it then runs for real: the real bridge (config.bridge), the market's chain and
 * Hyperliquid mainnet. Every step is journaled (paths.journal): run it again after a stop and it resumes, following a
 * transfer already sent instead of sending another.
 *
 * Before rehearsing, --execute checks that the Hyperliquid signer acts for HL_ACCOUNT_ADDRESS and that this is the
 * strategy wallet's data directory (claimLive: `--rebind` after moving it), settles what an earlier run left on the
 * live venues (a transfer in flight, a start-up stopped while opening), and needs state "idle" or "funded".
 *
 *   npm run start                                # rehearse with the real balances
 *   npm run start -- --fund 1000                 # rehearse with 1000 USDC in the fork wallet, none on Hyperliquid
 *   npm run start -- --fund-hyperliquid 1000     # rehearse with 1000 USDC on the paper Hyperliquid only
 *   npm run start -- --execute                   # rehearse, then start for real
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Bridge } from "../bridge/types.ts";
import { Journal } from "../state/journal.ts";
import { follow, readLegs, recordStage, settleOpening, startPosition } from "../startup/start.ts";
import { openContext, runCli } from "./context.ts";
import { claimLive, liveBridge, liveTrader, rehearseThenExecute } from "./venue.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, fund: { type: "string" }, "fund-hyperliquid": { type: "string" } } });
  const [chainUsd, perpUsd] = [values.fund, values["fund-hyperliquid"]].map((x) => (x === undefined ? undefined : Number(x)));
  if ([chainUsd, perpUsd].some((x) => x !== undefined && !(x >= 0))) throw new Error("--fund and --fund-hyperliquid take a number of USDC");
  const funded = chainUsd !== undefined || perpUsd !== undefined;
  if (values.execute && funded) throw new Error("--fund and --fund-hyperliquid are for rehearsals only");
  const ctx = await openContext();

  let live: { journal: Journal; bridge: Bridge } | undefined;
  if (values.execute) {
    // A read: nothing is bridged to an account the signer cannot act for.
    const trader = liveTrader(ctx);
    await trader.checkSigner();
    // Before the journal is opened for writing: this must be the strategy wallet's data directory.
    const { address: user } = await claimLive(ctx, { rebind: values.rebind });
    const journal = new Journal(ctx.path(ctx.config.paths.journal));
    live = { journal, bridge: liveBridge(ctx, journal) };
    // A transfer an earlier run left in flight is followed to its end first, so that the rehearsal sees the money
    // where it lands (the live run then waits for its start-up's transfer to show, and sends no other).
    for (const t of live.bridge.inFlight()) await follow(live.bridge, t.id);
    // A start-up stopped while opening is settled on the live legs: the rehearsal's fork holds the real long, but its
    // paper Hyperliquid not the real short.
    if (await settleOpening({ journal, record: recordStage(ctx, true), legs: () => readLegs(ctx, { client: ctx.chain.client, lending: ctx.lending, user }, trader) })) return;
    const { stage } = ctx.store.load();
    if (stage !== "idle" && stage !== "funded") throw new Error(`state is "${stage}"; starting for real needs "idle" or "funded" (\`npm run close -- --execute\` closes a position)`);
  }

  // A rehearsal journals in a throwaway file: its transfers and fork exist only for this run.
  await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind, fundUsd: funded ? (chainUsd ?? 0) : undefined, fundPerpUsd: funded ? (perpUsd ?? 0) : undefined, lock: false }, async (v) => {
    if (v.live) return void (await startPosition(ctx, v, live!));
    const j = new Journal(join(mkdtempSync(join(tmpdir(), "lfa-start-")), "journal.ndjson"));
    await startPosition(ctx, v, { journal: j, bridge: await v.bridge(j), wait: { pollMs: 250 } });
  });
});
