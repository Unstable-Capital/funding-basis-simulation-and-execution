/**
 * The plan check before a stage acts (SERVICE-PLAN P8a1 step 4, assertion A10): the plan the engine will make from a
 * fresh reading under the stage's config is predicted with the engine's own goal planners, and asserted against the
 * stage's expected plan before anything is sent: its kind, its cause, its step kinds, and the transfer.
 *
 * The transfer (the direction rule). Which venue holds the excess equity decides a re-centre's direction (decision 1),
 * but a transfer goes only when it beats bridge.minTransferUsd and its fees, so near that threshold a tick of BTC
 * flips the policy's choice. The excess is therefore judged against two bounds:
 * - |excess| > minTransferUsd + fees (the route's fee cap, and for a withdrawal Hyperliquid's $1 + gas reserve):
 *   the direction is asserted (the chain's excess goes to Hyperliquid, Hyperliquid's to the chain), with one transfer;
 * - |excess| under the least amount the policy could send at all (minTransferUsd; for a withdrawal plus the reserve
 *   it keeps free): "no transfer" is asserted, and the plan is the one without one (each venue on its own cash);
 * - in between: neither is asserted (either plan passes, but a transfer must still go the excess's way).
 * A start judges its split's gap the same way; a consolidating flat its withdrawal; an image always bridges; an
 * emergency and goal local never do.
 */
import { feeCapUsd } from "../bridge/config.ts";
import { HL_WITHDRAW_FEE_USD, HL_WITHDRAW_RESERVE_USD, maxWithdrawalUsd } from "../bridge/hypercore.ts";
import type { Direction } from "../bridge/types.ts";
import type { Config } from "../config/schema.ts";
import { pendingArrival } from "../engine/arrivals.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { none, planEmergency, planFlat, planGoal, planHedge, plansArrival, type GoalContext } from "../engine/goals.ts";
import { handoverOf, imageDone, onLots, unhedged } from "../engine/safe.ts";
import type { EngineSnapshot, EpisodePlan, Goal } from "../engine/types.ts";
import { withStaged } from "../exec/snapshot.ts";
import { ADVERSE_MOVE, countedWallet, equity, growthMarginFloor, matchedIsolatedGrowth, MIN_IDLE_USD, MIN_MARGIN_MOVE_USD, prefundedShortIndex, shortGrowthReservationUnit, type Policy, type PolicyState, type Step } from "../rebalance/policy.ts";
import { orderable, removalFloor } from "../perp/venue.ts";
import type { Journal } from "../state/journal.ts";
import { planStartup } from "../startup/plan.ts";
import type { Targets } from "../strategy/targets.ts";

/** A step kind the plan must have at that place, or (with `?`) may have there. */
export type StepPattern = Step["kind"] | `${Step["kind"]}?`;

/** How a stage's expected plan judges its transfer (see the module comment). */
export type TransferBasis = "excess" | "start" | "consolidate" | "none" | { fixed: Direction };

export interface ExpectedPlan {
  kind: EpisodePlan["kind"];
  /** Asserted when given. */
  cause?: EpisodePlan["cause"];
  /** The step kinds when the transfer goes (the bridge step included). */
  steps: StepPattern[];
  /** The step kinds when no transfer goes (the excess under its threshold); default `steps` without its bridge. */
  noTransfer?: StepPattern[];
  /**
   * The step kinds by the transfer's direction, where the plan may go either way (a re-centre at the defaults after a
   * scripted price move: the move decides which venue holds the excess); default `steps`.
   */
  byDirection?: Partial<Record<Direction, StepPattern[]>>;
  /** A cash-releasing long reduction has its own order: matching short first, transfer second. */
  withKeptReduction?: StepPattern[];
  withPrefundedGrowth?: StepPattern[];
  /** This stage may grow both legs on its own cash after releasing isolated margin first. */
  localMarginRelease?: boolean;
  transfer: TransferBasis;
  /**
   * Its transfer to Hyperliquid is staged on the chain by exactly one step, of the transfer's planned amount: a borrow,
   * or the shrink that keeps it (resizeLong.keep: policy.ts shrinkKeeps), which then has no borrow beside it (its
   * `borrow?`). Run, the shrink's close keeps k ≤ that (its quote's minimum less the least repay: executor.ts
   * keepTerms) and the bridge sends k, as a borrow capped at the target LTV sends what it borrowed (A5: what was staged).
   */
  staged?: boolean;
}

