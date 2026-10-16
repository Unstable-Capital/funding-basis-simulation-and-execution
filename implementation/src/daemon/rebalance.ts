/**
 * `lfa rebalance` (SERVICE-PLAN P7b): goal run on the engine as a one-shot command, the operator's rebalance request.
 * `--once` is exactly one engine tick (resume, a fresh reading, the invariants, then one group of the open episode or of
 * a new plan): what the daemon does once per interval, by hand, for a live test with small triggers or after an
 * injected price signal. Without it the goal is driven until quiescent (driveGoal: the episode, the transfer it sent
 * and the arrival's episode, until a tick finds nothing to do and nothing in flight). Either way an episode the tick
 * leaves open (a transfer in flight, a retry waiting) is the daemon's, or the next `lfa rebalance`'s, to continue.
 *
 * Its rehearsal runs on a fork of the live chain (the wallet's real long) with a paper Hyperliquid; mirrorLiveShort
 * puts the live account's short on the paper one first (size, leverage, margin with unrealized PnL), so the rehearsal
 * plans what the live run will, rather than a hedge restore of a short the paper account never had.
 */
import type { Address } from "viem";
import type { Bridge } from "../bridge/types.ts";
import type { Engine, TickResult } from "../engine/types.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { resolveCommands } from "../engine/recover.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import type { HyperliquidAccount, PerpVenue } from "../perp/venue.ts";
import type { Journal } from "../state/journal.ts";
import { driveGoal, type DriveOptions, type DriveResult } from "../cli/engine-venue.ts";

export interface RebalanceVenue {
  engine: Engine;
  journal: Journal;
  bridge: Pick<Bridge, "inFlight">;
  venue: { live: boolean };
}

export interface RebalanceResult {
  /** The ticks run (one with `once`). */
  results: TickResult[];
  /** driveGoal's outcome; with `once`, the one tick's status. */
  outcome: DriveResult["outcome"] | TickResult["status"];
}

/**
 * One tick of goal run (`once`), or goal run driven until quiescent. A drive that halts, aborts or times out throws,
 * naming the open keys' `lfa resolve` commands; a single tick never throws for its status (it is reported).
 */
export async function runRebalance(ev: RebalanceVenue, o: { once?: boolean; onTick?: (r: TickResult) => void | Promise<void> } & Pick<DriveOptions, "pollMs" | "timeoutMs" | "now" | "sleep"> = {}): Promise<RebalanceResult> {
  const goal = { kind: "run" } as const;
  if (o.once) {
    const r = await ev.engine.tick(goal);
    await o.onTick?.(r);
    return { results: [r], outcome: r.status };
  }
  const r = await driveGoal(ev, goal, o);
  if (r.outcome !== "idle") {
    const log = new EpisodeLog(ev.journal);
    const open = log.openIds().flatMap((id) => log.load(id).open);
    const resolve = open.length > 0 ? `; open keys: ${resolveCommands(open).join(" | ")}` : "";
    throw new Error(`rebalance ${r.outcome === "timeout" ? "still waiting" : r.outcome}: ${r.last.reason}${resolve}${r.outcome === "timeout" ? " (the journal keeps it: run it again, or let `lfa run` continue)" : ""}`);
  }
  return { results: r.results, outcome: r.outcome };
}

/** What one tick (or the drive) did, in a line. */
export function rebalanceSummary(r: RebalanceResult, once: boolean): string {
  const last = r.results.at(-1)!;
  const ran = r.results.filter((x) => x.status === "ran" || x.status === "ended").length;
  if (once) {
    const next = last.status === "idle" ? "nothing to rebalance" : last.status === "halted" ? "halted (L5): `lfa resolve` lists what to settle" : "the daemon (or the next `lfa rebalance`) continues it";
    return `Rebalance, one tick: ${last.status}${last.episode ? ` (episode ${last.episode})` : ""}: ${last.reason}; ${next}.`;
  }
  return ran === 0 ? `Rebalance: nothing to do (${last.reason}).` : `Rebalance: ${ran} tick(s) acted; now ${last.status}: ${last.reason}.`;
}

/**
 * Put the live account's `coin` short on a rehearsal's paper Hyperliquid (see the module comment): its mark moved to the
 * live entry for the fill, the isolated leverage set, the size sold there, the mark put back (the same unrealized PnL
 * as live), then the isolated margin moved by what the deposits differ (so the margin with unrealized PnL is the live
 * one, also where it sits under notional / leverage: a perp past its trigger after a rise, the case a rebalance acts
 * on), and what was credited for it taken back. A paper account that already holds a short, or a live account with none, is left alone. Returns what it did.
 */
export async function mirrorLiveShort(paper: PaperHyperliquid, live: Pick<PerpVenue, "readAccount"> & { account: Address }, coin: string): Promise<string | undefined> {
  const account: HyperliquidAccount = await live.readAccount(live.account);
  const p = account.positions.find((x) => x.coin === coin && x.size < 0);
  if (!p) return undefined;
  if ((await paper.readState(coin)).position) return undefined;
  if (p.leverage.type !== "isolated") throw new Error(`the live ${coin} short is cross-margined; the paper venue is isolated only`);
  const m = await paper.readMarket(coin);
  const size = -p.size;
  const free = (await paper.readAccount(paper.account)).withdrawable;
  // Enough to open at the setting, pay the fee, and reach the live margin (its deposit can exceed the opening margin).
  paper.credit(Math.max(p.marginUsed, 0) + size * Math.max(p.entryPrice, m.mark) * (1 / p.leverage.value + 0.02));
  paper.setMark(p.entryPrice);
  await paper.updateLeverage(m.asset, p.leverage.value);
  await paper.order({ ...m, mark: p.entryPrice, mid: p.entryPrice, side: "sell", size: size.toFixed(m.szDecimals), limitPrice: String(Math.floor(p.entryPrice * 0.95)), notionalUsd: size * p.entryPrice });
  paper.setMark(m.mark, m.mid);
  // Same size, entry and mark: the same unrealized PnL, so the margins with it differ by the deposits alone.
  const delta = p.marginUsed - (await paper.readState(coin)).position!.margin;
  let note = "";
  if (Math.abs(delta) >= 0.01) {
    try {
      await paper.updateIsolatedMargin(m.asset, Math.round(delta * 1e6) / 1e6);
    } catch (err) {
      note = ` (its margin could not be moved to the live one: ${(err as Error).message})`;
    }
  }
  const extra = (await paper.readAccount(paper.account)).withdrawable - free;
  if (extra > 1e-6) paper.withdraw(extra);
  return `the paper Hyperliquid holds the live ${coin} short: ${size} at ${p.leverage.value}x isolated, entry ${p.entryPrice}, margin ${p.marginUsed.toFixed(2)} USDC with unrealized PnL${note}`;
}
