/**
 * What each goal plans from one fresh snapshot (SERVICE-PLAN decision 5, "Goals"). A rewind is a goal, not a replay
 * of inverse steps: local and flat plan from the state they find. Every plan is the policy's Step list, so all goals
 * share the engine's execution, journal and ladder.
 */
import { floorCents, maxWithdrawalUsd } from "../bridge/hypercore.ts";
import type { Config } from "../config/schema.ts";
import { preOf } from "../exec/snapshot.ts";
import { MIN_MARGIN_MOVE_USD, planArrival, planRebalance, type Policy, type Step } from "../rebalance/policy.ts";
import { planStartup } from "../startup/plan.ts";
import type { Targets } from "../strategy/targets.ts";
import { hedgeSteps } from "./recover.ts";
import { exposure, imageDone, netDelta, onLots, startRebalances } from "./safe.ts";
import type { Direction } from "../bridge/types.ts";
import type { EpisodeState } from "./episode.ts";
import type { EngineSnapshot, EpisodePlan, Goal, ImageSpec, Staged } from "./types.ts";

export interface GoalContext {
  config: Config;
  targets: Targets;
  policy: Policy;
  snap: EngineSnapshot;
}

export const none = (reason: string): EpisodePlan => ({ kind: "none", steps: [], reason });
const coin = (c: GoalContext) => c.config.markets[c.config.strategy.market]!.hedge.coin;

/** run: the arrival of the episode's own transfer when one landed, else the policy's plan (re-centre, relever, …). */
export function planRun(c: GoalContext, arrival?: { direction: Direction; usd: number }): EpisodePlan {
  return arrival ? planArrival(c.snap.policy, c.policy, arrival.direction, arrival.usd) : planRebalance(c.snap.policy, c.policy);
}

/**
 * The goal's own plan (what tick() plans once no invariant pre-empts it: engine.ts newEpisode; the plan check predicts
 * it the same way, acceptance/expect.ts), or undefined when it cannot be re-planned (image). `arrival`: a transfer of
 * ours that arrived since the last episode was planned (arrivals.ts pendingArrival), which goal run (and a done image)
 * plans first when it plans steps. `replan`: L1's, from a fresh reading inside the episode: run re-plans without the
 * arrival, start with the balances as they are, image not at all. `newestFirst`: the episodes, newest first.
 */
export function planGoal(goal: Goal, c: GoalContext, staged: Staged, newestFirst: () => Iterable<EpisodeState>, o: { replan?: boolean; arrival?: { direction: Direction; usd: number }; imageDone?: boolean } = {}): EpisodePlan | undefined {
  const arrivalOr = (fallback: () => EpisodePlan) => {
    const p = o.arrival && planRun(c, o.arrival);
    return p && p.steps.length > 0 ? p : fallback();
  };
  switch (goal.kind) {
    case "run":
      return o.replan ? planRun(c) : arrivalOr(() => planRun(c));
    case "emergency-only":
      return none(o.replan ? "emergency-only: the emergency is over" : "emergency-only: no emergency");
    case "start":
      return planStart(c, !o.replan && startRebalances(newestFirst()));
    case "local":
      return planLocal(c, staged);
    case "flat":
      return planFlat(c, goal.consolidate);
    case "image":
      if (o.replan) return undefined;
      return (o.imageDone ?? imageDone(newestFirst(), goal)) ? arrivalOr(() => none("image: done")) : planImage(c, goal.image);
  }
}

/** Whether `goal` plans a transfer's arrival next (planGoal's `arrival`): run, and an image once done (`done`). */
export const plansArrival = (goal: Goal, done: () => boolean) => goal.kind === "run" || (goal.kind === "image" && done());

/** The policy's emergency plan, when a leg is below its emergency distance (it acts with a transfer in flight too). */
export function planEmergency(c: GoalContext): EpisodePlan | undefined {
  if (!(c.snap.policy.collateral > 0)) return undefined;
  const p = planRebalance(c.snap.policy, c.policy);
  return p.kind === "emergency" ? p : undefined;
}