/** What the direction rule expects of the transfer: one in that direction, none, or either (the threshold band). */
export interface TransferExpectation {
  expect: Direction | "none" | "either";
  /** The signed excess judged (> 0: the chain holds it, toward Hyperliquid), USD. */
  excessUsd: number;
  /** Above this |excess| the direction is asserted; under `floorUsd` "no transfer" is. */
  thresholdUsd: number;
  floorUsd: number;
  reason: string;
}

/**
 * The direction rule on a signed excess: > 0 the chain holds it (a transfer to Hyperliquid), < 0 Hyperliquid does.
 * `fees` of a transfer the size of the excess: the route's fee cap, and for a withdrawal the reserve Hyperliquid keeps
 * free for its fee and HyperEVM's gas (HL_WITHDRAW_RESERVE_USD).
 */
export function transferRule(excessUsd: number, bridge: Config["bridge"], basis: "recentre" | "start" = "recentre"): TransferExpectation {
  const direction: Direction = excessUsd >= 0 ? "toHyperCore" : "fromHyperCore";
  const x = Math.abs(excessUsd);
  const reserve = direction === "fromHyperCore" ? HL_WITHDRAW_RESERVE_USD : 0;
  const fee = feeCapUsd(bridge, x);
  // A re-centre sends the excess less the withdrawal's reserve; a start sends its gap grossed up by the route's fee
  // (startup/plan.ts), so it goes from minTransferUsd − fee up.
  const ordinaryMinimum = basis === "recentre" ? bridge.minRebalanceTransferUsd : undefined;
  // Below the usual floor the signed equity excess alone cannot establish borrow or withdrawal capacity.
  // Permit either outcome once the amount can cover the actual configured planner fee and reserve.
  const sourceFee = direction === "fromHyperCore" ? HL_WITHDRAW_FEE_USD : 0;
  const feeBreakEven = (sourceFee + bridge.maxFeeUsd) / (1 - bridge.maxFeeBps / 10_000);
  const floorUsd = basis === "recentre" ? (ordinaryMinimum === undefined ? bridge.minTransferUsd : Math.max(ordinaryMinimum, feeBreakEven)) + reserve
    : Math.max(0, bridge.minTransferUsd - fee);
  const thresholdUsd = Math.max(floorUsd, Math.max(bridge.minTransferUsd, ordinaryMinimum ?? 0) + fee + (basis === "recentre" ? reserve : 0));
  const where = direction === "toHyperCore" ? "the chain" : "Hyperliquid";
  const amounts = `|excess| ${x.toFixed(2)} USD on ${where}`;
  if (x > thresholdUsd) return { expect: direction, excessUsd, thresholdUsd, floorUsd, reason: `${amounts} > ${thresholdUsd.toFixed(2)} (minTransferUsd + fees): a transfer ${direction}` };
  if (x < floorUsd) return { expect: "none", excessUsd, thresholdUsd, floorUsd, reason: `${amounts} < ${floorUsd.toFixed(2)} (the least the policy sends): no transfer` };
  return { expect: "either", excessUsd, thresholdUsd, floorUsd, reason: `${amounts} within [${floorUsd.toFixed(2)}, ${thresholdUsd.toFixed(2)}]: the transfer is not asserted either way` };
}

