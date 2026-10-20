/**
 * isSafe, the breakers and the other rules the engine reads from episode history (SERVICE-PLAN decision 5). isSafe is
 * what every tick reports and every test of the engine ends on; the breakers stop non-emergency work (L5) but never
 * flatten, and never stop an invariant (an emergency, or the hedge restore) or a flat (it only reduces exposure).
 */
import { distances, hedgeToleranceUsd, type PolicyState, type Step } from "../rebalance/policy.ts";
import type { Targets } from "../strategy/targets.ts";
import type { EpisodeState } from "./episode.ts";
import { EXECUTION, STEP_VENUE, type ActionKey, type EngineConfig, type EpisodeEntry, type Goal, type LegState, type OpenAction, type SafeVerdict, type Staged } from "./types.ts";

/** The long's hedge-coin exposure, the collateral still in the wallet counted with it (as the policy counts it). */
export const exposure = (s: Pick<PolicyState, "collateral" | "walletCollateral" | "ratio">) => (s.collateral + (s.walletCollateral ?? 0)) * s.ratio;

/** `size` in whole lots of `lot` (rounded by `round`), as a clean decimal (k × 10^−szDecimals); as is without a lot. */
export const onLots = (size: number, lot: number, round: (x: number) => number = Math.round) => (lot > 0 ? Number((round(size / lot + 1e-9) * lot).toFixed(12)) : size);

/** |Q·r − S| × mark, and what isSafe allows of it: the policy's hedge tolerance (hedgeToleranceUsd), Q with the wallet's collateral. */
export function netDelta(s: PolicyState, maxNetDeltaRatio: number): { netDeltaUsd: number; toleranceUsd: number; netLong: boolean } {
  const q = exposure(s);
  return {
    netDeltaUsd: Math.abs(q - s.short) * s.mark,
    toleranceUsd: hedgeToleranceUsd({ ...s, collateral: q / s.ratio }, maxNetDeltaRatio),
    netLong: q > s.short,
  };
}

/** The hedge is off by more than its tolerance. */
export function unhedged(s: PolicyState, maxNetDeltaRatio: number): boolean {
  const nd = netDelta(s, maxNetDeltaRatio);
  return nd.netDeltaUsd > nd.toleranceUsd;
}

/** A leg is below its emergency distance. */
export function belowEmergency(s: PolicyState, t: Targets): boolean {
  const d = distances(s, t);
  return d.lending < t.lending.emergency || d.perp < t.perp.emergency;
}

/**
 * Hedged within tolerance, both legs at or above their emergency distances, and no key open (an outcome not known yet).
 * `unseen`: why the reading may not show the venues as they are (a venue down, a read after a step that failed); each
 * makes the verdict unsafe, since what it does not show cannot be vouched for.
 */
export function isSafe(s: PolicyState, t: Targets, maxNetDeltaRatio: number, open: readonly OpenAction[], unseen: readonly string[] = []): SafeVerdict {
  const { netDeltaUsd, toleranceUsd } = netDelta(s, maxNetDeltaRatio);
  const d = distances(s, t);
  const reasons = [
    ...(netDeltaUsd > toleranceUsd ? [`net delta ${netDeltaUsd.toFixed(2)} USD over its ${toleranceUsd.toFixed(2)} tolerance`] : []),
    ...(d.lending < t.lending.emergency ? [`lending ${(d.lending * 100).toFixed(2)}% from liquidation, below its ${(t.lending.emergency * 100).toFixed(2)}% emergency`] : []),
    ...(d.perp < t.perp.emergency ? [`perp ${(d.perp * 100).toFixed(2)}% from liquidation, below its ${(t.perp.emergency * 100).toFixed(2)}% emergency`] : []),
    ...(open.length > 0 ? [`${open.length} key(s) open: ${open.map((o) => `${o.episode}:${o.step}:${o.intent}`).join(", ")}`] : []),
    ...unseen,
  ];
  return { safe: reasons.length === 0, netDeltaUsd, toleranceUsd, reasons };
}

// ── Open keys (principle 2) ─────────────────────────────────────────────────────────────────────────────────────

/** The venue a step acts on: a bridge send to Hyperliquid burns on Base, a withdrawal leaves from Hyperliquid. */
export const venueOf = (step: Step): "base" | "hl" => (step.kind === "bridge" ? (step.direction === "fromHyperCore" ? "hl" : "base") : (STEP_VENUE[step.kind] as "base" | "hl"));

/** An open order key: an order that may still fill, or filled where no reading shows it yet. */
export const orderOpen = (open: readonly ActionKey[]) => open.some((k) => k.kind === "hlOrder");