/** The invariant hedge restore (L2, a gap with another cause), on the venue that responds (a down one named in snap.down): see recover.ts hedgeSteps. */
export function planHedge(c: GoalContext): EpisodePlan | { halt: string } {
  const h = hedgeSteps(c.snap.policy, c.targets, "other", !c.snap.down.hl, !c.snap.down.base);
  if ("halt" in h) return h;
  return { kind: "hedge", cause: "hedge", steps: h.steps, reason: `short ${c.snap.policy.short} vs ${exposure(c.snap.policy)} of collateral × ratio: restore the hedge` };
}

/**
 * start (decision 4): planStartup's split and sizing. Nothing goes while the open cannot run on the balances the
 * transfer would leave (planStartup's check: gas, the minimum notional, another stablecoin, an API wallet for a
 * withdrawal): as P6's start, the bridge fee is never paid for an open that is refused after it. A transfer goes first,
 * alone: the open waits for its arrival (the next start plan, sized at the prices then, with `rebalance` false: the
 * balances taken as they are). Then the long (opened from the wallet's USDC as equity), the short in whole lots
 * (rounded down: its margin was sized for the full short) and the margin topped up from the setting's N / lev to
 * m_t × N. Once the long is open the start only hedges it; with both legs open it is done.
 */
export function planStart(c: GoalContext, rebalance: boolean): EpisodePlan {
  const s = c.snap.policy;
  if (s.collateral > 0 || s.short > 0) {
    const nd = netDelta(s, c.policy.maxNetDeltaRatio);
    if (!(s.collateral > 0 && nd.netLong && nd.netDeltaUsd > nd.toleranceUsd)) return none("start: a position is open");
    // The long opened and the short did not follow (a re-plan): the short, then its margin up to m_t × N.
    const size = onLots(exposure(s), c.snap.lot, Math.floor);
    const add = c.targets.perpMarginRatio * size * s.mark - (s.margin + ((size - s.short) * s.mark) / c.targets.perpLeverage);
    const steps: Step[] = [{ kind: "resizeShort", size }, ...(add >= MIN_MARGIN_MOVE_USD ? [{ kind: "addMargin", usd: add } as Step] : [])];
    return { kind: "start", steps, reason: "start: the long is open, the short follows" };
  }
  if (c.snap.inFlight.length > 0) return none("start: waiting for the transfer in flight");
  const sp = planStartup(c.config, c.targets, c.snap.balances, coin(c), { mark: s.mark, ratio: s.ratio, oracle: s.oracle }, rebalance);
  // The deposit check of the balances once the transfer is in: refused before anything is sent (or bridged).
  if (!sp.check.ready) return none(`start: ${sp.check.issues.join("; ")}`);
  if (sp.transfer) {
    const t = sp.transfer;
    // A withdrawal leaves from perps: Hyperliquid spot USDC needs moving there first, which is no engine step.
    if (t.spotToPerps > 0) return none(`start: move ${t.spotToPerps} USDC from Hyperliquid spot to perps first`);
    return { kind: "start", steps: [{ kind: "bridge", direction: t.direction, usd: t.amountUsd }], reason: `start: bridge ${t.amountUsd} USDC ${t.direction}, then open on arrival` };
  }
  // The short margins from perps: a standard account's spot USDC that it needs is moved there first (no engine step).
  if (sp.perpsFromSpot > 0) return none(`start: move ${sp.perpsFromSpot} USDC from Hyperliquid spot to perps first`);
  const short = onLots(sp.legs.short, c.snap.lot, Math.floor);
  const opening = (short * s.mark) / c.targets.perpLeverage;
  const add = sp.legs.perpMargin - opening;
  const steps: Step[] = [{ kind: "resizeLong", collateral: sp.legs.collateral }, { kind: "resizeShort", size: short }, ...(add >= MIN_MARGIN_MOVE_USD ? [{ kind: "addMargin", usd: add } as Step] : [])];
  return { kind: "start", steps, reason: `start: open ${sp.legs.collateral} collateral against ${short} short (${sp.check.plan.notional.toFixed(2)} USD per leg)` };
}