/**
 * The re-centre's excess on the chain (decision 1): the lending chain's equity less notional × (1 − LTV_t), at the
 * targets, as the live policy counts the reading (the wallet's collateral with the long, its stablecoins up to
 * capital.maxEquityUsd, idle ones repaid first). Negative: Hyperliquid holds the excess.
 */
export function recentreExcess(s: PolicyState, p: Policy): number {
  const t = p.targets;
  const w = s.walletCollateral ?? 0;
  const counted = { ...s, collateral: s.collateral + (s.collateral > 0 ? w : 0) };
  const wallet = countedWallet(counted, p.maxEquityUsd);
  const total = equity({ ...counted, wallet });
  const px = s.mark * s.ratio;
  // Idle stablecoins repay debt first (policy.ts repayIdle): they count on the chain.
  const repaid = wallet > MIN_IDLE_USD ? Math.min(wallet, counted.debt) : 0;
  const lendingEquity = counted.collateral * px - counted.debt + repaid;
  return lendingEquity - total * t.leverage * (1 - t.targetLtv);
}

/** What a start's split asks to move (> 0: Hyperliquid lacks it), from planStartup's target and the balances. */
export function startExcess(snap: EngineSnapshot, config: Config, t: Targets, rebalance: boolean): number {
  // After its transfer arrived a start opens with the balances as they are: it moves nothing.
  if (!rebalance) return 0;
  const coin = config.markets[config.strategy.market]!.hedge.coin;
  const p = snap.policy;
  const sp = planStartup(config, t, snap.balances, coin, { mark: p.mark, ratio: p.ratio, oracle: p.oracle }, rebalance);
  const toHl = sp.target.perpUsdc - sp.usdc.hyperliquid;
  const toChain = Math.min(sp.usdc.hyperliquid - sp.target.perpUsdc, sp.target.lendingUsdc - sp.usdc.wallet);
  return toHl > 0 ? toHl : toChain > 0 ? -toChain : 0;
}

/** The transfer expectation of `basis` on this reading. */
export function expectTransfer(basis: TransferBasis, snap: EngineSnapshot, d: { config: Config; targets: Targets; policy: Policy; rebalance: boolean }): TransferExpectation {
  if (basis === "none") return { expect: "none", excessUsd: 0, thresholdUsd: 0, floorUsd: 0, reason: "this plan never bridges" };
  if (typeof basis === "object") return { expect: basis.fixed, excessUsd: 0, thresholdUsd: 0, floorUsd: 0, reason: `this plan always bridges ${basis.fixed}` };
  if (basis === "consolidate") {
    const s = snap.policy;
    const usd = maxWithdrawalUsd(snap.balances.hyperliquid.withdrawable + (s.short > 0 ? s.margin : 0));
    const min = d.config.bridge.minTransferUsd;
    // The margin's fees and the buy-back's slippage come off before the withdrawal is sized: a dollar of band.
    const band = 1;
    const reason = `consolidating ${usd.toFixed(2)} USD from Hyperliquid (minTransferUsd ${min})`;
    if (usd > min + band) return { expect: "fromHyperCore", excessUsd: -usd, thresholdUsd: min + band, floorUsd: min, reason };
    if (usd < min) return { expect: "none", excessUsd: -usd, thresholdUsd: min + band, floorUsd: min, reason };
    return { expect: "either", excessUsd: -usd, thresholdUsd: min + band, floorUsd: min, reason };
  }
  const excess = basis === "start" ? startExcess(snap, d.config, d.targets, d.rebalance) : recentreExcess(snap.policy, d.policy);
  return transferRule(excess, d.config.bridge, basis === "start" ? "start" : "recentre");
}

