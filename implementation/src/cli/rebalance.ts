/**
 * `lfa rebalance`: the engine's goal run as a one-shot command (src/daemon/rebalance.ts), the operator's rebalance
 * request beside (or instead of) the daemon. With `--once`, exactly one engine tick: the daemon's per-interval tick by
 * hand, e.g. for a live test under a config with small triggers (LFA_CONFIG), or after a price signal. Without it, goal
 * run until quiescent (the episode, its transfer and the arrival). A writer: with --execute it holds the data
 * directory's journal (refused while `lfa run` holds it: stop the daemon first) and rehearses on a fork first, as the
 * other one-shot commands do (cli/engine-command.ts engineCommand: the signer, claimLive, the journal, the rehearsal,
 * then the live run). The rehearsal's paper Hyperliquid holds the live account's short (mirrorLiveShort). Drills:
 * LFA_FAULTS with --drill, armed for the live run with --execute, else for the rehearsal.
 *
 * A leg past its trigger whose plan has no step leaves the tick idle, and the summary says so. With small forced
 * triggers, mind the minimums (daemon/rebalance.ts): no re-centre bridges at ~$18 of equity. For a live acceptance
 * stage, `lfa rebalance --execute` drives the episode, its transfer and the arrival in one go.
 *
 *   npm run rebalance                          # rehearse goal run on the live position
 *   npm run rebalance -- --once --execute      # one tick of goal run, for real
 *   lfa rebalance --execute                    # goal run until quiescent, for real
 */
import { parseArgs } from "node:util";
import { mirrorLiveShort, openEpisodeNote, rebalanceSummary, runRebalance } from "../daemon/rebalance.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import { openContext, runCli } from "./context.ts";
import { engineCommand } from "./engine-command.ts";

runCli(async () => {
  const { values } = parseArgs({ options: { once: { type: "boolean", default: false }, execute: { type: "boolean", default: false }, rebind: { type: "boolean", default: false }, drill: { type: "boolean", default: false } } });
  const ctx = await openContext();
  const once = values.once;
  await engineCommand(ctx, { execute: values.execute, rebind: values.rebind }, async (ev, report) => {
    const account = ctx.env.HL_ACCOUNT_ADDRESS;
    if (!ev.venue.live && ev.hl instanceof PaperHyperliquid && account && ctx.config.mode === "live") {
      const said = await mirrorLiveShort(ev.hl, { readAccount: (a) => ctx.perp.readAccount(a), account }, ctx.market.hedge.coin);
      if (said) console.log(`(${said})`);
    }
    if (!ev.venue.live) {
      const note = openEpisodeNote(ctx.path(ctx.config.paths.journal));
      if (note) console.log(`(${note})`);
    }
    console.log(once ? "Rebalance: one tick of goal run" : "Rebalance: goal run until quiescent");
    const r = await runRebalance(ev, { once, onTick: (t) => report.afterTick(t) });
    console.log(rebalanceSummary(r, once));
  });
});
