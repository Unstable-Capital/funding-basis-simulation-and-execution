/**
 * Move USDC between the strategy wallet and the Hyperliquid account (src/bridge/command.ts): `--to hl` from the wallet
 * on the market's chain to Hyperliquid perps, `--to base` back to the wallet (Hyperliquid takes its $1 fee on top of
 * the amount, from perps; a standard account's spot USDC is moved there first). `--usd N`, or `--all` (all of the
 * wallet's USDC, or all of Hyperliquid's but the fee). Always rehearses first, on a local fork of the market's chain
 * with a fake bridge and a paper Hyperliquid holding the real account's free USDC (Hyperliquid testnet's own float in
 * mode "testnet"); with --execute it then bridges for real (config.bridge, mode "live"), journaled in paths.journal:
 * run it again after a stop and it follows the transfer it started instead of sending another.
 *
 *   npm run bridge -- --to hl --usd 10                # rehearse
 *   npm run bridge -- --to base --usd 8 --execute     # rehearse, then bridge for real
 *   npm run bridge -- --to base --all --execute
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseTransferRequest, resumeTransfer, runTransfer, type TransferSteps } from "../bridge/command.ts";
import type { Bridge } from "../bridge/types.ts";
import { tokenBalance } from "../capital/deposits.ts";
import { Journal } from "../state/journal.ts";
import { openContext, runCli, type Context } from "./context.ts";
import { claimLive, liveBridge, liveTrader, rehearseThenExecute, type Venue } from "./venue.ts";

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
    live = { journal, bridge: liveBridge(ctx, journal) };
    // A command a stopped run left open is resumed on the live venues (its transfer followed, never sent again), and
    // this run's request is not acted on: run again for another transfer.
    const resumed = await resumeTransfer(live);
    if (resumed) {
      ctx.log.info("bridge_command", { live: true, request, id: resumed.id, resumed: true, transfer: resumed.transfer?.id, status: resumed.transfer?.status });
      return;
    }
  }

  await rehearseThenExecute(ctx, { execute: values.execute, rebind: values.rebind }, async (v) => {
    // A rehearsal journals in a throwaway file, through the fake bridge: its transfer exists only on this fork.
    const run = v.live ? live! : await rehearsal(v);
    const r = await runTransfer(steps(ctx, v, run), request);
    ctx.log.info("bridge_command", { live: v.live, request, id: r.id, resumed: r.resumed, transfer: r.transfer?.id, status: r.transfer?.status });
  });
});

async function rehearsal(v: Venue): Promise<{ journal: Journal; bridge: Bridge }> {
  const journal = new Journal(join(mkdtempSync(join(tmpdir(), "lfa-bridge-")), "journal.ndjson"));
  return { journal, bridge: await v.bridge(journal) };
}

function steps(ctx: Context, v: Venue, run: { journal: Journal; bridge: Bridge }): TransferSteps {
  return {
    ...run,
    minTransferUsd: ctx.config.bridge.minTransferUsd,
    balances: async () => {
      const perp = await v.perp();
      const [walletUsdc, hyperliquid] = await Promise.all([tokenBalance(v.client, ctx.market.depositAsset, v.user), perp.readAccount(perp.account)]);
      console.log(`Strategy wallet on ${ctx.market.chain}: ${walletUsdc} USDC · Hyperliquid ${perp.account} (${perp.network}): perps ${hyperliquid.withdrawable} · spot ${hyperliquid.spotUsdc} USDC`);
      return { walletUsdc, hyperliquid };
    },
    spotToPerps: async (usdc) => (await v.perp()).transferToPerp(usdc),
    // The rehearsal's fake bridge delivers within seconds.
    wait: v.live ? {} : { pollMs: 250 },
  };
}