/** Whether `kinds` is matched by `pattern` (each element once, a `?` element may be skipped). */
export function matchSteps(pattern: readonly StepPattern[], kinds: readonly Step["kind"][]): boolean {
  const go = (i: number, j: number): boolean => {
    if (i === pattern.length) return j === kinds.length;
    const p = pattern[i]!;
    const optional = p.endsWith("?");
    const kind = optional ? p.slice(0, -1) : p;
    if (j < kinds.length && kinds[j] === kind && go(i + 1, j + 1)) return true;
    return optional && go(i + 1, j);
  };
  return go(0, 0);
}

export interface PlanCheck {
  ok: boolean;
  problems: string[];
  transfer: TransferExpectation;
  /** The predicted plan as kinds, for the record. */
  steps: Step["kind"][];
}

/** The pattern of the plan without its transfer: `noTransfer`, else `steps` without the bridge. */
const withoutTransfer = (e: ExpectedPlan) => e.noTransfer ?? e.steps.filter((p) => p !== "bridge" && p !== "bridge?");
/** The pattern of the plan with a transfer `direction`. */
const withTransfer = (e: ExpectedPlan, direction: Direction, plan: Pick<EpisodePlan, "kind" | "steps">, keeping: boolean) =>
  (direction === "toHyperCore" && prefundedShortIndex(plan) >= 0 ? e.withPrefundedGrowth : undefined) ??
  (direction === "toHyperCore" && keeping ? e.withKeptReduction : undefined) ?? e.byDirection?.[direction] ?? e.steps;

/** A step that stages USDC on the chain for the bridge to Hyperliquid, and how much: a borrow, or a shrink that keeps. */
const stagedBy = (s: Step): number | undefined => (s.kind === "borrow" ? s.usd : s.kind === "resizeLong" && (s.keep ?? 0) > 0 ? s.keep : undefined);

/**
 * The plan's step kinds, a shrink that keeps marked with the most it keeps (`resizeLong(keeps ≤ 18.40)`: its close keeps
 * k ≤ that, by its quote's minimum, and the bridge sends k): what a record and `--plan` show.
 */
export const stepLabels = (steps: readonly Step[]): string[] => steps.map((s) => (s.kind === "resizeLong" && (s.keep ?? 0) > 0 ? `resizeLong(keeps ≤ ${s.keep!.toFixed(2)})` : s.kind));

type FreshGrowth = { snapshot: EngineSnapshot; policy: Policy };
/** Validate the new ordering against observed positions, book, available margin and the matched target. */
function qualifiedLocalGrowth(plan: Pick<EpisodePlan, "kind" | "steps">, fresh?: FreshGrowth): boolean {
  if (!fresh || fresh.policy.rules !== "live" || fresh.snapshot.down.base !== undefined || fresh.snapshot.down.hl !== undefined) return false;
  const s = fresh.snapshot.policy, p = fresh.policy;
  if (!matchedIsolatedGrowth(s) || plan.kind !== "recentre") return false;
  const wallet = countedWallet(s, p.maxEquityUsd), repay = Math.min(wallet, s.debt);
  const first = plan.steps[0];
  if (wallet > MIN_IDLE_USD && repay > 0 ? first?.kind !== "repay" || Math.abs(first.usd - repay) > 1e-6 : first?.kind === "repay") return false;
  const steps = first?.kind === "repay" ? plan.steps.slice(1) : plan.steps;
  const [release, long, sell] = steps;
  if (steps.length !== 3 || release?.kind !== "removeMargin" || long?.kind !== "resizeLong" || sell?.kind !== "resizeShort" ||
      !(long.collateral > s.collateral && sell.size > s.short) || (long.keep ?? 0) !== 0 ||
      sell.size !== onLots(long.collateral * s.ratio, s.lot!) || !orderable(s.short, sell.size, s.mark * (1 - ADVERSE_MOVE) * (1 - p.slippageBps / 10_000), s.lot!)) return false;
  const cost = (sell.size - s.short) * shortGrowthReservationUnit(s.mark, s.mid!, s.perpLeverage!, "plan");
  const moved = s.mark * (1 + ADVERSE_MOVE);
  const minimumMargin = Math.max(growthMarginFloor(s.mark, s.short, p.targets, "trigger"),
    removalFloor(s.short * Math.max(moved, s.entryPrice!), s.perpLeverage!) + s.short * (moved - s.mark));
  return cost > s.freeMargin && Math.abs(release.usd - Math.max(MIN_MARGIN_MOVE_USD, cost - s.freeMargin)) <= 1e-6 &&
    s.margin - release.usd >= minimumMargin;
}