/**
 * flat: the Base close first (confirmed), then the reduce-only buy-back; `consolidate` then bridges Hyperliquid's free
 * USDC to the chain (the amount is taken fresh when the step runs, less the withdrawal reserve).
 */
export function planFlat(c: GoalContext, consolidate = false): EpisodePlan {
  const s = c.snap.policy;
  const steps: Step[] = [];
  if (s.collateral > 0 || (s.walletCollateral ?? 0) > 0 || s.debt > 0 || c.snap.balances?.lendingPosition?.borrowShares > 0n || c.snap.balances?.lendingPosition?.collateral > 0n || c.snap.balances?.lendingPosition?.debt > 0n) steps.push({ kind: "resizeLong", collateral: 0 });
  if (s.short > 0) steps.push({ kind: "resizeShort", size: 0 });
  if (consolidate) {
    const usd = maxWithdrawalUsd(c.snap.balances.hyperliquid.withdrawable + (s.short > 0 ? s.margin : 0));
    if (usd >= c.policy.minTransferUsd) steps.push({ kind: "bridge", direction: "fromHyperCore", usd });
  }
  return steps.length > 0 ? { kind: "flat", steps, reason: `flat: close both legs${consolidate ? ", then bring Hyperliquid's USDC to the chain" : ""}` } : none("flat: nothing open");
}

/**
 * local: run with transfers off. Staged USDC is unstaged first: the chain's repaid, Hyperliquid's free USDC (the margin
 * released for a withdrawal that will not go) re-added. With nothing staged, the policy with no transfer allowed: each
 * venue moves toward its target on its own cash.
 */
export function planLocal(c: GoalContext, staged: Staged): EpisodePlan {
  const s = c.snap.policy;
  const raw = preOf(c.snap);
  const steps: Step[] = [];
  const repay = Math.min(staged.chainUsd, raw.wallet ?? 0, s.debt);
  if (repay >= 0.01) steps.push({ kind: "repay", usd: repay });
  const readd = raw.freeMargin ?? 0;
  if (staged.hlUsd > 0 && s.short > 0 && readd >= MIN_MARGIN_MOVE_USD) steps.push({ kind: "addMargin", usd: readd });
  if (steps.length > 0) return { kind: "recentre", steps, reason: `local: unstage ${repay.toFixed(2)} USDC on the chain${steps.length > 1 ? ` and re-add ${readd.toFixed(2)} on Hyperliquid` : ""}` };
  const p = planRebalance(s, { ...c.policy, minTransferUsd: Infinity, minRebalanceTransferUsd: undefined });
  return { ...p, reason: `local (no transfers): ${p.reason}` };
}

/**
 * image(x), acceptance only: the USD state a price move would leave, made without one. A drop of f: the long shrinks
 * by f (all proceeds repaid), the same USD is borrowed back and bridged to Hyperliquid, the short shrinks by f and its
 * released margin is re-added; the transfer's arrival goes on the margin (planArrival). So the oracle LTV, the
 * notional and the perp margin read as after a drop of f at unchanged prices. freeMargin: that much isolated margin
 * moved to free.
 */
export function planImage(c: GoalContext, spec: ImageSpec): EpisodePlan {
  const s = c.snap.policy;
  if (spec.kind === "freeMargin") return { kind: "image", steps: [{ kind: "removeMargin", usd: spec.usd }], reason: `image: ${spec.usd} USD of margin to free` };
  const f = spec.fraction;
  const usd = floorCents(s.collateral * f * s.mark * s.ratio);
  const steps: Step[] = [
    { kind: "resizeLong", collateral: s.collateral * (1 - f) },
    { kind: "borrow", usd },
    { kind: "bridge", direction: "toHyperCore", usd },
    { kind: "resizeShort", size: onLots(s.short * (1 - f), c.snap.lot) },
    { kind: "addMargin", usd: s.margin * f },
  ];
  return { kind: "image", steps, reason: `image: the state a ${(f * 100).toFixed(2)}% drop leaves` };
}