/**
 * Whether the keys of ours still open (any episode's) keep `step` waiting. A Base key keeps nothing waiting (TxLane
 * orders sends by nonce and clears a lower one of ours that blocks it), nor does a transfer in flight. Outside an
 * emergency every Hyperliquid key keeps every Hyperliquid step waiting (only an emergency acts while an outcome is not
 * known; the plan halts). In an emergency (principle 7: it acts with each venue's own resources whenever a safe
 * action exists) only an open ORDER key does, and never for an addMargin:
 * - an order key open (pending until its settle horizon, or unknown) is an order that may still fill, or filled where
 *   no reading shows it yet: a new order sized on such a reading could double it, so no order goes out, nor what only
 *   serves one (a removeMargin staging a growth, a withdrawal spending what the steps before it freed);
 * - a margin or leverage key open cannot be doubled by anything a step sends: an order moves the short, which neither
 *   does; a new margin or leverage move is signed at its own nonce, and a nonce lands at most once (a fenced or
 *   processed one never again); each move is a compare-and-set on the fresh reading (ensureMargin, ensureShort find
 *   the venue moved, nothing done, when the open move lands in between), so a move that lands late is only a change
 *   the next reading shows;
 * - an addMargin trades nothing: it puts free USDC, sized on the fresh reading, onto the short, which only moves the
 *   perp further from liquidation; an open order that lands after it fills at most what is still free.
 */
export function waitsForKeys(step: Step, open: readonly ActionKey[], emergency: boolean): boolean {
  if (venueOf(step) !== "hl") return false;
  if (!emergency) return open.some((k) => k.kind === "hlOrder" || k.kind === "hlMargin" || k.kind === "hlLeverage");
  return step.kind !== "addMargin" && orderOpen(open);
}

// ── The hedge in one episode's journal ──────────────────────────────────────────────────────────────────────────

/**
 * The legs a step's `done` shows (hedgeOffSince, evidence.ts unhedgedWindows): its read-back, and a resize of the long
 * at its target (its intent's) where the read-back has no collateral, as engine.ts confirm() keeps it (the receipt
 * confirms the swap). A read-back that failed (actions.ts sendCalls: every RPC still behind the receipt's block) would
 * otherwise hide the shrink that took the hedge off until a later intent's `pre`; a rise's keeping close is followed by
 * its bridge, whose attempts can fail before they journal one (a quote refused, the source's read), so no window
 * would open: no budget on their retries, no hedge first.
 */
export function doneLegs(observed: LegState, target: Step | undefined): LegState {
  return target?.kind === "resizeLong" && observed.collateral === undefined ? { ...observed, collateral: target.collateral } : observed;
}

/**
 * Since when this episode's own steps have had the hedge off (recover.ts overBudget, and the hedge first: engine.ts
 * hedgeFirst): the journal time (ms) of the step result after which |Q·r − S| × mark passed the hedge tolerance, while
 * the legs as the episode's entries last show them are still off; undefined while they are hedged, and when the window
 * opened on a reading before any step of the episode had a result (not its own doing: a gap of another cause, which a
 * plan of its own restores). Journal-derived, so a restart keeps it (as l2Since). The legs are tracked as acceptance
 * measures its windows (evidence.ts unhedgedWindows): each intent's `pre` (a full reading) and each done's legs
 * (doneLegs: its own), at each done's mark; a failed attempt's `observed` too, a result when the attempt moved its venue
 * (a partial fill, a diverged move). A window a reading opens after a result that showed no leg opens at that result.
 */
export function hedgeOffSince(entries: readonly EpisodeEntry[], o: { ratio: number; lot: number; maxNetDeltaRatio: number; mark: number }): number | undefined {
  let q: number | undefined;
  let s: number | undefined;
  let mark = o.mark;
  /** The latest step result's time, and when the open window opened (undefined in it: before any result). */
  let result: number | undefined;
  let open: { since: number | undefined } | undefined;
  const targets = new Map<number, Step>();
  for (const e of entries) {
    if (!("index" in e)) continue;
    const at = Date.parse(e.at);
    let leg: LegState | undefined;
    if (e.phase === "intent") {
      leg = e.data.pre;
      targets.set(e.index, e.data.target);
    } else if (e.phase === "done") {
      leg = doneLegs(e.data.observed, targets.get(e.index));
      mark = e.data.prices.mark;
      result = at;
    } else if (e.phase === "failed" && e.data.observed) {
      leg = e.data.observed;
      if (e.data.class === "partial" || e.data.class === "diverged") result = at;
    } else continue;
    if (leg.collateral !== undefined) q = leg.collateral;
    if (leg.short !== undefined) s = leg.short;
    if (q === undefined || s === undefined) continue;
    const off = Math.abs(q * o.ratio - s) * mark > hedgeToleranceUsd({ collateral: q, ratio: o.ratio, short: s, mark, lot: o.lot }, o.maxNetDeltaRatio);
    if (!off) open = undefined;
    else open ??= { since: e.phase === "intent" ? result : at };
  }
  return open?.since;
}

