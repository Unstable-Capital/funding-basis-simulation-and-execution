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
 * plans what the live run will, rather than a hedge restore of a short the paper account never had. The rehearsal's
 * journal is a throwaway one: while the live journal has an episode open (a re-centre whose transfer is in flight,
 * say), the live tick continues that episode and the rehearsal plans afresh from the fork's state; openEpisodeNote says
 * so before the rehearsal. For a live acceptance stage, `lfa rebalance --execute` (until quiescent) is the one to use.
 *
 * A leg past its trigger whose plan has no step (too little to bridge, a resize under Hyperliquid's $10 order minimum)
 * leaves the engine idle: the summary says so rather than "nothing to rebalance" (pastTrigger). At G0's size (~$18 of
 * equity) no forced re-centre bridges; at ~$200, a perp-forced one bridges with gap ≥ 0.02 and a lending-forced one
 * with gap ≥ 0.05 (the transfer must clear minTransferUsd, and from Hyperliquid also its $1 fee and reserve).
 */
import { existsSync } from "node:fs";
import type { Address } from "viem";
import type { Bridge } from "../bridge/types.ts";
import type { Engine, TickResult } from "../engine/types.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { resolveCommands } from "../engine/recover.ts";
import { PaperHyperliquid } from "../perp/paper.ts";
import type { HyperliquidAccount, PerpVenue } from "../perp/venue.ts";
import { Journal } from "../state/journal.ts";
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

/**
 * The leg an idle tick's reason says is past its trigger (the policy's re-centre whose plan has no step), if any: the
 * re-centre's reason starts with what fired (rebalance/policy.ts recentre: "lending at 9.8%, below its 10.0% trigger…").
 */
export function pastTrigger(r: Pick<TickResult, "status" | "reason">): string | undefined {
  if (r.status !== "idle") return undefined;
  return /^(lending|perp) at [\d.]+%, below its [\d.]+% trigger/.exec(r.reason)?.[1] ?? (/^leverage [\d.]+x, below /.test(r.reason) ? "leverage" : undefined);
}

const NO_STEP = "but the plan has no step (too little to bridge, or a resize under Hyperliquid's $10 order minimum)";

/** What one tick (or the drive) did, in a line. */
export function rebalanceSummary(r: RebalanceResult, once: boolean): string {
  const last = r.results.at(-1)!;
  const ran = r.results.filter((x) => x.status === "ran" || x.status === "ended").length;
  const leg = pastTrigger(last);
  if (once) {
    const next =
      last.status === "idle"
        ? leg
          ? `${leg} past its trigger, ${NO_STEP}`
          : "nothing to rebalance"
        : last.status === "halted"
          ? last.unread
            ? "a venue cannot be read (nothing journaled): run it again once it answers"
            : "halted (L5): `lfa resolve` lists what to settle"
          : "the daemon (or the next `lfa rebalance`) continues it";
    return `Rebalance, one tick: ${last.status}${last.episode ? ` (episode ${last.episode})` : ""}: ${last.reason}; ${next}.`;
  }
  if (ran === 0) return leg ? `Rebalance: ${leg} past its trigger, ${NO_STEP}: ${last.reason}.` : `Rebalance: nothing to do (${last.reason}).`;
  return `Rebalance: ${ran} tick(s) acted; now ${last.status}: ${last.reason}.`;
}

/**
 * Before a rehearsal (see the module comment): the episodes open in the live journal at `path`, which the live run
 * continues (the rehearsal, on its own journal, plans afresh); undefined when none is.
 */
export function openEpisodeNote(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const log = new EpisodeLog(new Journal(path, { readOnly: true }));
  const open = log.openIds().map((id) => log.load(id));
  if (open.length === 0) return undefined;
  const what = open.map((e) => `${e.id} (${e.planGoal.kind}/${e.planKind}${e.plan.cause ? `/${e.plan.cause}` : ""}: ${e.plan.reason})`).join("; ");
  return `the live run continues episode ${what}; the rehearsal below plans afresh from the fork's state, so it may show another plan than the live tick runs`;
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