/** Assert `plan` against `expected`, its transfer by `transfer` (see the module comment). */
export function checkPlan(expected: ExpectedPlan, plan: Pick<EpisodePlan, "kind" | "cause" | "steps">, transfer: TransferExpectation, fresh?: FreshGrowth): PlanCheck {
  const problems: string[] = [];
  const kinds = plan.steps.map((s) => s.kind);
  // What stages the transfer to Hyperliquid: one step, of its planned amount (a borrow, or the shrink that keeps it: k ≤
  // it when run, which the bridge then sends); a shrink that keeps with no such transfer after it is no plan the policy
  // makes.
  const toHl = plan.steps.filter((s): s is Extract<Step, { kind: "bridge" }> => s.kind === "bridge" && s.direction === "toHyperCore");
  const staging = plan.steps.filter((s) => stagedBy(s) !== undefined);
  if (expected.staged && toHl.length === 1 && (staging.length !== 1 || Math.abs(stagedBy(staging[0]!)! - toHl[0]!.usd) > 1e-6)) {
    problems.push(`its transfer of ${toHl[0]!.usd.toFixed(2)} to Hyperliquid staged by ${stepLabels(staging).join(", ") || "nothing"}, expected one borrow or one shrink that keeps it`);
  }
  const keeping = plan.steps.filter((s) => s.kind === "resizeLong" && (s.keep ?? 0) > 0);
  if (keeping.length > 0 && toHl.length === 0) problems.push(`${stepLabels(keeping).join(", ")} with no transfer to Hyperliquid after it`);
  if (plan.kind !== expected.kind) problems.push(`kind ${plan.kind}, expected ${expected.kind}`);
  if (expected.cause !== undefined && plan.cause !== expected.cause) problems.push(`cause ${plan.cause ?? "none"}, expected ${expected.cause}`);
  const bridges = plan.steps.filter((s): s is Extract<Step, { kind: "bridge" }> => s.kind === "bridge");
  const ordinaryLocal = withoutTransfer(expected);
  const localPattern: StepPattern[] = expected.localMarginRelease && !bridges.length && qualifiedLocalGrowth(plan, fresh)
    ? ["repay?", "removeMargin", "resizeLong", "resizeShort"] : ordinaryLocal;
  const excessWay: Direction = transfer.excessUsd >= 0 ? "toHyperCore" : "fromHyperCore";
  if (transfer.expect === "none") {
    if (bridges.length > 0) problems.push(`a transfer ${bridges.map((b) => b.direction).join(", ")}, expected none (${transfer.reason})`);
    if (!matchSteps(localPattern, kinds)) problems.push(`steps ${kinds.join(", ") || "none"}, expected ${localPattern.join(", ")}`);
  } else if (transfer.expect === "either") {
    if (bridges.length > 1) problems.push(`${bridges.length} transfers, expected at most one`);
    if (bridges.some((b) => b.direction !== excessWay)) problems.push(`a transfer ${bridges[0]!.direction}, but the excess is ${excessWay} (${transfer.reason})`);
    const withIt = withTransfer(expected, excessWay, plan, keeping.length > 0);
    if (!matchSteps(withIt, kinds) && !matchSteps(localPattern, kinds)) problems.push(`steps ${kinds.join(", ") || "none"}, expected ${withIt.join(", ")} or ${localPattern.join(", ")}`);
  } else {
    if (bridges.length !== 1 || bridges[0]!.direction !== transfer.expect) problems.push(`transfers ${bridges.map((b) => b.direction).join(", ") || "none"}, expected one ${transfer.expect} (${transfer.reason})`);
    const withIt = withTransfer(expected, transfer.expect, plan, keeping.length > 0);
    if (!matchSteps(withIt, kinds)) problems.push(`steps ${kinds.join(", ") || "none"}, expected ${withIt.join(", ")}`);
  }
  return { ok: problems.length === 0, problems, transfer, steps: kinds };
}