// ── Rules over episode history (newest first) ────────────────────────────────────────────────────────────────────

/**
 * The breakers, over a rolling EXECUTION.breakerWindowMs (journal times): an episode costing more than
 * maxEpisodeCostUsd, the window's cost over maxDailyCostUsd, or EXECUTION.maxAbortedEpisodes aborted episodes. An
 * episode aborted at an armed fault point (`aborted:drill`) counts for none of them. The operator's own exits are no
 * failure of the strategy and never count as aborted: an episode planned for goal flat (`close`, `flatten`; one that
 * halted is aborted when the operator runs it again) and one the operator ended (`by: operator`, flatten's hand-over).
 * Returns why one trips.
 */
export function breaker(episodes: Iterable<EpisodeState>, e: EngineConfig, now: number): string | undefined {
  const since = now - EXECUTION.breakerWindowMs;
  const counted = [...episodes].filter((x) => x.end !== "aborted:drill" && (x.endedAt === undefined || x.endedAt >= since));
  const costly = counted.find((x) => x.costUsd > e.maxEpisodeCostUsd);
  if (costly) return `episode ${costly.id} cost ${costly.costUsd.toFixed(2)} USD, over engine.maxEpisodeCostUsd (${e.maxEpisodeCostUsd})`;
  const daily = counted.reduce((a, x) => a + x.costs.filter((c) => c.at >= since).reduce((b, c) => b + c.usd, 0), 0);
  if (daily > e.maxDailyCostUsd) return `${daily.toFixed(2)} USD spent in 24 h, over engine.maxDailyCostUsd (${e.maxDailyCostUsd})`;
  const aborted = counted.filter((x) => x.end === "aborted" && x.endedBy !== "operator" && x.planGoal.kind !== "flat").length;
  if (aborted >= EXECUTION.maxAbortedEpisodes) return `${aborted} episodes aborted in 24 h (at most ${EXECUTION.maxAbortedEpisodes - 1})`;
  return undefined;
}

/** The episodes newest first while they ended inside the breakers' window (and any still open). */
export function inWindow(newestFirst: Iterable<EpisodeState>, now: number): EpisodeState[] {
  const since = now - EXECUTION.breakerWindowMs;
  const out: EpisodeState[] = [];
  for (const ep of newestFirst) {
    if (ep.end && ep.endedAt! < since) break;
    out.push(ep);
  }
  return out;
}

/** Principle 8: how many of the latest episodes were planned with `fingerprint` in a row, and when the last of them ended. */
export function sameStreak(newestFirst: Iterable<EpisodeState>, fingerprint: string): { streak: number; lastEnd: number } {
  let streak = 0;
  let lastEnd = 0;
  for (const ep of newestFirst) {
    if (ep.planFingerprint !== fingerprint) break;
    streak++;
    lastEnd = Math.max(lastEnd, ep.endedAt ?? 0);
  }
  return { streak, lastEnd };
}

/**
 * The goal an abort named, with what it left staged, while no episode of a goal has been planned since (an emergency
 * or a hedge restore pre-empting it does not take the hand-over: it runs first, then the named goal).
 */
export function handoverOf(newestFirst: Iterable<EpisodeState>): { goal: Goal; staged: Staged } | undefined {
  for (const ep of newestFirst) {
    if (ep.planKind === "emergency" || ep.planKind === "hedge") continue;
    return ep.end === "aborted" && ep.next ? { goal: ep.next, staged: ep.staged } : undefined;
  }
  return undefined;
}

/**
 * image(x) is one-shot: done once an episode of it ended (completed, or aborted part-way: it is relative to the state
 * it was planned on, so it is never run again on top of itself) and no other goal has run since.
 */
export function imageDone(newestFirst: Iterable<EpisodeState>, goal: Extract<Goal, { kind: "image" }>): boolean {
  for (const ep of newestFirst) {
    if (ep.planGoal.kind !== "image") return false;
    if (JSON.stringify(ep.planGoal) === JSON.stringify(goal) && ep.planKind === "image" && ep.end) return true;
  }
  return false;
}

/** A start sizes from the balances as they are once its transfer arrived (the latest episode: a start that bridged). */
export function startRebalances(newestFirst: Iterable<EpisodeState>): boolean {
  for (const ep of newestFirst) return !(ep.planGoal.kind === "start" && ep.end === "completed" && ep.plan.steps.some((s) => s.kind === "bridge"));
  return true;
}