/**
 * Two plans with the same kind, cause and step kinds (A10 after the fact: the engine planned what was predicted). A
 * shrink that keeps counts as the shrink and the borrow it stands for (resizeLong.keep: the post-state within x − k of
 * theirs), so a reading either side of policy.ts shrinkKeeps' line between the plan check and the engine's plan (the
 * bridge's minimum, a repay reaching the debt) is the same plan.
 */
export function samePlanShape(a: Pick<EpisodePlan, "kind" | "cause" | "steps">, b: Pick<EpisodePlan, "kind" | "cause" | "steps">): boolean {
  return a.kind === b.kind && a.cause === b.cause && JSON.stringify(shapeKinds(a.steps)) === JSON.stringify(shapeKinds(b.steps)) && sameDirections(a.steps, b.steps);
}
/** The step kinds, a shrink that keeps as the shrink and its borrow (samePlanShape). */
const shapeKinds = (steps: readonly Step[]) => steps.flatMap((s) => (s.kind === "resizeLong" && (s.keep ?? 0) > 0 ? ["resizeLong", "borrow"] : [s.kind]));
const sameDirections = (a: Step[], b: Step[]) => JSON.stringify(a.filter((s) => s.kind === "bridge").map((s) => (s as { direction: Direction }).direction)) === JSON.stringify(b.filter((s) => s.kind === "bridge").map((s) => (s as { direction: Direction }).direction));

export interface PredictDeps {
  config: Config;
  targets: Targets;
  policy: Policy;
  journal: Journal;
}

/**
 * The plan the engine makes for `goal` on this reading as a new episode (engine.ts newEpisode): a hand-over an abort
 * named (goal local after a config change) replaces any goal but emergency-only; an emergency first (planned with
 * nothing staged; under goal flat with both venues up, the flat), then the hedge (L2, or the flat), then the goal's own
 * plan (goals.ts planGoal), a pending arrival of ours first under goal run (arrivals.ts pendingArrival: a stage
 * interrupted after its transfer arrived leaves one; the harness settles it before the next stage).
 */
export function predictPlan(goal: Goal, snap: EngineSnapshot, d: PredictDeps): EpisodePlan {
  const c: GoalContext = { config: d.config, targets: d.targets, policy: d.policy, snap: withStaged(snap, NO_STAGED) };
  const log = new EpisodeLog(d.journal);
  const handover = goal.kind === "emergency-only" ? undefined : handoverOf(log.newestFirst());
  const active = handover?.goal ?? goal;
  const bothUp = !snap.down.base && !snap.down.hl;
  const flat = active.kind === "flat" && bothUp;
  const emergency = planEmergency(c);
  if (emergency) return flat ? planFlat(c, active.consolidate) : emergency;
  if (unhedged(snap.policy, d.policy.maxNetDeltaRatio)) {
    if (flat) return planFlat(c, active.consolidate);
    const h = planHedge(c);
    return "halt" in h ? none(`halt: ${h.halt}`) : h;
  }
  const done = active.kind === "image" && imageDone(log.newestFirst(), active);
  const arrival = plansArrival(active, () => done) ? pendingArrival(d.journal) : undefined;
  return planGoal(active, c, handover?.staged ?? NO_STAGED, () => log.newestFirst(), { ...(arrival && { arrival }), imageDone: done }) ?? none(`${active.kind}: nothing to plan`);
}
