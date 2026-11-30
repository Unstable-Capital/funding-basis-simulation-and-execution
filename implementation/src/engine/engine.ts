/**
 * The engine (SERVICE-PLAN decision 5): one engine performs every action that changes a venue, so start, rebalance,
 * close, flatten and recovery share the journal, the ladder and the tests. `tick(goal)`:
 *
 * 1. resume(): every open key is settled through Actions.settle; an open episode continues only under its journaled
 *    config hash (otherwise, once its keys are settled, it is aborted to `local`; until then only an emergency acts, as
 *    its own episode); a halted episode with no key open ends `aborted`. Our transfers in flight are polled (an
 *    arrival is what `run` plans next).
 * 2. readFresh(): Base pinned at our last receipt's block, Hyperliquid polled until it shows our last action; a venue
 *    this process has never read shows as the journal last saw it (FreshOptions.seed). A reading that cannot read a
 *    venue (and shows no emergency) is taken again first, READS_AFTER_STEP times in all: a slow read is no outage. A
 *    tick that cannot read the venues at all journals nothing (no L5: a halted episode ends aborted) until it has
 *    lasted engine.maxUnhedgedSeconds.
 * 3. Invariants pre-empt the goal: an emergency first, then the hedge (L2 for a gap of another cause). Neither is
 *    blocked by a transfer in flight, a breaker, the gas cap or a halt (L5 stops the rest).
 * 4. The open episode continues, or the goal is planned (goals.ts) as a new episode.
 * 5. One group runs (runGroup); the hedge is checked after it.
 *
 * How a plan is grouped and ordered. A plan (the policy's, or a goal's) is a list of steps; each tick runs the steps
 * not done yet as one group, in this order (groupRank), ties in plan order:
 *   1. Base (lending) steps: repay, resizeLong, borrow. They go first because Base is the slower, less reliable venue,
 *      and each is confirmed (TxLane's receipt, then a reading pinned at its block, checked against the step's
 *      expected post-state) before the next step starts, so nothing that depends on it acts on a guess. A rise's
 *      shrink keeps what the chain bridges (resizeLong.keep, policy.ts shrinkKeeps: k ≤ x, what its quote's minimum
 *      covers), the shrink and the borrow in one transaction, one Base step fewer while the hedge is off (live: 20–35
 *      s each); the matching reduce-only short buyback confirms next, before the bridge sends the retained amount.
 *   2. The bridge send to Hyperliquid (the burn on Base). Its quote passed its fee cap before the step that stages it,
 *      the borrow or the shrink that keeps (principle 6). A burn still unmined when bridgeOnce stops following it leaves
 *      its key pending: the group goes on, and the step finishes once the transfer settles (a transfer holds no
 *      position).
 *      An explicitly locally funded forward grow reserves and verifies margin, grows Base and sells the matching
 *      short before quoting or staging its separate borrow/send. Each dependency settles before the next step.
 *   3. Hyperliquid steps: removeMargin, resizeShort, addMargin. The policy sizes them from the USDC already on
 *      Hyperliquid; what needs the bridged USDC is the arrival plan (planArrival), planned by a later tick once the
 *      transfer has landed. A group never waits inside for an arrival, but the credit may land inside the group, before
 *      the bridge reports it (live CCTP fast shows on Hyperliquid ~10 s before Iris): each action's compare-and-set
 *      takes our transfers in flight as cash that may appear (ctx(): ActionContext.credit), each step still moves only
 *      its own amount, and the arrival plan finds the credit where it landed (arrivals.ts creditBaseline).
 *   4. A withdrawal from Hyperliquid, after the Hyperliquid steps that free its USDC.
 *   The exceptions: a perp emergency's free-margin addMargin (its first step; it depends on nothing) goes first; a
 *   hedge restore (L2) acts on the venue that responds; an emergency acts on the venue that responds while the other is
 *   down, and beside a key of ours still open on every step that key cannot be doubled by (blocked(), safe.ts
 *   waitsForKeys: only an open order holds Hyperliquid's orders). A start that must bridge sends the transfer alone and
 *   opens both legs on its arrival, so no leg waits unhedged for a transfer. In recovery only, the hedge first: a rung
 *   that re-plans (L1, L3) while this episode's own steps have the hedge off restores it before the rung's plan
 *   (hedgeFirst: L2's steps on the venue that acts fastest, never the one whose step just failed, as their own plan),
 *   and the rung's plan (L3 local's repay on Base) is made once they are done (planRung): the live L7a of 2026-10-19
 *   repaid on Base first and stayed 100 s unhedged. Each plan still runs in this order within itself (A7).
 *   A venue that cannot be read after a step (read READS_AFTER_STEP times first when a step there is still to run;
 *   Hyperliquid's info API past its timeout after our step there, or a reading that contradicts our step) shows as our
 *   last step there left it (withConfirmed; an attempt that failed partway, a partial fill or a diverged move, as its
 *   read-back or its applied keys left it), never as its pre-step reading: a new emergency on that reading pre-empts
 *   the group at once; the steps left on the venue that responds run once none is left on the other (the short
 *   following the long, a flat's buy-back), and a group with nothing left completes; a step still to run on the venue
 *   that cannot be read halts the group, the hedge restored first (haltHedged), but an emergency's group: it is never
 *   halted by a read, and runs what it can on the venue that responds (rows 9 and 10).
 *
 * How a re-plan happens (the ladder, recover.ts nextRung, taken by climb()):
 *   - A failed attempt is journaled `failed` with its class. transient, refused and reverted retry the same step (L0:
 *     a new attempt number, a fresh reading and quote) after 2, 5 and 15 s, at most engine.maxRetries times; a
 *     partial short fill retries its remainder as often. unknown never retries: L5 (principle 2).
 *   - The unhedged budget (budgeted, recover.ts overBudget): while this episode's own steps have the hedge off (safe.ts
 *     hedgeOffSince: from the journal, so a restart keeps it) and the reading shows it off, a retry (or a remainder, or
 *     a refused quote's retry) that would leave less of engine.maxUnhedgedSeconds than EXECUTION.restoreReserveMs (for
 *     itself and the restore after it, on the other venue) is not made: the step takes at once the rung it would take
 *     out of retries, its reason saying so. Not for a plan that restores the hedge itself (an emergency, a hedge
 *     restore under L2's own limit, a flat), nor while hedged: retries then are as they were; nor for a partial fill's
 *     remainder (the venue just filled part of the order: the remainder, at once, is the restore). Timed on the
 *     journal's clock, which stamped when the hedge broke.
 *   - Out of retries, or infeasible: the bridge, or a removeMargin staging a withdrawal → L3 (goal local); the short →
 *     L2 (the other leg follows it back; never the venue that just failed); a start's short → L4 (flat); a flat's step
 *     → L5 (its buy-back gets one attempt per slippage first); anything else → L1. A stale or diverged result (the
 *     venue moved under the step, nothing was done) → L1, but L3 for the bridge or a withdrawal's staging.
 *   - L1 re-plans the episode's goal from a fresh reading: journaled `recovery` (L1) then `replanned`; the new plan's
 *     steps continue the episode's step indexes. At most engine.maxReplans L1 re-plans per plan (an emergency that
 *     pre-empts a plan starts its own count); past that an emergency with both venues up escalates to L4, anything
 *     else ends `aborted` (or L5 while a key is open). The same happens when the previous step's expected post-state
 *     is not met (divergence), or the next step no longer fits the fresh reading (unfit), before the next step runs.
 *   - A new emergency re-plans the episode at once (journaled `replanned`, not counted as an L1): any non-emergency
 *     plan, between two steps or during a step's retries, but a flat both venues can run (it closes the endangered
 *     leg itself); and an emergency whose fresh plan differs and can act now (a deeper one, while a venue is down).
 *   - L2 replaces the rest of the episode with its hedge-restoring steps (at most twice, within
 *     engine.maxUnhedgedSeconds of the failure, else L5); L3 and L4 switch the goal to local or flat and re-plan
 *     (resume plans that goal, or L1's again, if the process died between the two entries: fold `unplanned`). An L1 or
 *     L3 while this episode's own steps have the hedge off journals L2's steps first (the hedge first, above), and
 *     plans its goal once they are done. A new plan starts L2's time limit afresh (fold clears l2Since).
 *   - An episode a rewind (L2, L3, L4; not an L1's hedge first: the goal is re-planned after it, so an ordinary
 *     transient failure that ends in L1 never counts) finished ends `aborted` (`aborted:drill` when the failure whose
 *     rung started the rewind hit a drill's fault: episode.ts endingFault), so a goal that keeps failing trips the
 *     breakers (3 aborted in 24 h → L5, never a flatten). A
 *     flat (goal flat, or a goal switched to it) is never stopped by a breaker: it only reduces exposure (the gas cap
 *     and the venue-down halt still apply); the operator's exits are not counted as aborted (safe.ts breaker).
 *
 * Principles 1-8, where they live: 1 intent before action: ctx().record (journaled and fsynced before the action
 * runs); 2 an unknown outcome halts (L5) and is never resent: nextRung, climb, continueEpisode; 3 call() derives each
 * amount from the fresh reading (less what the step's applied keys already did: expect.ts stepProgress; a borrow, or a
 * shrink's keep, capped at the target LTV on the fresh oracle), runGroup checks the previous step's expected post-state, whether the
 * next step still fits (unfit) and whether a new emergency pre-empts, and each intent journals the staged USDC once it
 * applies (expect.ts stagedAfter); 4 read() passes minBlock and hlExpect, and shows a venue it cannot read as our last
 * step there left it (withConfirmed); 5 groupRank (chain first, but an emergency's free-margin step); 6 bridgeToQuote
 * and preQuote before the staging step; 7 the invariants skip the transfer, breaker, gas and back-off checks, an
 * emergency (or a flat run while a leg is below emergency) runs urgent and acts beside an episode of another config,
 * planned on the reading with nothing staged, an emergency puts everything free on the short (call()), and a group
 * that halts on a transfer marked CHECK MANUALLY or a venue it cannot read restores the hedge (L2) before it stops
 * (haltHedged); 8 noProgress() (a hedge restore that keeps failing too, on a shorter back-off).
 */
import { baseFlatReadback, type BaseFlatReadback } from "../exec/actions.ts";
import { HL_WITHDRAW_RESERVE_USD, maxWithdrawalUsd } from "../bridge/hypercore.ts";
import { randomUUID } from "node:crypto";
import { diagnosticClock, navReadQualification, observedStrategyNav, type NavReadWindow } from "../log/strategy-nav.ts";
import { BRIDGE_KIND, transferFromJournal } from "../bridge/types.ts";
import { errorLine } from "../chain/rpc.ts";
import type { MarketConfig } from "../config/schema.ts";
import { isKill } from "../exec/drill.ts";
import { rethrowSubmissionDenial } from "../exec/admission.ts";
import { chainScope, creditShows, journaledBlock, journaledLegs, preOf, withStaged } from "../exec/snapshot.ts";
import { hlGiveUpAt } from "../exec/hl-keys.ts";
import { engineProfiler, profilingEnabled, type EngineProfileMode, type EngineProfileOptions } from "../log/profile.ts";
import { telemetry, telemetryClock, withTelemetry } from "../log/telemetry.ts";
import { MIN_ORDER_USD } from "../perp/venue.ts";
import type { Step } from "../rebalance/policy.ts";
import { countedState, distances, equity, growthMarginFloor, matchedIsolatedGrowth, MIN_MARGIN_MOVE_USD, prefundedShortIndex, shortGrowthReservationUnit, shortGrowthUnit } from "../rebalance/policy.ts";
import { lendingDistance, perpDistance } from "../strategy/targets.ts";
import { creditBaseline, creditInFlight, ourArrivals, pendingArrival, transfersIn, type Arrival } from "./arrivals.ts";
import { retainIdleArrival } from "./idle-arrival.ts";
import { NavCreditVisibility, navBorrowShares } from "./nav-credit.ts";
import { endingFault, EpisodeLog, fingerprint, keyId, mayRecord, NO_STAGED, openIntents, type EpisodeState } from "./episode.ts";
import { diverges, expectedPost, staging, stagedAfter, stagingFor, stepProgress } from "./expect.ts";
import { planEmergency, planFlat, planGoal, planHedge, planLocal, planRun, plansArrival, type GoalContext } from "./goals.ts";
import { hedgeSteps, nextRung, outOfRetries, overBudget, resolveCommands, restoresHedge, rungIndex, type Failure, type Rung } from "./recover.ts";
import { belowEmergency, breaker, exposure, handoverOf, hedgeOffSince, imageDone, inWindow, isSafe, onLots, orderOpen, sameStreak, unhedged, venueOf, waitsForKeys } from "./safe.ts";
import { startMarginPlan } from "./start-margin.ts";
import { FAILURE_CONTROL_KIND, failureWait, recordRepayFailure, RepayWalletShortfall } from "./failures.ts";
import { admitEngineGroup, groupAdmissionRequest } from "./group-admission.ts";
import type { GroupAdmissionRequest } from "./group-admission.ts";
import {
  ActionError,
  checkSettlementMode,
  appliedPost,
  configHash,
  EPISODE_DATA,
  EXECUTION,
  goalSchema,
  keyRef,
  STEP_VENUE,
  type ActionContext,
  type ActionKey,
  type ActionResult,
  type CreateEngine,
  type Engine,
  type EngineDeps,
  type EngineSnapshot,
  type EpisodeEnd,
  type EpisodePlan,
  type FaultPoint,
  type Goal,
  type JournalSeed,
  type LegState,
  type OpenAction,
  type PriceStamp,
  type RecoveryLevel,
  type SafeVerdict,
  type Settlement,
  type SettlementMode,
  type ReconciliationResult,
  type Staged,
  type StepIntent,
  type StepFailed,
  type TickResult,
} from "./types.ts";

export const createEngine = ((deps: EngineDeps, profile?: EngineProfileOptions): Engine => new EpisodeEngine(deps, profile)) satisfies CreateEngine;

/** Principle 8: a plan that comes back unchanged after an episode waits this long, doubled per repeat, up to `max`. */
export const NO_PROGRESS_BACKOFF_MS = { first: 60_000, max: 3_600_000 };
/**
 * A hedge restore (an invariant: no breaker stops it) that comes back unchanged after an episode waits too, shorter:
 * the hedge is off meanwhile, but an attempt that cannot succeed is not repeated every tick (each one may cost gas).
 */
export const HEDGE_BACKOFF_MS = { first: 30_000, max: 300_000 };
/** A transfer in flight longer than this is alerted on (CCTP standard takes 15–19 min, fast ~20 s). */
export const BRIDGE_SLOW_MS = 30 * 60_000;
/**
 * Gas of the largest Base step (the executor's close or open, ~0.8–1.2M): an urgent send of it costs this × the urgent
 * multiple × the base fee in ETH. The low-ETH alert fires below that at URGENT_SPIKE × today's base fee too, so an
 * emergency is never refused for gas money (TxLane refuses a send the wallet cannot pay for).
 */
export const URGENT_STEP_GAS = 1_200_000;
const URGENT_SPIKE = 5;
/** Steps (attempts aside) one tick may run: every rung is bounded; this bounds a bug. */
const MAX_STEPS_PER_TICK = 64;
/**
 * A reading that leaves a venue unread (after a step, under a step still to run there; at a tick's start, with no
 * emergency on it) is asked this many times in all, over EXECUTION.hlReadAfterWriteMs, before the tick acts or stops on
 * it: a slow read (HL's info API past its 10 s, a pinned Base read behind our receipt) is no outage.
 */
const READS_AFTER_STEP = 3;
/** L2 at most twice per episode: the short, then (that venue having failed) the long. */
const MAX_L2 = 2;
const l2Left = (ep: Pick<EpisodeState, "recoveries">) => ep.recoveries.filter((r) => r.level === "L2").length < MAX_L2;
const MANUAL = "CHECK MANUALLY";

/** A transfer poll: Actions.settle reads the transfer's status (which advances it) and journals nothing. */
const POLL: Pick<ActionContext, "record" | "settled" | "fault" | "urgent"> = {
  record: () => {
    throw new Error("a transfer poll records no key");
  },
  settled: () => {},
  fault: () => undefined,
  urgent: false,
};

type Outcome =
  | { kind: "done"; expect: LegState; transferId?: string; baseFlatReadback?: BaseFlatReadback }
  | { kind: "failed"; rung: Rung }
  /** A new emergency appeared during the step's retries: it re-plans the episode (a pre-emption, not a rung). */
  | { kind: "preempted"; emergency: EpisodePlan }
  /** The bridge send is in flight, its key pending: the step finishes once the transfer settles; the group goes on. */
  | { kind: "pending" }
  /** A released local reservation must remain associated with its original journaled plan. */
  | { kind: "waitingForReserve" }
  | { kind: "waitingForReturn"; reason: string }
  /** A typed deterministic repeat stops normal work, with the ordinary hedge-first halt. */
  | { kind: "held"; reason: string };
type Status = TickResult["status"];
type Unknown = { open: OpenAction; note: string };
/**
 * A venue's legs as our last step there left them, known from the step (its read-back, else what its keys lead to and,
 * for the long, its target): what a reading shows of that venue while it cannot be read (withConfirmed). `supplied`:
 * a resize of the long, which supplies the wallet's collateral.
 */
type Confirmed = Pick<LegState, "collateral" | "debt" | "short" | "margin" | "rawMargin" | "perpLeverage"> & {
  supplied?: boolean;
  /** The short the confirmed rawMargin was left with, when the step showed no margin: the margin is derived from them. */
  marginShort?: number;
};

/** Plans whose steps act urgently (TxLane's urgent fee and deadline) and never wait on the no-progress guard's long back-off. */
const urgentPlan = (k: EpisodePlan["kind"]) => k === "emergency" || k === "hedge";
const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const sameStaged = (a: Staged, b: Staged) => a.chainUsd === b.chainUsd && a.hlUsd === b.hlUsd;
const profileMode = (ep?: EpisodeState, retrying = false): EngineProfileMode => retrying || (ep && (ep.recoveries.length > 0 || urgentPlan(ep.plan.kind))) ? "recovery" : "execution";

class EpisodeEngine implements Engine {
  private operating = false;
  private readonly profile?: ReturnType<typeof engineProfiler>;
  private readonly log: EpisodeLog;
  private readonly market: MarketConfig;
  private readonly config: Record<string, unknown>;
  /** Base reads at or after our last receipt's block (principle 4). */
  private minBlock?: number;
  /** What Hyperliquid must show of our last action before a reading counts (principle 4). */
  private hlExpect?: LegState;
  /** The last reading could not read Hyperliquid, so it did not show our last action there (`hlExpect`) yet. */
  private unshown?: LegState;
  /** What the journal last knew of the legs: how a venue this process has not read yet shows (FreshOptions.seed). */
  private readonly seed?: JournalSeed;
  /** Since when every tick's reading has failed as a whole (no venue read): its open episode halts past maxUnhedgedSeconds. */
  private unreadSince?: number;
  /** How the last reading failed as a whole: no venue read, or an outcome unknown (a reading that contradicts our step). */
  private failure?: "unread" | "unknown";
  /**
   * Principle 4: each venue's legs as our last step there left them, until that venue is read again. A venue that
   * cannot be read gives its last good reading, from before that step: a reading shows it as the step left it instead
   * (withConfirmed), so nothing is judged, planned or reported (the hedge) on the state before our own step.
   */
  private readonly confirmed: { base?: Confirmed; hl?: Confirmed } = {};
  /** Alerts of a lasting condition already sent, by condition. */
  private readonly alerted = new Map<string, string>();
  // This tick's reading, why it may not show the venues as they are (a read that failed after it), and highest rung.
  private snap?: EngineSnapshot;
  /** This tick's goal: what a reading outside an episode is for (FreshOptions.goal). */
  private tickGoal?: Goal;
  /** Observation boundary only; separate engines may represent different accounts within one process. */
  private readonly observationScopeId = randomUUID();
  private readonly navCredits: NavCreditVisibility;
  private navReadWindow?: NavReadWindow;
  private groupReadWindow: GroupAdmissionRequest["readWindow"] = null;
  private stale?: string;
  private level?: RecoveryLevel;
  readonly #enterOperation?: () => () => void;

  constructor(private readonly d: EngineDeps, profile?: EngineProfileOptions) {
    this.#enterOperation = d.enterOperation?.bind(d);
    if (configHash(d.config) !== d.configHash) throw new Error("EngineDeps.configHash is not the hash of EngineDeps.config");
    this.log = new EpisodeLog(d.journal);
    this.market = d.config.markets[d.config.strategy.market]!;
    this.navCredits = new NavCreditVisibility({ collateral: this.market.collateral.decimals, loan: this.market.loan.decimals }, d.navCreditHistory, d.navCreditAccount);
    this.config = JSON.parse(JSON.stringify(d.config)) as Record<string, unknown>;
    // Our last receipt's block on this chain, so a restart never plans on a reading older than what it already did;
    // and the legs as our last steps left them, for a venue this process cannot read yet.
    this.minBlock = journaledBlock(d.journal, chainScope(d.config));
    this.seed = journaledLegs(d.journal, chainScope(d.config));
    if (profilingEnabled(profile)) this.profile = engineProfiler(profile);
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.operating) throw new Error("engine_operation_in_progress");
    const release = this.#enterOperation?.();
    this.operating = true;
    try { return await operation(); } finally { this.operating = false; release?.(); }
  }

  tick(input: Goal, settlementMode: SettlementMode = "active"): Promise<TickResult> {
    checkSettlementMode(settlementMode);
    return this.#exclusive(() => withTelemetry({ log: this.d.log }, () => this.profile ? this.profile("tick", "tick", "execution", () => this.tickOnce(input, settlementMode)) : this.tickOnce(input, settlementMode)));
  }

  prepareFlat(): Promise<import("./types.ts").FlatPreparation> {
    return this.#exclusive(async () => {
      // Inspect the complete inventory before any append. No active settlement, venue callback or budget
      // mutation belongs here: the finite controller stops authority and calls reconcile() separately.
      const episodes = this.log.openIds().map(id => this.log.load(id));
      const unresolvedKeys = episodes.flatMap(ep => ep.open);
      const transfers = this.d.journal.actions(BRIDGE_KIND).map(transferFromJournal);
      const unresolvedTransferIds = transfers.filter(t => !["arrived", "failed"].includes(t.status) ||
        t.status === "failed" && !!(t.sourceTx || t.sourceMoved)).map(t => t.id);
      const arrivedTransferIds = transfers.filter(t => t.status === "arrived").map(t => t.id);
      const reasons = [
        ...(unresolvedKeys.length ? ["unresolved-action-keys"] : []),
        ...(unresolvedTransferIds.length ? ["unresolved-transfers"] : []),
        ...(pendingArrival(this.d.journal) ? ["arrival-awaits-reconciliation"] : []),
        ...(episodes.length > 1 ? ["ambiguous-open-episodes"] : []),
      ];
      const result = { reasons, retiredEpisodeIds: [] as string[], retainedEpisodeIds: episodes.map(ep => ep.id),
        unresolvedKeys, unresolvedTransferIds, arrivedTransferIds };
      if (reasons.length) return { ...result, status: "blocked" as const };
      const ep = episodes[0];
      if (ep && this.log.newestFirst().next().value?.id !== ep.id)
        return { ...result, status: "blocked" as const, reasons: ["noncanonical-episode-order"] };
      if (ep && (ep.plan.kind === "emergency" || ep.plan.kind === "hedge"))
        return { ...result, status: "retained-protective" as const, reasons: ["existing-protective-plan"] };
      if (ep?.goal.kind === "flat") return ep.goal.consolidate || ep.plan.steps.some(s => s.kind === "bridge")
        ? { ...result, status: "blocked" as const, reasons: ["existing-flat-requires-consolidation"] }
        : { ...result, status: "ready" as const };
      if (!ep) {
        const handover = handoverOf(this.log.newestFirst());
        if (handover && (handover.goal.kind !== "flat" || handover.goal.consolidate))
          return { ...result, status: "blocked" as const, reasons: ["incompatible-existing-handover"] };
        return { ...result, status: "ready" as const };
      }
      this.log.end(ep.id, "aborted", { reason: `finite cleanup: ${ep.goal.kind} (${ep.plan.kind}) retired after reconciliation`,
        costUsd: ep.costUsd, next: { kind: "flat" }, by: "operator" });
      return { ...result, status: "ready" as const, retiredEpisodeIds: [ep.id], retainedEpisodeIds: [] };
    });
  }

  reconcile(options?: { evm: SettlementMode }): Promise<ReconciliationResult> {
    if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).length !== 1 || !Object.hasOwn(options, "evm")))
      throw new Error("invalid_reconciliation_options");
    const evm = options === undefined ? "observe" : options.evm;
    checkSettlementMode(evm);
    return this.#exclusive(() => withTelemetry({ log: this.d.log }, async () => {
      const keys: ReconciliationResult["keys"] = [];
      for (const id of this.log.openIds()) {
        const ep = this.log.load(id);
        for (const open of ep.open) keys.push({ episode: id, step: open.step, intent: open.intent, settlement: await this.settleKey(ep, open, open.key.kind === "baseTx" ? evm : "observe") });
      }
      await this.pollTransfers("observe");
      return { keys, unresolvedKeys: this.log.openIds().flatMap(id => this.log.load(id).open),
        unresolvedTransfers: this.d.journal.actions().filter(a => a.kind === BRIDGE_KIND).map(transferFromJournal)
          .filter(t => !["arrived", "failed"].includes(t.status) || t.status === "failed" && !!(t.sourceTx || t.sourceMoved)) };
    }));
  }

  private async tickOnce(input: Goal, settlementMode: SettlementMode): Promise<TickResult> {
    const goal = goalSchema.parse(input);
    this.tickGoal = goal;
    this.snap = undefined;
    this.navReadWindow = undefined;
    this.stale = undefined;
    this.level = undefined;

    // 1. resume
    let resumed: { ep?: EpisodeState; unknown?: Unknown };
    try {
      resumed = await this.resume(settlementMode);
    } catch (err) {
      rethrowSubmissionDenial(err);
      if (isKill(err)) throw err;
      return this.haltWithout(`cannot resume: ${errorLine(err)}`);
    }
    let ep = resumed.ep;
    // Use the original resume result: retiring the newest episode does not prove older keys have settled.
    const navQuiescent = resumed.ep === undefined && resumed.unknown === undefined;
    // An episode runs only under its journaled config: under another one it is aborted to local once none of its keys
    // is open; until then only an emergency acts (as its own episode, under this config).
    let settling: EpisodeState | undefined;
    if (ep && ep.configHash !== this.d.configHash) {
      if (ep.open.length > 0) settling = ep;
      else this.retire(ep);
      ep = undefined;
    }
    if (ep?.halted && ep.open.length === 0) {
      this.abort(ep, `halted: ${ep.halted.reason}`);
      ep = undefined;
    }
    await this.pollTransfers(settlementMode);
    const haltTick = (why: string) => (ep ? this.halt(ep.id, why) : this.haltWithout(why, settling));

    // 2. a fresh reading; one that cannot read a venue (and shows no emergency) is taken again first: a slow read is
    // no outage (READS_AFTER_STEP).
    let read = await this.read(ep ?? settling, navQuiescent);
    for (let i = 1; i < READS_AFTER_STEP && this.unreadable(read); i++) {
      await this.pause(EXECUTION.hlReadAfterWriteMs / (READS_AFTER_STEP - 1), "read-retry", ep ?? settling);
      const again = await this.read(ep ?? settling, navQuiescent);
      // A reading that failed as a whole after one that read a venue: that one, as read() left it.
      read = typeof again === "string" && typeof read !== "string" ? this.snap! : again;
    }
    // An outcome unknown (a reading contradicting our step, a start's credit that never showed) halts (L5) as it is.
    if (typeof read === "string") return this.failure === "unknown" ? haltTick(read) : this.unreadTick(read, ep ?? settling);
    this.unreadSince = undefined;
    this.alerted.delete("unread");
    this.alertOn(read);

    // 3. invariants: an emergency first
    let emergency: EpisodePlan | undefined;
    try {
      emergency = this.emergencyPlan(read);
    } catch (err) {
      const why = `cannot plan on this reading: ${errorLine(err)}`;
      return ep && this.reservationPending(ep) ? this.waitForReservationRead(ep, why) : haltTick(why);
    }
    if (settling) {
      if (!emergency) return this.finish("waiting", settling.id, `episode ${settling.id} runs under another config: its ${settling.open.length} key(s) settle before it is aborted to local; only an emergency acts meanwhile`);
      return this.begin({ kind: "emergency-only" }, emergency);
    }
    // 4. continue the open episode, or plan the goal
    return ep ? this.continueEpisode(ep, emergency, resumed.unknown) : this.newEpisode(goal, emergency);
  }

  /** Measure the existing sleep as-is: no profiling clock is used for scheduling or engine deadlines. */
  private async pause(ms: number, operation: "read-retry" | "step-retry" | "bridge-retry", ep?: EpisodeState, step?: number, attempt?: number): Promise<void> {
    const context = { ...(ep && { episode: ep.id }), ...(step !== undefined && { step }), ...(attempt !== undefined && { attempt }) };
    const started = telemetryClock();
    telemetry(this.d.log, "wait", () => ({ phase: "start", operation, requestedMs: ms }), context);
    let outcome: "ok" | "error" = "error";
    try {
      await (this.profile ? this.profile("wait", operation, profileMode(ep, true), () => this.d.sleep(ms)) : this.d.sleep(ms));
      outcome = "ok";
    } finally {
      telemetry(this.d.log, "wait", () => ({ phase: "end", operation, requestedMs: ms, actualMs: telemetryClock() - started, outcome }), context);
    }
  }

  /**
   * After a failed attempt on Hyperliquid (a partial fill, a diverged move: hlExpect), a reading that could not read it:
   * what Hyperliquid shows of the attempt is not known (the step's own read-back did not confirm it), so nothing is
   * sized or judged on the reading (no remainder, no L2): the reading is older than the attempt (`stale`).
   */
  private unshownAfter(step: Step): boolean {
    if (!this.unshown) return false;
    this.stale = `the last reading is older than the last step (Hyperliquid not read since ${step.kind} failed: what it shows of the attempt is not known)`;
    return true;
  }

  /** A tick's reading that is no reading (it failed as a whole), or that cannot read a venue and shows no emergency on it. */
  private unreadable(read: EngineSnapshot | string): boolean {
    if (typeof read === "string") return this.failure === "unread";
    if (!read.down.base && !read.down.hl) return false;
    try {
      return !this.emergencyPlan(read);
    } catch {
      return true;
    }
  }

  /**
   * A tick whose reading failed as a whole (neither venue read, nor ever read by this process): nothing acts, and
   * nothing is journaled while it is transient: L5 is sticky (a halted episode ends aborted), and the episode, every key
   * of it settled or pending, resumes once a reading answers. Past engine.maxUnhedgedSeconds of such ticks, an open
   * episode halts (L5). `unread`: driveGoal waits for the next tick rather than stop.
   */
  private unreadTick(why: string, ep: EpisodeState | undefined): TickResult {
    if (ep && this.reservationPending(ep)) return this.waitForReservationRead(ep, why);
    this.unreadSince ??= this.d.now();
    if (ep && this.d.now() - this.unreadSince >= this.d.engine.maxUnhedgedSeconds * 1000) return this.halt(ep.id, why);
    this.once("unread", "critical", `${why}: nothing acts until a venue answers`);
    return { ...this.finish("halted", ep?.id, `${why}; read again next tick`), unread: true };
  }

  // ── 1. resume ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Settle every open key of every open episode; the latest open episode is the one that continues (with its key whose outcome is unknown, if any). */
  private async resume(mode: SettlementMode): Promise<{ ep?: EpisodeState; unknown?: Unknown }> {
    let current: EpisodeState | undefined;
    let unknown: Unknown | undefined;
    for (const id of this.log.openIds()) {
      const before = this.log.load(id);
      unknown = undefined;
      for (const o of before.open) {
        const s = await this.settleKey(before, o, mode);
        if (s.status === "unknown") unknown ??= { open: o, note: s.note };
      }
      const ep = this.log.load(id);
      // One episode continues: the latest. An older one (an emergency started beside an episode whose keys were still
      // settling under another config, or another process's) ends once nothing of it is open.
      if (current && current.open.length === 0) this.retire(current, `superseded by ${id}`);
      current = ep;
    }
    return { ep: current, unknown };
  }

  /** End an episode that no longer continues: aborted to local under a changed config (its hand-over), else aborted `why`. */
  private retire(ep: EpisodeState, why = "retired"): void {
    if (ep.configHash !== this.d.configHash) this.abort(ep, configChanged(ep.configHash, this.d.configHash), { kind: "local" });
    else this.abort(ep, why);
  }

  /**
   * Settle one open key. Settling that fails in transport (an RPC, Hyperliquid's info API) leaves it pending, settled
   * again next tick, until what its venue may still do with it is over (settleHorizon); only past that is its outcome
   * unknown (L5).
   */
  private async settleKey(ep: EpisodeState, o: OpenAction, mode: SettlementMode): Promise<Settlement> {
    const intent = ep.steps.find((s) => s.index === o.step)!.intents[o.intent]!;
    try {
      const ctx = this.ctx(ep, o.step, intent.target, o.attempt, intent.pre);
      const context = mode === "observe" ? { ...ctx, record: () => { throw new Error("observation_cannot_record_new_action"); } } : ctx;
      return await (this.profile ? this.profile("settlement", "settle-key", "recovery", () => this.d.actions.settle(o, context, mode)) : this.d.actions.settle(o, context, mode));
    } catch (err) {
      rethrowSubmissionDenial(err);
      if (isKill(err)) throw err;
      const until = settleHorizon(o.key);
      if (this.d.now() < until) return { status: "pending", note: `settling it failed (${errorLine(err)}): settled again next tick, until ${new Date(until).toISOString()}` };
      return { status: "unknown", note: errorLine(err) };
    }
  }

  /** Advance our transfers in flight (the bridge's status() moves them on: arrival, CHECK MANUALLY). */
  private async pollTransfers(mode: SettlementMode): Promise<void> {
    const inventory = this.d.journal.actions();
    this.navCredits.prepare(inventory);
    const open = inventory.filter(a => a.kind === BRIDGE_KIND && !a.done);
    if (open.length === 0) return;
    const intents = transfersIn(inventory);
    for (const a of open) {
      const o = intents.get(a.id);
      if (!o) continue;
      try {
        await (this.profile ? this.profile("settlement", "poll-transfer", "execution", () => this.d.actions.settle(o, POLL, mode)) : this.d.actions.settle(o, POLL, mode));
      } catch (err) {
        rethrowSubmissionDenial(err);
        if (isKill(err)) throw err;
        this.d.log.warn("engine.transfer.poll", { id: a.id, error: errorLine(err) });
      }
    }
  }

  /**
   * K4: goal run (and a done image) plans on a reading that shows every transfer of ours that arrived: while one's
   * credit has not shown on its destination (the balance up by half of it from where our own steps left it since the
   * send, unless one of our readings since showed it, mid-group or before the arrival was reported: arrivals.ts
   * creditBaseline), for at most EXECUTION.creditWaitMs after it arrived, the tick waits, whatever
   * episodes were planned since (an emergency and the hedge restore still act: they are planned before the goal). So
   * no plan counts equity without a credit still to show (and then sends a transfer to make up for it). Past that it is
   * said once, and planned on the balances as they show, as the start's credit wait does (cli/engine-venue.ts).
   */
  private creditWait(snap: EngineSnapshot): string | undefined {
    for (const x of ourArrivals(this.d.journal)) {
      const a = x.arrival;
      // Long past its window (and its alert): neither waited for nor said again.
      if (this.d.now() >= a.arrivedAt + 2 * EXECUTION.creditWaitMs) continue;
      const before = creditBaseline(this.d.journal, x);
      if (before === "shown") continue;
      const c = creditShows(a.direction, a.usd, before, snap);
      if (c.shown) continue;
      if (this.d.now() >= a.arrivedAt + EXECUTION.creditWaitMs) {
        this.once(`credit-${a.id}`, "warn", `transfer ${a.id} arrived, but ${c.where} still shows ${c.shows.toFixed(2)} USDC (${c.before!.toFixed(2)} as our steps left it since it was sent) after ${EXECUTION.creditWaitMs / 60_000} min: its arrival is planned on the balances as they show; find where it went`);
        continue;
      }
      return `waiting for transfer ${a.id}'s ${a.usd.toFixed(2)} USDC to show on ${c.where} (${c.shows.toFixed(2)} USDC now, ${c.before!.toFixed(2)} as our steps left it since it was sent) before planning on it`;
    }
    return undefined;
  }

  // ── 2. reading ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * A fresh reading (principle 4), or why there is none. hlExpect is asked once: L5 handles what HL never shows. A
   * reading that could not read Hyperliquid did not check it (`unshown`): our step's own read-back confirmed what it
   * left, which the reading shows (withConfirmed). A reading that failed leaves this tick's last one, each venue as our
   * steps left it, the venue it failed on (Hyperliquid for an outcome unknown: a reading contradicting our step) down.
   */
  private async read(ep?: EpisodeState, navQuiescent = false): Promise<EngineSnapshot | string> {
    this.navReadWindow = undefined;
    this.groupReadWindow = null;
    const hlExpect = this.hlExpect;
    this.hlExpect = undefined;
    this.unshown = undefined;
    try {
      const goal = ep?.goal ?? this.tickGoal;
      const options = { ...(this.minBlock !== undefined && { minBlock: this.minBlock }), ...(hlExpect && { hlExpect }), staged: ep?.staged ?? NO_STAGED, ...(goal && { goal }), ...(this.seed && { seed: this.seed }) };
      const groupRead = this.d.groupAdmission ? { startedAtMs: this.d.now(), startedMonotonicMs: performance.now() } : undefined;
      const readStartedAtMs = diagnosticClock(() => this.d.now()), readStarted = telemetryClock();
      const fresh = await (this.profile ? this.profile("read", "snapshot", profileMode(ep), () => this.d.readFresh(options)) : this.d.readFresh(options));
      if (groupRead) this.groupReadWindow = { ...groupRead, completedAtMs: this.d.now(), completedMonotonicMs: performance.now() };
      const readCompletedAtMs = diagnosticClock(() => this.d.now()), readElapsedMs = telemetryClock() - readStarted;
      this.navReadWindow = { readStartedAtMs, readCompletedAtMs, readElapsedMs, observedAtMs: readCompletedAtMs };
      telemetry(this.d.log, "snapshot", () => {
        const p = fresh.policy;
        const d = distances(p, this.d.targets);
        const counted = countedState(p, this.d.policy.maxEquityUsd);
        const total = equity(counted);
        const t = this.d.targets;
        const navOptions = { collateralDecimals: this.market.collateral.decimals, loanDecimals: this.market.loan.decimals,
          quiescent: navQuiescent, creditsVisible: true, observationScopeId: this.observationScopeId, readStartedAtMs, readCompletedAtMs, readElapsedMs, observedAtMs: diagnosticClock(() => this.d.now()) };
        const eligible = observedStrategyNav(fresh, navOptions);
        // Only a fully eligible fresh read can advance diagnostic credit evidence. No fallback or stale read does.
        const strategyNav = eligible.status === "observed" && !this.navCredits.observe(fresh, navOptions.observedAtMs)
          ? observedStrategyNav(fresh, { ...navOptions, creditsVisible: false }) : eligible;
        if (strategyNav.reason === "bridge-credit-unverified" && eligible.components) {
          const anchor = this.navCredits.recoveryAnchor();
          if (anchor) strategyNav.deferred = { ...anchor, components: eligible.components };
        }
        return { context: "read", status: fresh.down.base || fresh.down.hl ? "partial" : "fresh", configHash: this.d.configHash,
          down: { base: !!fresh.down.base, hl: !!fresh.down.hl }, baseBlock: fresh.prices.block, hlAt: fresh.hlAt, hlAccountAtMs: fresh.hlAccountAtMs,
          policy: { collateral: p.collateral, debt: p.debt, short: p.short, margin: p.margin, freeMargin: p.freeMargin, wallet: p.wallet, oracle: p.oracle, mark: p.mark, mid: p.mid, ratio: p.ratio, lot: fresh.lot, walletCollateral: p.walletCollateral, perpLeverage: p.perpLeverage, entryPrice: p.entryPrice, inFlight: p.inFlight, cross: p.cross },
          distances: { lending: Number.isFinite(d.lending) ? d.lending : null, perp: Number.isFinite(d.perp) ? d.perp : null }, equityUsd: total, countedCollateral: counted.collateral, countedWalletUsd: counted.wallet,
          leverage: total > 0 ? counted.collateral * counted.ratio * counted.mark / total : null,
          targets: { targetLtv: t.targetLtv, perpMarginRatio: t.perpMarginRatio, leverage: t.leverage, lltv: t.lltv, maintenanceMargin: t.maintenanceMargin, lending: t.lending, perp: t.perp, relever: t.relever },
          maxNetDeltaRatio: this.d.policy.maxNetDeltaRatio, minTransferUsd: this.d.policy.minTransferUsd, minRebalanceTransferUsd: this.d.policy.minRebalanceTransferUsd, staged: fresh.staged, rates: fresh.rates,
          strategyNav };
      }, ep ? { episode: ep.id } : {});
      if (hlExpect && fresh.down.hl) this.unshown = hlExpect;
      this.snap = this.withConfirmed(fresh);
      this.stale = undefined;
      return this.snap;
    } catch (err) {
      rethrowSubmissionDenial(err);
      if (isKill(err)) throw err;
      telemetry(this.d.log, "snapshot", () => ({ context: "read", status: "unavailable", configHash: this.d.configHash, down: { base: true, hl: true } }), ep ? { episode: ep.id } : {});
      this.navReadWindow = undefined;
      const unknown = err instanceof ActionError && err.failure === "unknown";
      this.failure = unknown ? "unknown" : "unread";
      const why = unknown ? `outcome unknown: ${err.message}` : `cannot read the venues: ${errorLine(err)}`;
      if (this.snap) {
        this.stale = `the last reading is older than the last step (${why})`;
        const down = unknown ? { ...this.snap.down, hl: this.snap.down.hl ?? why } : { base: this.snap.down.base ?? why, hl: this.snap.down.hl ?? why };
        this.snap = this.withConfirmed({ ...this.snap, down }, true);
      }
      return why;
    }
  }

  /**
   * `snap` with each venue it could not read (`all`: each venue) shown as our last step there left it (`confirmed`); a
   * venue read fresh drops what was confirmed of it (the reading shows it now).
   */
  private withConfirmed(snap: EngineSnapshot, all = false): EngineSnapshot {
    let out = snap;
    for (const venue of ["base", "hl"] as const) {
      const c = this.confirmed[venue];
      if (!all && !snap.down[venue]) delete this.confirmed[venue];
      else if (c) {
        // A step that left rawMargin but no margin (a margin move that diverged, or one done without a read-back): the
        // isolated margin it implies at the reading's mark, rawMargin − short × mark (as Hyperliquid's marginUsed is,
        // and the journal's seed derives it), so that the perp distance and equity, and with them an emergency, follow
        // the move rather than the margin before it.
        const margin = c.margin ?? (c.rawMargin !== undefined && c.marginShort !== undefined && c.marginShort > 0 && !out.policy.cross ? c.rawMargin - c.marginShort * out.policy.mark : undefined);
        const legs = defined({ collateral: c.collateral, debt: c.debt, short: c.short, margin, perpLeverage: c.perpLeverage });
        out = { ...out, policy: { ...out.policy, ...legs, ...(c.supplied && { walletCollateral: 0 }) }, ...(c.rawMargin !== undefined && { rawMargin: c.rawMargin }) };
      }
    }
    return out;
  }

  /**
   * Keep what a step done (or an attempt that failed partway: runStep) left on its venue (`confirmed`): its read-back
   * (`observed`), else what its keys lead to (`expect`); a resize of the long at its target (the receipt confirms its
   * swap), the wallet's collateral supplied.
   */
  private confirm(step: Step, observed: LegState, expect: LegState): void {
    const venue = venueOf(step);
    const long = step.kind === "resizeLong";
    const post = { ...(long && { collateral: step.collateral }), ...expect, ...observed };
    const legs = defined({ collateral: post.collateral, debt: post.debt, short: post.short, margin: post.margin, rawMargin: post.rawMargin, perpLeverage: post.perpLeverage });
    const kept: Confirmed = { ...this.confirmed[venue] };
    if (post.margin !== undefined) delete kept.marginShort;
    else if (post.rawMargin !== undefined) {
      // A rawMargin without its margin (a margin move that diverged, or done with no read-back): an earlier step's margin
      // no longer holds; withConfirmed derives it from this rawMargin and the short it goes with (a margin move leaves
      // the short as it was).
      delete kept.margin;
      kept.marginShort = post.short ?? kept.short ?? this.snap?.policy.short ?? 0;
    }
    this.confirmed[venue] = { ...kept, ...legs, ...(long && { supplied: true }) };
  }

  private goalContext(snap: EngineSnapshot): GoalContext {
    return { config: this.d.config, targets: this.d.targets, policy: this.d.policy, snap };
  }

  /** The policy's emergency, planned on the reading with nothing staged: an emergency acts with each venue's own USDC, staged or not (principle 7). */
  private emergencyPlan(snap: EngineSnapshot): EpisodePlan | undefined {
    return planEmergency(this.goalContext(withStaged(snap, NO_STAGED)));
  }

  /** A leg is below its emergency distance on this tick's reading. */
  private endangered(): boolean {
    return this.snap !== undefined && belowEmergency(this.snap.policy, this.d.targets);
  }

  // ── 4. continue or plan ─────────────────────────────────────────────────────────────────────────────────────────

  private async continueEpisode(start: EpisodeState, emergency: EpisodePlan | undefined, unknown?: Unknown): Promise<TickResult> {
    let ep = start;
    const snap = this.snap!;
    // Principle 2: an unknown outcome halts the episode (L5: the operator is told how to settle it); emergencies still act.
    if (unknown && !ep.halted) ep = this.markHalted(ep.id, `the outcome of ${keyRef(unknown.open)} is unknown: ${unknown.note}`);
    // A rung that re-plans (L1, L3, L4) whose plan the process did not journal before it stopped: planned now (the hedge
    // first, when this episode's own steps left it off). Once the hedge first is journaled after the rung (its last
    // recovery an L2), its steps run and the group plans the rung after them.
    if (ep.unplanned && !ep.halted && ep.recoveries.at(-1)?.level !== "L2") {
      const r = this.planRung(ep, `${ep.unplanned}: the plan of goal ${ep.goal.kind}, made on resume (the process stopped before it was journaled)`);
      if (r) return r;
      ep = this.log.load(ep.id);
    }
    // A new emergency pre-empts what the episode was doing: a re-plan, not a failure's rung (no recovery entry, not
    // counted against maxReplans, and it disarms no drill).
    if (emergency && this.preempts(ep, emergency)) ep = this.replan(ep, emergency, `a new emergency: ${emergency.reason}`);
    // An emergency acts on every step no open key of ours could be doubled by (blocked()); halted or not.
    if (ep.plan.kind === "emergency") return this.runGroup(ep);
    if (ep.halted) return this.finish("halted", ep.id, ep.halted.reason);
    // Principle 2: nothing else acts while an outcome is not known. A transfer in flight holds no position: its step
    // waits for it, the rest of the group does not.
    const settling = ep.open.filter((o) => o.key.kind !== "bridge");
    if (settling.length > 0) return this.finish("waiting", ep.id, `${settling.length} key(s) still settling`);
    // The guards stop what is not an invariant: a hedge restore, or anything run while a leg is in emergency (a flat)
    // or the hedge is off (a group half done), acts on the venue that responds whatever they say.
    if (!(ep.plan.kind === "hedge" || this.invariant(emergency))) {
      const halt = this.venueHalt(snap);
      if (halt) return halt.unread && this.reservationPending(ep) ? this.waitForReservationRead(ep, halt.why) : this.halt(ep.id, halt.why);
      const br = this.breaker(ep.goal);
      if (br) return this.halt(ep.id, `breaker: ${br}`);
      const capped = this.gasCapped(this.remaining(ep).map((x) => x.step));
      if (capped) return this.finish("waiting", ep.id, capped);
    }
    return this.runGroup(ep);
  }

  /**
   * Whether a fresh emergency re-plans the episode: over any plan but an emergency, unless it is a flat both venues
   * can run and not halted (it closes the endangered leg itself); over an emergency, when the fresh one differs and
   * some of it can act now (a deeper one while a venue is down or a key settles: the venue that responds acts again).
   */
  private preempts(ep: EpisodeState, emergency: EpisodePlan): boolean {
    const snap = this.snap!;
    if (ep.plan.kind === "emergency") {
      const keys = this.openKeys();
      return fingerprint(emergency) !== ep.fingerprint && emergency.steps.some((s) => !this.blocked(s, snap, true, keys));
    }
    return !(ep.plan.kind === "flat" && this.bothUp(snap) && !ep.halted);
  }

  private async newEpisode(goal: Goal, emergency: EpisodePlan | undefined): Promise<TickResult> {
    const snap = this.snap!;
    const c = this.goalContext(snap);
    // An abort that named the next goal (local, after a config change) hands over to it, with what it left staged.
    // Goal emergency-only acts on the invariants alone: the hand-over waits for a goal that does more.
    const handover = goal.kind === "emergency-only" ? undefined : handoverOf(this.log.newestFirst());
    const active = handover?.goal ?? goal;
    const staged = handover?.staged ?? NO_STAGED;
    const flat = active.kind === "flat" && this.bothUp(snap);
    // Invariants pre-empt the goal. An emergency: under goal flat with both venues up, the flat (it closes the
    // endangered leg, run urgent); otherwise the emergency (on the venue that responds). Planned with nothing staged.
    if (emergency) return this.begin(active, flat ? planFlat(c, active.consolidate) : emergency);
    // The hedge (a gap of another cause: a liquidation, ADL, a crash): under goal flat with both venues up, the flat
    // restores it by closing what is open; otherwise L2 on the venue that responds. Neither waits for a breaker or the
    // gas cap; one that keeps coming back unchanged backs off (principle 8).
    if (unhedged(snap.policy, this.d.policy.maxNetDeltaRatio)) {
      let plan: EpisodePlan;
      if (flat) plan = planFlat(c, active.consolidate);
      else {
        const h = planHedge(c);
        if ("halt" in h) return this.haltWithout(h.halt);
        plan = h;
      }
      const wait = this.noProgress(plan, HEDGE_BACKOFF_MS);
      if (wait) return this.finish("waiting", undefined, wait);
      if (plan.kind === "hedge") this.level = "L2";
      return this.begin(active, plan);
    }
    const halt = this.venueHalt(snap);
    if (halt) return this.haltWithout(halt.why, undefined, halt.unread);
    // K4: a goal that plans arrivals waits until the credit of every transfer of ours that arrived shows (bounded):
    // no plan from a balance without it.
    const done = active.kind === "image" && imageDone(this.log.newestFirst(), active);
    const arrives = plansArrival(active, () => done);
    if (arrives) {
      const credit = this.creditWait(snap);
      if (credit) return this.finish("waiting", undefined, credit);
    }
    const arrival = arrives ? pendingArrival(this.d.journal) : undefined;
    let plan: EpisodePlan;
    try {
      plan = this.planFor(active, c, staged, { arrival, imageDone: done })!;
    } catch (err) {
      return this.haltWithout(`cannot plan ${active.kind}: ${errorLine(err)}`);
    }
    if (active.kind === "flat" && plan.steps.length === 0 && this.baseFlatState(snap) !== "flat") return this.finish("waiting", undefined, "flat requires a fresh raw-zero Base reading");
    if (plan.steps.length === 0 && !handover) {
      const omission = plan.bridgeSuppression;
      if (active.kind === "run" && omission) telemetry(this.d.log, "idle_bridge_omission", () => ({ bridgeSuppression: omission, configHash: this.d.configHash }));
      if (arrival && this.navReadWindow && !this.stale) retainIdleArrival(this.d.journal, arrival, snap,
        { ...this.navReadWindow, observedAtMs: this.d.now() }, { config: this.d.config, account: this.d.navCreditAccount });
      return this.finish(snap.inFlight.length > 0 ? "waiting" : "idle", undefined, plan.reason);
    }
    if (plan.steps.length > 0) {
      const br = this.breaker(active);
      if (br) return this.haltWithout(`breaker: ${br}`);
      const wait = this.noProgress(plan);
      if (wait) return this.finish("waiting", undefined, wait);
      const capped = this.gasCapped(plan.steps);
      if (capped) return this.finish("waiting", undefined, capped);
      const held = this.failureBackoff(plan);
      if (held) return this.finish("waiting", undefined, held);
    }
    return this.begin(active, plan, staged);
  }

  /** A new episode of `goal` running `plan` (its planned entry, an alert), then its first group. */
  private async begin(goal: Goal, plan: EpisodePlan, staged: Staged = NO_STAGED): Promise<TickResult> {
    const id = this.log.begin({ goal, fingerprint: fingerprint(plan), plan, config: this.config, configHash: this.d.configHash, staged });
    telemetry(this.d.log, "plan", () => ({ phase: "planned", kind: plan.kind, ...(plan.cause && { cause: plan.cause }), ...(plan.cashSource && { cashSource: plan.cashSource }), ...(plan.growthOrder && { growthOrder: plan.growthOrder }), ...(plan.bridgeSuppression && { bridgeSuppression: plan.bridgeSuppression }), stepCount: plan.steps.length, configHash: this.d.configHash }), { episode: id });
    if (!sameStaged(staged, this.snap!.staged)) this.snap = withStaged(this.snap!, staged);
    // Delivery can stall independently of the venues. The journal is already durable; no plan waits for its alert.
    void this.alert(plan.kind === "emergency" ? "critical" : "info", `${goal.kind}: ${plan.kind}${plan.cause ? ` (${plan.cause})` : ""}: ${plan.reason}`);
    return this.runGroup(this.log.load(id));
  }

  /** The goal's plan now (goals.ts planGoal), or undefined when it cannot be re-planned (image). */
  private planFor(goal: Goal, c: GoalContext, staged: Staged, o: { replan?: boolean; arrival?: Arrival; imageDone?: boolean } = {}): EpisodePlan | undefined {
    return planGoal(goal, c, staged, () => this.log.newestFirst(), o);
  }

  // ── 5. one group ────────────────────────────────────────────────────────────────────────────────────────────────

  /** The active plan's steps not done yet, in group order (groupRank). */
  private remaining(ep: EpisodeState): { index: number; step: Step }[] {
    const done = new Set(ep.steps.filter((s) => s.done).map((s) => s.index));
    const prefunded = prefundedShortIndex(ep.plan) >= 0;
    return ep.plan.steps
      .map((step, pos) => ({ index: ep.planBase + pos, step, rank: prefunded ? 0 : groupRank(ep.plan, step, pos) }))
      .filter((x) => !done.has(x.index))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ index, step }) => ({ index, step }));
  }

  private async runGroup(start: EpisodeState): Promise<TickResult> {
    let ep = start;
    const quoted = new Set<number>();
    let expect: LegState | undefined;
    /**
     * Why the group halted while L2 restores the hedge it left off (principle 7: haltHedged): that restore runs in the
     * halted episode, and nothing else does but an emergency.
     */
    let restoring: string | undefined;
    // While restoring, only L2's own escalation goes on: any other rung halts (a halted episode's goal is never re-planned).
    let flatReadback: { readback: BaseFlatReadback; planBase: number } | undefined;
    const climb = (e: EpisodeState, index: number | undefined, rung: Rung): TickResult | undefined =>
      restoring && rung.level !== "L0" && rung.level !== "L5" && !(rung.level === "L2" && unhedged(this.snap!.policy, this.d.policy.maxNetDeltaRatio))
        ? this.finish("halted", e.id, `${restoring}; the hedge restore stopped at ${rung.level}: ${rung.reason}`)
        : this.climb(e, index, rung);
    for (let n = 0; n < MAX_STEPS_PER_TICK; n++) {
      ep = this.log.load(ep.id);
      const emergency = ep.plan.kind === "emergency";
      const held = this.failureBackoff(ep.plan, ep);
      if (held) {
        const r = this.haltHedged(ep, held, restoring);
        if (r) return r;
        restoring = held;
        expect = undefined;
        continue;
      }
      // L5 stops everything but an emergency (an emergency re-planned into a halted episode still runs) and the hedge
      // restore of a group that halted.
      if (ep.halted && !emergency && !(restoring && ep.plan.kind === "hedge")) return this.finish("halted", ep.id, ep.halted.reason);
      const snap = this.snap!;
      if (!this.bothUp(snap) && this.reservationPending(ep)) return this.waitForReservationRead(ep, this.blockedBy(snap, false));
      const order = this.remaining(ep);
      // A step whose key is open (its transfer in flight) waits for it; the rest of the group goes on.
      const waiting = new Set(ep.open.map((o) => o.step));
      if (prefundedShortIndex(ep.plan) >= 0 && order[0] && waiting.has(order[0].index))
        return this.finish("waiting", ep.id, "waiting for the prefunded growth step to settle");
      if (order.some(x => waiting.has(x.index) && (buybackBeforeBridge(ep.plan, x.index - ep.planBase) ||
          (x.step.kind === "addMargin" && buybackBeforeBridge(ep.plan, x.index - ep.planBase - 1))))) {
        return this.finish("waiting", ep.id, "waiting for the pre-transfer Hyperliquid action to settle");
      }
      const ready = order.filter((x) => !waiting.has(x.index));
      // A venue that cannot be read (or a key of ours still settling that a step there could double): an emergency
      // acts on the rest, as far as the other leg's safety allows; anything else halts, hedged (haltHedged). The
      // steps on the venue that responds run only once none is left on the other (Base first: they may follow it).
      const keys = this.openKeys();
      const runnable = ready.filter((x) => !this.blocked(x.step, snap, emergency, keys));
      if (runnable.length < ready.length && !emergency) {
        const why = `${this.blockedBy(snap, false)}: only an emergency acts`;
        const r = this.haltHedged(ep, why, restoring);
        if (r) return r;
        restoring = why;
        expect = undefined;
        continue;
      }
      const next = runnable[0];
      if ((ep.plan.kind === "flat" || ep.goal.kind === "flat" && ep.plan.kind === "none") && next?.step.kind !== "resizeLong") {
        // A legacy done row (or a mined close) does not prove the wallet and all shares are empty.
        if (order.some(x => x.step.kind === "resizeLong") || ep.open.some(x => x.key.kind === "baseTx"))
          return this.finish("waiting", ep.id, "Base cleanup must settle before flat can continue");
        const base = this.baseFlatState(snap);
        const followKnownClose = next?.step.kind === "resizeShort" && next.step.size === 0 && this.canFollowBaseFlat(ep, snap, flatReadback);
        if (base === "unproved" && !followKnownClose) return this.finish("waiting", ep.id, "flat requires a fresh raw-zero Base reading before short close or completion");
        if (base === "residue") {
          flatReadback = undefined;
          const r = climb(ep, next?.index, { level: "L1", reason: "flat Base boundary still has raw collateral or debt; replan cleanup" });
          if (r) return r;
          expect = undefined;
          continue;
        }
      }
      if (!next) {
        if (ready.length > 0) return this.finish("ran", ep.id, `the emergency ran what it could; the rest waits for ${this.blockedBy(snap, true)}`);
        // A halted episode ends aborted (next tick, once its keys are settled), never completed.
        if (ep.halted) return this.finish("halted", ep.id, ep.halted.reason);
        // An emergency ran beside a key still settling (principle 2): nothing else acts until it is known, the hedge
        // restore (L2) included; the next tick settles it.
        const settling = ep.open.filter((o) => o.key.kind !== "bridge");
        if (settling.length > 0) return this.finish("waiting", ep.id, `the group ran; ${settling.length} key(s) still settling: only an emergency acts until they are known`);
        // The group ran: the hedge is checked after every group (beside a transfer in flight too: it holds no position).
        if (unhedged(snap.policy, this.d.policy.maxNetDeltaRatio) && ep.plan.kind !== "flat") {
          const r = this.climb(ep, undefined, { level: "L2", reason: `unhedged after the group (net delta ${this.netDeltaUsd(snap).toFixed(2)} USD)`, failed: "other" });
          if (r) return r;
          continue;
        }
        // The hedge first: the plan of the rung it went before (planRung), made now on the reading after its steps.
        if (ep.unplanned && order.length === 0) {
          const rung = ep.recoveries.findLast((x) => x.level === ep.unplanned);
          const r = this.planRung(ep, `${ep.unplanned}: ${rung?.reason ?? ""} (planned once the hedge was restored)`);
          if (r) return r;
          continue;
        }
        if (order.length > 0 || ep.open.length > 0) return this.finish("waiting", ep.id, `the group ran; the transfer of step ${[...waiting].join(", ")} is in flight: the episode ends once it settles`);
        return this.complete(ep);
      }
      const wait = this.bridgeFreeReserveWait(ep, next.index, next.step, snap);
      if (wait) {
        // The pending reservation is safe to retain only while the existing legs remain hedged.
        if (this.bothUp(snap) && unhedged(snap.policy, this.d.policy.maxNetDeltaRatio)) {
          const r = climb(ep, next.index, { level: "L2", failed: "other", reason: "the existing hedge changed while waiting for the local short reserve" });
          if (r) return r;
        } else if (this.tickGoal?.kind === "flat" && ep.open.length === 0) {
          const reason = "operator close supersedes the waiting bridge-free growth";
          this.log.end(ep.id, "aborted", { reason, costUsd: ep.costUsd, next: this.tickGoal, by: "operator" });
          return this.finish("ended", ep.id, reason, "aborted");
        } else if (this.bothUp(snap) && snap.policy.cross === false && snap.policy.freeMargin >= MIN_MARGIN_MOVE_USD &&
            distances(snap.policy, this.d.targets).perp < this.d.targets.perp.trigger) {
          const reason = "the existing short crossed its ordinary trigger while waiting; restore its available margin";
          this.replan(ep, { kind: "recentre", cause: "perp", steps: [{ kind: "addMargin", usd: snap.policy.freeMargin }], reason }, reason);
        } else {
          const protective = this.ordinaryProtection(snap);
          if (protective) {
            this.replan(ep, protective, `ordinary risk reduction supersedes the waiting local growth: ${protective.reason}`);
          } else {
            if (next.step.kind === "addMargin") return this.finish("waiting", ep.id, wait);
            const released = stepProgress(ep.steps.find(s => s.index === next.index - 1)).usd;
            const s = snap.policy;
            if (!matchedIsolatedGrowth(s) || !(released > 0 && released <= s.freeMargin + 1e-6))
              return this.finish("waiting", ep.id, `${wait}; released ${released.toFixed(6)} USDC, ${s.freeMargin.toFixed(6)} free`);
            const reason = `cancel the ineligible growth and restore its ${released.toFixed(6)} USDC release: ${wait}`;
            this.replan(ep, { kind: "recentre", steps: [{ kind: "addMargin", usd: released, restoreGrowthRelease: true }], reason }, reason);
          }
        }
        expect = undefined;
        continue;
      }
      // Principle 3: the previous step's expected post-state, on the fresh reading, before the next acts.
      if (expect) {
        const off = diverges(expect, preOf(snap), snap.lot, 0.001 * snap.policy.short * snap.policy.mark);
        expect = undefined;
        if (off.length > 0) {
          if (this.reservationPending(ep)) return this.finish("waiting", ep.id, `recheck the released margin after divergence: ${off.join(", ")}`);
          const r = climb(ep, next.index, { level: "L1", reason: `diverged from the previous step's expected post-state: ${off.join(", ")}` });
          if (r) return r;
          continue;
        }
      }
      // Principle 3: a step the fresh reading no longer fits (the price moved since the plan) is re-planned.
      const startMargin = startMarginPlan(ep, next.index, next.step, snap, { config: this.d.config, market: this.market, targets: this.d.targets, addable: this.addable(ep, next.index, snap) });
      if (startMargin) {
        if ("halt" in startMargin) {
          const r = this.haltHedged(ep, startMargin.halt, restoring);
          if (r) return r;
          restoring = startMargin.halt;
          expect = undefined;
          continue;
        }
        this.replan(ep, startMargin.plan, startMargin.plan.reason);
        if (startMargin.shortfall >= 0.01) this.once(`start-margin-${ep.id}`, "warn", startMargin.plan.reason);
        continue;
      }
      const unfit = this.unfit(ep, next.index, next.step, snap);
      if (unfit) {
        const r = climb(ep, next.index, { level: "L1", reason: unfit });
        if (r) return r;
        continue;
      }
      // Principle 6: the bridge is quoted before anything is staged for it.
      const bridge = this.bridgeToQuote(ep, next.index, next.step, quoted);
      if (bridge) {
        quoted.add(bridge.index);
        const rung = await this.preQuote(ep, bridge.index, bridge.step);
        if (rung) {
          const r = climb(ep, bridge.index, rung);
          if (r) return r;
          continue;
        }
      }
      const fallback = flatReadback;
      flatReadback = undefined; // One immediate following step only; never reuse across replan or another action.
      const out = await this.runStep(ep, next.index, next.step, fallback);
      if (out.kind === "done" && out.baseFlatReadback) flatReadback = { readback: out.baseFlatReadback, planBase: ep.planBase };
      if (out.kind === "waitingForReturn") return this.finish("waiting", ep.id, out.reason);
      if (out.kind === "waitingForReserve") continue; // latest reading goes through the group’s wait/repair/close decision
      if (out.kind === "held") {
        // As for an ordinary failed rung, restore/judge on the venues now, never the pre-attempt snapshot.
        await this.reread(ep.id);
        const now = this.log.load(ep.id);
        const em = this.emergencyPlan(this.snap!);
        if (em && this.preempts(now, em)) {
          this.replan(now, em, `a new emergency after ${next.step.kind}: ${em.reason}`);
          expect = undefined;
          continue;
        }
        const r = this.haltHedged(now, out.reason, restoring);
        if (r) return r;
        restoring = out.reason;
        expect = undefined;
        continue;
      }
      if (out.kind === "pending") continue;
      if (out.kind === "preempted") {
        this.replan(this.log.load(ep.id), out.emergency, `a new emergency during the retries of ${next.step.kind}: ${out.emergency.reason}`);
        continue;
      }
      if (out.kind === "failed") {
        // The rung is taken on what the venues show now (a last partial fill moved the short; L2 sizes from it).
        if (out.rung.level !== "L5" && (typeof (await this.reread(ep.id)) === "string" || this.unshownAfter(next.step))) return this.halt(ep.id, `the venues cannot be read after ${next.step.kind} failed`);
        const r = climb(this.log.load(ep.id), next.index, out.rung);
        if (r) return r;
        continue;
      }
      expect = out.expect;
      // A transfer marked CHECK MANUALLY: L5 (the group stops after the checks below, the hedge kept).
      const manual = this.manual(out.transferId);
      if (manual) this.markHalted(ep.id, manual);
      // The reading after the step. A venue that cannot be read under a step still to run is asked again first.
      let read = await this.reread(ep.id);
      for (let i = 1; i < READS_AFTER_STEP && typeof read !== "string" && !emergency && !restoring && !manual && this.stopsOn(ep.id, read); i++) {
        await this.pause(EXECUTION.hlReadAfterWriteMs / (READS_AFTER_STEP - 1), "read-retry", ep);
        read = await this.reread(ep.id);
      }
      if (typeof read === "string" && manual) return this.finish("halted", ep.id, manual);
      // A reading that failed as a whole (Hyperliquid contradicting our step): read() left this tick's reading with each
      // venue as our steps left it and the one it failed on down, which the group goes on with: an emergency on the
      // venue that responds, anything else stops on its next step there, the hedge restored first (haltHedged).
      const fresh = typeof read === "string" ? this.snap! : read;
      // The step's own venue cannot be read: its post-state is not judged on that venue's last good reading, from before
      // the step (principle 4); the reading shows it as the step left it (withConfirmed).
      if (fresh.down[venueOf(next.step)]) expect = undefined;
      // Principle 3, matrix row 16: a new emergency on the fresh reading pre-empts the rest of the group, a venue down or
      // not (the emergency acts on the venue that responds: rows 9 and 10).
      if (!emergency) {
        let em: EpisodePlan | undefined;
        try {
          em = this.emergencyPlan(fresh);
        } catch (err) {
          const why = `cannot plan on this reading: ${errorLine(err)}`, current = this.log.load(ep.id);
          return this.reservationPending(current) ? this.waitForReservationRead(current, why) : this.halt(ep.id, why);
        }
        const now = this.log.load(ep.id);
        if (em && this.preempts(now, em)) {
          this.replan(now, em, `a new emergency after ${next.step.kind}: ${em.reason}`);
          expect = undefined;
          continue;
        }
      }
      if (manual) {
        const r = this.haltHedged(this.log.load(ep.id), manual, restoring);
        if (r) return r;
        restoring = manual;
        expect = undefined;
      }
    }
    return this.halt(ep.id, `more than ${MAX_STEPS_PER_TICK} steps in one tick`);
  }

  /**
   * L5 that keeps the hedge (principle 7): the group stops on `why` (a transfer marked CHECK MANUALLY, a venue that
   * cannot be read under a step still to run), and when this reading shows the hedge off (the group's Base steps ran,
   * its Hyperliquid steps will not), L2 restores it on the venue that responds before the tick ends: a one-shot command
   * stops at this halt, and the halt may last hours. The reading shows each venue it could not read as our steps there
   * left it (withConfirmed; one that failed as a whole after a step: read()). Returns the tick's result, or undefined
   * for the group to run L2's step (in the halted episode). Not for a flat (its buy-back is its hedge restore), a hedge
   * restore (it is one), or a group already restoring.
   */
  private haltHedged(ep: EpisodeState, why: string, restoring: string | undefined): TickResult | undefined {
    if (ep.halted?.reason !== why) this.markHalted(ep.id, why);
    const snap = this.snap!;
    if (restoring || ep.plan.kind === "flat" || ep.plan.kind === "hedge" || !unhedged(snap.policy, this.d.policy.maxNetDeltaRatio)) return this.finish("halted", ep.id, why);
    return this.climb(this.log.load(ep.id), undefined, { level: "L2", reason: `unhedged as the group halts on ${why} (net delta ${this.netDeltaUsd(snap).toFixed(2)} USD)`, failed: "other" });
  }

  /** `transfer <id>: <note>` when the step's transfer is marked CHECK MANUALLY. */
  private manual(transferId: string | undefined): string | undefined {
    const t = transferId ? this.d.journal.action(transferId) : undefined;
    const note = t ? transferFromJournal(t).note : undefined;
    return note?.includes(MANUAL) ? `transfer ${transferId}: ${note}` : undefined;
  }

  /** The group would stop on `snap`: a step it still has to run is on a venue that cannot be read, and no emergency shows. */
  private stopsOn(id: string, snap: EngineSnapshot): boolean {
    if (!this.remaining(this.log.load(id)).some((x) => snap.down[venueOf(x.step)])) return false;
    try {
      return !this.emergencyPlan(snap);
    } catch {
      return false;
    }
  }

  /**
   * Whether a step must wait: its venue cannot be read, or a key of ours still open could be doubled by it (safe.ts
   * waitsForKeys: outside an emergency any Hyperliquid key holds every Hyperliquid step; in an emergency only an open
   * order holds Hyperliquid's orders and margin removals, never an addMargin; a Base key holds nothing). An emergency
   * acts on the rest, but never takes a leg below the other while that one's venue cannot act on it (Base down, or
   * Hyperliquid down or with an order of ours open) unless the leg itself is below emergency.
   */
  private blocked(step: Step, snap: EngineSnapshot, emergency: boolean, keys: readonly ActionKey[]): boolean {
    const venue = venueOf(step);
    if (snap.down[venue] || waitsForKeys(step, keys, emergency)) return true;
    if (!emergency) return false;
    const s = snap.policy;
    const d = distances(s, this.d.targets);
    // Hyperliquid can follow a cut of the long with its own order.
    const hlActs = !snap.down.hl && !orderOpen(keys);
    if (step.kind === "resizeLong" && !hlActs && step.collateral * s.ratio < s.short) return !(d.lending < this.d.targets.lending.emergency);
    if (step.kind === "resizeShort" && snap.down.base && step.size < (s.collateral + (s.walletCollateral ?? 0)) * s.ratio) return !(d.perp < this.d.targets.perp.emergency);
    return false;
  }

  /** What a blocked step waits for. */
  private blockedBy(snap: EngineSnapshot, emergency: boolean): string {
    if (snap.down.base) return `Base cannot be read (${snap.down.base})`;
    if (snap.down.hl) return `Hyperliquid cannot be read (${snap.down.hl})`;
    return emergency ? "Hyperliquid, where an order of ours is still settling" : "Hyperliquid, where a key of ours is still settling";
  }

  /** The keys of every open episode not settled yet (blocked()'s `keys`). */
  private openKeys(): ActionKey[] {
    return this.log.openIds().flatMap((id) => this.log.load(id).open.map((o) => o.key));
  }

  private bothUp(snap: EngineSnapshot): boolean {
    return !snap.down.base && !snap.down.hl;
  }

  /** Preserve a settled, outstanding early release across unreadable venues. Never adopt an unsettled Base key. */
  private reservationPending(ep: EpisodeState): boolean {
    const first = ep.plan.steps[0];
    if (first?.kind === "addMargin" && first.restoreGrowthRelease)
      return ep.open.length === 0 && !ep.steps.find(s => s.index === ep.planBase)?.done;
    const short = prefundedShortIndex(ep.plan);
    if (short < 2 || short !== ep.plan.steps.length - 1 || ep.open.length > 0) return false;
    const release = ep.steps.find(s => s.index === ep.planBase + short - 2);
    const long = ep.steps.find(s => s.index === ep.planBase + short - 1);
    return !!release?.done && !long?.done && !stepProgress(long).swapped;
  }

  private waitForReservationRead(ep: EpisodeState, why: string): TickResult {
    this.once(`unread-reserve-${ep.id}`, "critical", `held local growth until both venues can be verified: ${why}`);
    return { ...this.finish("waiting", ep.id, `held local growth: ${why}`), unread: true };
  }

  /** While waiting, a fresh ordinary trigger can supersede the grow with a risk-reducing plan.
   * Never release the reserve into an alternative plan that increases either leg, or borrows on endangered lending. */
  private ordinaryProtection(snap: EngineSnapshot): EpisodePlan | undefined {
    if (!this.bothUp(snap)) return;
    const s = snap.policy, d = distances(s, this.d.targets);
    const lending = d.lending < this.d.targets.lending.trigger;
    if (!lending && d.perp >= this.d.targets.perp.trigger) return;
    const p = planRun(this.goalContext(snap));
    if (p.kind !== "recentre" || !p.steps.length || p.steps.some(step =>
      step.kind === "resizeLong" && step.collateral > s.collateral + (s.walletCollateral ?? 0) ||
      step.kind === "resizeShort" && step.size > s.short ||
      lending && (step.kind === "borrow" || step.kind === "bridge" && step.direction === "toHyperCore"))) return;
    return p;
  }

  /** After releasing isolated margin, keep this plan open until its complete matched sell can still be funded.
   * A generic replan could misinterpret the newly released cash as ordinary free equity. Emergency and flat
   * preemption remain available. A confirmed swap continues to hedge/recover through the usual paths. */
  private bridgeFreeReserveWait(ep: EpisodeState, index: number, step: Step, snap: EngineSnapshot): string | undefined {
    if (step.kind === "addMargin" && step.restoreGrowthRelease) {
      const remaining = step.usd - stepProgress(ep.steps.find(s => s.index === index)).usd;
      if (Math.round(remaining * 1e6) > 0 && (!matchedIsolatedGrowth(snap.policy) || Math.round(remaining * 1e6) > Math.floor(snap.policy.freeMargin * 1e6 + 1e-6)))
        return `return of released margin pending: ${remaining.toFixed(6)} USDC due, ${snap.policy.freeMargin.toFixed(6)} free`;
    }
    if (step.kind !== "resizeLong" || stepProgress(ep.steps.find(s => s.index === index)).swapped) return;
    const shortIndex = prefundedShortIndex(ep.plan);
    if (shortIndex < 0 || shortIndex !== ep.plan.steps.length - 1) return;
    const sell = ep.plan.steps[shortIndex]!, s = snap.policy;
    if (!this.bothUp(snap) || !matchedIsolatedGrowth(s) || sell.kind !== "resizeShort" || sell.size !== onLots(step.collateral * s.ratio, snap.lot))
      return "waiting for the original matched isolated pair and its current book before growing on Base";
    if (!(s.margin >= growthMarginFloor(s.mark, s.short, this.d.targets, "trigger")))
      return "waiting for the released short margin to clear its adverse-price trigger floor";
    const usd = (sell.size - s.short) * shortGrowthReservationUnit(s.mark, s.mid!, s.perpLeverage!, "before-long");
    if (!(step.collateral > s.collateral && usd > 0 && usd <= s.freeMargin + 1e-6))
      return "waiting for the complete matching short increase to be funded by local free margin";
    return this.unfit(ep, index, step, snap);
  }

  /**
   * Why a step no longer fits the fresh reading (principle 3: the price moved since the plan), or undefined: a grow of
   * the long, or a removal staging a withdrawal, that would leave its leg under its trigger at the prices now. Emergency,
   * flat and start plans are exempt (they shrink, or open at the target with equity).
   */
  private unfit(ep: EpisodeState, index: number, step: Step, snap: EngineSnapshot): string | undefined {
    if (ep.plan.kind === "emergency" || ep.plan.kind === "flat" || ep.goal.kind === "start") return undefined;
    const s = snap.policy;
    const t = this.d.targets;
    const held = s.collateral + (s.walletCollateral ?? 0);
    if (prefundedShortIndex(ep.plan) >= 0 && (step.kind === "borrow" || step.kind === "bridge") && unhedged(s, this.d.policy.maxNetDeltaRatio))
      return "the local hedge must be restored before staging or sending the transfer";
    if (step.kind === "resizeLong" && step.collateral > held && !stepProgress(ep.steps.find((x) => x.index === index)).swapped) {
      const debt = s.debt + (step.collateral - held) * s.mark * s.ratio;
      const d = lendingDistance(debt / (step.collateral * s.oracle), t.lltv);
      if (d < t.lending.trigger) return `growing the long to ${step.collateral} would leave lending ${pct(d)} from liquidation, under its ${pct(t.lending.trigger)} trigger, at the prices now`;
    }
    if (step.kind === "removeMargin" && staging(ep, index, step) && s.short > 0) {
      const usd = step.usd - stepProgress(ep.steps.find((x) => x.index === index)).usd;
      const d = perpDistance((s.margin - usd) / (s.short * s.mark), t.maintenanceMargin);
      if (usd >= 0.01 && d < t.perp.trigger) return `removing ${usd.toFixed(2)} USD of margin would leave the perp ${pct(d)} from liquidation, under its ${pct(t.perp.trigger)} trigger, at the mark now`;
    }
    return undefined;
  }

  /**
   * The bridge step to quote before `step` runs (principle 6): before its staging step (a borrow, a shrink that keeps,
   * a removeMargin: expect.ts stagingFor), else before the bridge itself.
   */
  private bridgeToQuote(ep: EpisodeState, index: number, step: Step, quoted: Set<number>): { index: number; step: Extract<Step, { kind: "bridge" }> } | undefined {
    const pos = index - ep.planBase;
    const steps = ep.plan.steps;
    let at: number | undefined;
    if (staging(ep, index, step)) at = steps.findIndex((s, i) => i > pos && s.kind === "bridge" && s.direction === stagingFor(step));
    else if (step.kind === "bridge" && !steps.slice(0, pos).some((s, i) => staging(ep, ep.planBase + i, s) && stagingFor(s) === step.direction)) at = pos;
    if (at === undefined || at < 0 || quoted.has(ep.planBase + at)) return undefined;
    const b = steps[at]!;
    if (b.kind !== "bridge" || ep.plan.kind === "flat") return undefined;
    return { index: ep.planBase + at, step: b };
  }

  /** Principle 6: quoteBridge as the bridge step's attempt; a refusal stages nothing (L0, then L3). */
  private async preQuote(ep: EpisodeState, index: number, step: Extract<Step, { kind: "bridge" }>): Promise<Rung | undefined> {
    let attempt = this.nextAttempt(this.log.load(ep.id), index);
    for (let retries = 0; ; retries++, attempt++) {
      const context = { episode: ep.id, step: index, attempt, log: this.d.log };
      const started = telemetryClock();
      telemetry(this.d.log, "attempt", () => ({ phase: "start", operation: "quoteBridge" }), context);
      try {
        const target = { direction: step.direction, usd: step.usd, purpose: this.bridgePurpose(ep) };
        const ctx = { fault: (p: FaultPoint) => this.fault(ep.id, index, attempt, p) };
        await withTelemetry(context, () => this.profile ? this.profile("action", "quoteBridge", profileMode(ep, retries > 0), () => this.d.actions.quoteBridge(target, ctx)) : this.d.actions.quoteBridge(target, ctx));
        telemetry(this.d.log, "attempt", () => ({ phase: "end", operation: "quoteBridge", durationMs: telemetryClock() - started, outcome: "done" }), context);
        return undefined;
      } catch (err) {
        rethrowSubmissionDenial(err);
        if (isKill(err)) throw err;
        const e = asActionError(err);
        telemetry(this.d.log, "attempt", () => ({ phase: "end", operation: "quoteBridge", durationMs: telemetryClock() - started, outcome: e.failure }), context);
        this.log.append(ep.id, "failed", { class: e.failure, attempt, error: e.message, costUsd: 0 }, index);
        const f: Failure = { cls: e.failure, error: e.message, step, preShort: 0, goal: ep.goal.kind, plan: ep.plan.kind, retries, remainders: 0, maxRetries: this.d.engine.maxRetries, staging: false, hedged: !unhedged(this.snap!.policy, this.d.policy.maxNetDeltaRatio) };
        const rung = this.budgeted(this.log.load(ep.id), f, nextRung(f));
        if (rung.level !== "L0") return rung;
        await this.pause(rung.delayMs, "bridge-retry", ep, index, attempt);
      }
    }
  }

  /**
   * One step: attempts until done or a rung past L0. Each attempt reads fresh (principle 3), gets a new attempt
   * number (a new cloid) and its amount from that reading; a failure is journaled with its class, then nextRung picks
   * L0 (retry after its delay, or a partial fill's remainder) or hands the rung back.
   */
  private async runStep(start: EpisodeState, index: number, step: Step, fallback?: { readback: BaseFlatReadback; planBase: number }): Promise<Outcome> {
    let ep = start;
    let attempt = this.nextAttempt(ep, index);
    // L2's time limit, from when the hedge broke (journaled: a restart keeps it).
    const deadline = ep.l2Since !== undefined ? ep.l2Since + this.d.engine.maxUnhedgedSeconds * 1000 : undefined;
    const flatBoundary = (): Outcome | undefined => {
      if (ep.plan.kind !== "flat" || step.kind !== "resizeShort" || step.size !== 0) return;
      const base = this.baseFlatState(this.snap!);
      if (base === "residue") return { kind: "failed", rung: { level: "L1", reason: "fresh Base residue before flat short attempt" } };
      if (base === "unproved" && !this.canFollowBaseFlat(ep, this.snap!, fallback)) return { kind: "held", reason: "raw Base flat readback unavailable or expired before short attempt" };
    };
    const localShort = prefundedShortIndex(ep.plan);
    for (let retries = 0, remainders = 0; ; attempt++) {
      let executionStep = step;
      const wait = this.bridgeFreeReserveWait(ep, index, step, this.snap!);
      if (wait) return { kind: "waitingForReserve" };
      if (localShort >= 0) {
        const s = this.snap!.policy;
        const short = ep.plan.steps[localShort]!;
        if (short.kind === "resizeShort" && step.kind === "resizeLong" && !stepProgress(ep.steps.find(x => x.index === index)).swapped) {
          const usd = (short.size - s.short) * shortGrowthReservationUnit(s.mark, s.mid ?? s.mark, s.perpLeverage ?? this.d.targets.perpLeverage, "before-long");
          if (this.snap!.down.hl || step.collateral <= s.collateral + (s.walletCollateral ?? 0) || !(usd > 0 && usd <= s.freeMargin + 1e-6))
            return { kind: "failed", rung: { level: "L1", reason: "the matching short increase is no longer funded by local free margin" } };
        }
        if ((step.kind === "borrow" || step.kind === "bridge") && (this.snap!.down.hl || this.snap!.down.base))
          return { kind: "held", reason: "both venues must be observable before transferring after a local grow" };
        if ((step.kind === "borrow" || step.kind === "bridge") && unhedged(s, this.d.policy.maxNetDeltaRatio))
          return { kind: "failed", rung: { level: "L1", reason: "the local hedge must be restored before staging or sending the transfer" } };
        if (step.kind === "resizeShort" && index === ep.planBase + localShort) {
          const snap = this.snap!;
          if (!this.bothUp(snap)) return { kind: "held", reason: "both venues must be observable to size the prefunded hedge" };
          // The swap can deliver a different quantity from the plan. Match the confirmed long on the venue's lot
          // grid, within the journaled ceiling and the cash actually available at the existing isolated leverage.
          const matched = Math.min(step.size, onLots(exposure(s), snap.lot));
          if (step.size < s.short || (matched < s.short && unhedged(s, this.d.policy.maxNetDeltaRatio)))
            return { kind: "failed", rung: { level: "L1", reason: "the prefunded growth would now buy back the short" } };
          const unit = shortGrowthUnit(s.mark, s.mid ?? s.mark, s.perpLeverage ?? this.d.targets.perpLeverage);
          const affordable = onLots(s.short + (s.freeMargin + 1e-6) / unit, snap.lot, Math.floor);
          // A previously applied sell may already cover the confirmed long. Never buy it back in a growth step.
          const size = Math.max(s.short, Math.min(matched, affordable));
          if (unhedged({ ...s, short: size }, this.d.policy.maxNetDeltaRatio))
            return { kind: "failed", rung: { level: "L2", failed: "growth", reason: "the locally funded short cannot match confirmed Base exposure within hedge tolerance" } };
          executionStep = { ...step, size };
        }
      }
      if (step.kind === "resizeShort" && buybackBeforeBridge(ep.plan, index - ep.planBase) && step.size > this.snap!.policy.short) {
        return { kind: "failed", rung: { level: "L1", reason: "the pre-transfer buyback would now grow the short" } };
      }
      const beforeAdmission = flatBoundary(); if (beforeAdmission) return beforeAdmission;
      // After plan fitness/bridge prequote, and again on every retry. A denial must escape the venue-error
      // ladder: neither a new economic attempt nor automatic recovery may spend an unreserved remainder.
      if (this.d.groupAdmission) {
        ep = this.log.load(ep.id);
        const sequence = () => this.d.journal.actions().reduce((n, a) => Math.max(n, a.steps.at(-1)?.seq ?? 0), 0);
        const request = groupAdmissionRequest({ episode: ep, remaining: this.remaining(ep), next: { index, step, attempt },
          snapshot: this.snap!, readWindow: this.groupReadWindow, observedAtMs: this.d.now(), journalSequence: sequence() });
        await admitEngineGroup(this.d.groupAdmission, request, () => this.d.now(), () =>
          sequence() === request.journalSequence && configHash(this.log.load(ep.id)) === configHash(request.episode) &&
          configHash(this.snap) === configHash(request.snapshot) && configHash(this.d.config) === ep.configHash);
      }
      const afterAdmission = flatBoundary(); if (afterAdmission) return afterAdmission;
      const snap = this.snap!;
      const urgent = this.urgent(ep);
      const pre = preOf(snap);
      const slippageBps = ep.plan.kind === "flat" && step.kind === "resizeShort" ? EXECUTION.buyBackSlippageBps[Math.min(retries, EXECUTION.buyBackSlippageBps.length - 1)] : undefined;
      const ctx = this.ctx(ep, index, step, attempt, pre, slippageBps, snap.hlAt);
      const act = this.call(ep, index, executionStep, snap);
      let res: ActionResult | undefined;
      let err: ActionError | undefined;
      const context = { episode: ep.id, step: index, attempt, log: this.d.log, oracle: snap.policy.oracle, evmChainId: this.d.config.chains[this.market.chain]!.chainId };
      const started = telemetryClock(), readStartedAtMs = diagnosticClock(() => this.d.now());
      telemetry(this.d.log, "attempt", () => ({ phase: "start", operation: step.kind }), context);
      try {
        res = act ? await withTelemetry(context, () => this.profile ? this.profile("action", step.kind, profileMode(ep, retries > 0 || remainders > 0), () => act(ctx)) : act(ctx)) : { kind: "done", observed: {}, prices: { ts: this.d.now() }, costUsd: 0 };
      } catch (x) {
        if (isKill(x)) throw x;
        err = asActionError(x);
      }
      telemetry(this.d.log, "attempt", () => ({ phase: "end", operation: step.kind, durationMs: telemetryClock() - started, outcome: res?.kind ?? err?.failure ?? "error" }), context);
      ep = this.log.load(ep.id);
      const rawObserved = res?.observed ?? err?.observed;
      const readCompletedAtMs = diagnosticClock(() => this.d.now());
      const ownPrices = res && "prices" in res ? res.prices : undefined;
      const ownMark = ownPrices && ownPrices.ts >= readStartedAtMs && ownPrices.ts <= readCompletedAtMs ? ownPrices.mark : undefined;
      const readEvidence = EPISODE_DATA.done.shape.observedRead.safeParse({ readStartedAtMs, readCompletedAtMs, readElapsedMs: telemetryClock() - started,
        ...(ownMark !== undefined && { mark: ownMark }) });
      const observedRead = rawObserved && [rawObserved.freeMargin, rawObserved.rawMargin, rawObserved.short].every(n => typeof n === "number" && Number.isFinite(n)) && readEvidence.success ? readEvidence.data : undefined;
      if (res?.kind === "done") {
        if (step.kind === "addMargin" && step.restoreGrowthRelease && Math.round((step.usd - stepProgress(ep.steps.find(s => s.index === index)).usd) * 1e6) > 0)
          return { kind: "waitingForReturn", reason: "the completed margin action did not return its journaled release in full; recheck its remaining balance" };
        const prices = { ...snap.prices, ...defined(res.prices) } as PriceStamp;
        this.log.append(ep.id, "done", { observed: res.observed, prices, costUsd: res.costUsd, ...(observedRead && { observedRead }), ...(res.transferId && { transferId: res.transferId }) }, index);
        if (res.prices.block !== undefined) this.minBlock = Math.max(this.minBlock ?? 0, res.prices.block);
        const expect = this.stepExpect(this.log.load(ep.id), index);
        this.confirm(step, res.observed, expect);
        if (STEP_VENUE[step.kind] === "hl") this.hlExpect = hlFields(Object.keys(res.observed).length > 0 ? res.observed : expect);
        const rawFlat = ep.plan.kind === "flat" && step.kind === "resizeLong" && step.collateral === 0 ? baseFlatReadback(res, { episode: start.id, step: index, attempt }) : undefined;
        return { kind: "done", expect, ...(res.transferId && { transferId: res.transferId }), ...(rawFlat && { baseFlatReadback: rawFlat }) };
      }
      const cls = res ? (res.kind === "partial" ? "partial" : "stale") : err!.failure;
      const error = res ? (res.kind === "partial" ? "filled short of the target" : "the venue no longer shows ctx.pre: nothing was done") : err!.message;
      const observed = res?.observed ?? err?.observed;
      const costUsd = res && res.kind === "partial" ? res.costUsd : (err?.costUsd ?? 0);
      const failed: StepFailed = { class: cls, attempt, error, costUsd,
        ...(err?.prefundedSellRefusal && { prefundedSellRefusal: err.prefundedSellRefusal }), ...(observed && { observed }), ...(observedRead && { observedRead }) };
      let controlError: string | undefined;
      if (err instanceof RepayWalletShortfall && step.kind === "repay" && !restoresHedge(ep.plan.kind)) {
        try { recordRepayFailure(this.d.journal, ep, index, attempt, failed); }
        catch (x) {
          if (isKill(x)) throw x;
          controlError = "cannot verify deterministic failure controls; normal work stopped";
        }
      }
      this.log.append(ep.id, "failed", failed, index);
      ep = this.log.load(ep.id);
      const held = controlError ?? this.failureBackoff(ep.plan, ep);
      if (held) return { kind: "held", reason: held };
      // A burn not mined when bridgeOnce stopped following it: its key is pending (the keys table), not unknown.
      if (cls === "unknown" && step.kind === "bridge" && ep.open.some((o) => o.step === index && o.key.kind === "bridge")) return { kind: "pending" };
      // Principle 4: an attempt that failed partway on Hyperliquid (a partial fill, a diverged move) left it as its
      // read-back showed (a partial result), else as its last applied key left it (appliedPost: an order by what its
      // settlement says filled). That is kept as a done step's legs are: what Hyperliquid must show before the next
      // reading counts (hlExpect), and how a reading that cannot read it shows it (withConfirmed), never as its
      // reading from before the attempt (a hedge restore would follow the short as it was before the fill).
      if (STEP_VENUE[step.kind] === "hl" && (cls === "partial" || cls === "diverged")) {
        const applied = this.lastApplied(ep, index);
        const shown = cls === "partial" && observed && Object.keys(observed).length > 0 ? observed : undefined;
        const order = applied?.intent.key.kind === "hlOrder";
        // An order applied without its fill journaled (resolved by hand) may have filled any part of its size.
        const left = shown ?? (applied && !(order && applied.filled === undefined) ? applied.post : undefined);
        if (left) {
          this.confirm(step, left, {});
          this.hlExpect = hlFields(left);
        }
        if (!shown && order) return { kind: "failed", rung: { level: "L5", reason: `${step.kind}: an order filled in part and Hyperliquid does not show the fill yet: its remainder cannot be sized` } };
      }
      const hedged = !unhedged(this.snap!.policy, this.d.policy.maxNetDeltaRatio);
      const f: Failure = { cls, error, step, preShort: pre.short ?? 0, goal: ep.goal.kind, plan: ep.plan.kind, retries, remainders, maxRetries: this.d.engine.maxRetries, staging: staging(ep, index, step), hedged };
      let rung = this.budgeted(ep, f, nextRung(f));
      if (step.kind === "addMargin" && step.restoreGrowthRelease && rung.level === "L1")
        return { kind: "waitingForReturn", reason: `the return of released margin still needs reconciliation: ${error}` };
      // L2's time limit is on the hedge: a step after the restore (its released margin re-added) is past it.
      if (rung.level === "L0" && deadline !== undefined && !hedged && this.d.now() + rung.delayMs > deadline) rung = { level: "L5", reason: `the hedge is not restored within engine.maxUnhedgedSeconds (${this.d.engine.maxUnhedgedSeconds} s): ${error}` };
      if (rung.level !== "L0") return { kind: "failed", rung };
      if (cls === "partial") remainders++;
      else retries++;
      if (rung.delayMs > 0) await this.pause(rung.delayMs, "step-retry", ep, index, attempt);
      // Fresh state for the retry; an emergency that appeared meanwhile pre-empts the step of a plan that is not
      // urgent (a flat closes the endangered leg itself).
      const fresh = await this.read(ep);
      if (typeof fresh === "string") return { kind: "failed", rung: { level: "L5", reason: fresh } };
      if (this.unshownAfter(step)) return { kind: "failed", rung: { level: "L5", reason: `outcome unknown: Hyperliquid not read after ${step.kind} failed (${fresh.down.hl})` } };
      if (urgent || ep.plan.kind === "flat") continue;
      let emergency: EpisodePlan | undefined;
      try {
        emergency = this.emergencyPlan(fresh);
      } catch (x) {
        return { kind: "failed", rung: { level: "L5", reason: `cannot plan on this reading: ${errorLine(x)}` } };
      }
      if (emergency) return { kind: "preempted", emergency };
    }
  }

  /**
   * The unhedged budget on an L0 rung (recover.ts overBudget): while this episode's own steps have the hedge off
   * (hedgeOffSince: journaled, so a restart keeps it) and the reading shows it off, a retry that would leave less of
   * engine.maxUnhedgedSeconds than EXECUTION.restoreReserveMs (for itself and the restore after it, on the other venue
   * than the step's) is not made: the step takes at once the rung it would take out of retries (outOfRetries), whose
   * reason says so. A plan that restores the hedge itself (an emergency, a hedge restore with its own limit, a flat)
   * and any retry while hedged keep their retries; so does a step whose rung could not restore the hedge from this
   * reading (restores()): the retry is then the one restore left. A partial fill's remainder keeps it too: the venue
   * just filled part of the order, so the remainder (at once, on the venue that responds) restores the hedge sooner
   * than any rung (L2 would shrink the long on Base). The time is the journal's (Journal.time), the clock `since` was
   * stamped on: the engine's own clock may differ (a test moves it to age the journal for the breakers and deadlines),
   * and an episode journaled after such a move would read as unhedged since before it.
   */
  private budgeted(ep: EpisodeState, f: Failure, rung: Rung): Rung {
    if (rung.level !== "L0" || f.hedged !== false || f.cls === "partial" || restoresHedge(ep.plan.kind)) return rung;
    const since = this.hedgeOffSince(ep);
    if (since === undefined) return rung;
    const why = overBudget({ now: this.d.journal.time(), delayMs: rung.delayMs, since, maxUnhedgedSeconds: this.d.engine.maxUnhedgedSeconds, restoreOn: venueOf(f.step) === "hl" ? "base" : "hl" });
    const cut = why ? outOfRetries(f, why) : undefined;
    return cut && this.restores(ep, f.step, cut) ? cut : rung;
  }

  /**
   * Whether `rung`, taken for `step` now, restores the hedge from this reading, as the budget assumes: L2's steps exist
   * (hedgeSteps: not a growth of the long back that would leave lending under its trigger, as after an image's or a
   * lending cut's shrink; not on a venue that is down) within L2's count; an L1 or L3 has its hedge first (restoreSteps)
   * or an emergency to plan, and an L1 a re-plan left; L4's flat has both venues. Otherwise cutting the retries would
   * halt or end with the hedge off, waiting for the next tick: the step's retry is made instead.
   */
  private restores(ep: EpisodeState, step: Step, rung: Rung): boolean {
    const snap = this.snap!;
    switch (rung.level) {
      case "L2":
        return l2Left(ep) && "steps" in hedgeSteps(snap.policy, this.d.targets, rung.failed, !snap.down.hl, !snap.down.base);
      case "L1":
      case "L3": {
        if (rung.level === "L1" && ep.l1 >= this.d.engine.maxReplans) return false;
        try {
          if (rung.level === "L1" && this.emergencyPlan(snap)) return true;
        } catch {
          return false;
        }
        return l2Left(ep) && this.restoreSteps(venueOf(step)) !== undefined;
      }
      case "L4":
        return this.bothUp(snap);
      default:
        return false;
    }
  }

  /** Since when this episode's own steps have had the hedge off, from its journal (safe.ts hedgeOffSince), or undefined. */
  private hedgeOffSince(ep: EpisodeState): number | undefined {
    const s = this.snap!;
    return hedgeOffSince(this.log.entries(ep.id), { ratio: s.policy.ratio, lot: s.lot, maxNetDeltaRatio: this.d.policy.maxNetDeltaRatio, mark: s.policy.mark });
  }

  /** The action of `step` with its amount taken from `snap` (principle 3), or undefined when there is nothing to do. */
  private call(ep: EpisodeState, index: number, step: Step, snap: EngineSnapshot): ((ctx: ActionContext) => Promise<ActionResult>) | undefined {
    const a = this.d.actions;
    const pre = preOf(snap);
    const s = snap.policy;
    // What the step's applied keys already did (a crash before its done, a partial result): only the rest is moved.
    const done = stepProgress(ep.steps.find((x) => x.index === index));
    switch (step.kind) {
      case "resizeLong": {
        if (ep.plan.kind === "flat" && step.collateral === 0) return ctx => a.ensureLong({ collateral: 0, fullClose: true }, ctx);
        // Its swap landed: the long is resized (a re-run would trade the swap's slippage again), and what it kept staged.
        if (done.swapped) return undefined;
        // Goal start opens the long from the wallet's unstaged USDC as equity, at the target LTV on the oracle; every
        // other grow takes none.
        const equityUsd = ep.goal.kind === "start" ? Math.max(0, Math.min((pre.wallet ?? 0) - ep.staged.chainUsd, (step.collateral - s.collateral) * s.oracle * (1 - this.d.targets.targetLtv))) : undefined;
        // A shrink that keeps what a borrow after it would take, for its bridge (policy.ts shrinkKeeps): capped as that
        // borrow would be, at the target LTV on the oracle (the action caps it on the collateral left, read then), and
        // by its quote's minimum less the least repay (executor.ts keepTerms: a pure rise keeps k a little under x).
        const keep = step.keep !== undefined && step.keep > 0 && staging(ep, index, step) ? { usd: step.keep, maxLtv: this.d.targets.targetLtv } : undefined;
        return (ctx) => a.ensureLong({ collateral: step.collateral, ...(equityUsd !== undefined && { equityUsd }), ...(keep && { keep }) }, ctx);
      }
      case "borrow": {
        // Never past the target LTV on the fresh oracle (the policy's cap, x ≤ targetLtv × q × oracle − debt); an image
        // borrows past it by design (the state a drop leaves).
        const want = step.usd - done.usd;
        const room = ep.plan.kind === "image" ? want : this.d.targets.targetLtv * s.collateral * s.oracle - s.debt;
        const usd = room < want - 0.01 ? room : want;
        if (usd < 0.01) return undefined;
        return (ctx) => a.ensureDebt({ debt: s.debt + usd }, ctx);
      }
      case "repay": {
        const usd = step.usd - done.usd;
        if (usd < 0.01 || !(s.debt > 0)) return undefined;
        // A repay of everything needs the debt plus its interest in the wallet (by shares); short of that, a cent stays.
        const all = usd >= s.debt - 0.01 && (pre.wallet ?? 0) >= s.debt * (1 + 1e-4) + 0.01;
        const debt = all ? 0 : Math.max(0.01, s.debt - Math.min(usd, pre.wallet ?? 0));
        return (ctx) => a.ensureDebt({ debt }, ctx);
      }
      case "resizeShort": {
        // Principle 5 (P6's hedged open): a start's short follows the long as it was confirmed, collateral × ratio in
        // whole lots (rounded down), not the plan's estimate of what the long's swap would return.
        const size = ep.plan.kind === "start" && step.size > 0 && s.collateral > 0 ? onLots(exposure(s), snap.lot, Math.floor) : step.size;
        // A remainder under Hyperliquid's $10 minimum (which reduce-only orders meet too, but the whole short's close)
        // cannot be placed: hedged within the tolerance, the step is done.
        const rest = Math.abs(size - Math.max(0, s.short));
        if (size > 0 && rest > 0 && rest * s.mark < MIN_ORDER_USD && !unhedged(s, this.d.policy.maxNetDeltaRatio)) return undefined;
        return (ctx) => a.ensureShort({ size, ...(buybackBeforeBridge(ep.plan, index - ep.planBase) && { reduceOnly: true }),
          ...(prefundedShortIndex(ep.plan) === index - ep.planBase && { prefundedGrowth: true }) }, ctx);
      }
      case "addMargin": {
        // An emergency puts everything free on the short (it stages and withdraws nothing, and its re-add runs after the
        // reduction, on a fresh reading): the policy plans the released margin net of a cushion (ADVERSE_MOVE) that would
        // leave the perp under its trigger. Anything else adds at most its plan.
        const want = ep.plan.kind === "start" ? Math.max(0, this.d.targets.perpMarginRatio * s.short * s.mark - s.margin) : Infinity;
        if (step.restoreGrowthRelease) {
          const micros = Math.round((step.usd - done.usd) * 1e6);
          if (micros <= 0) return undefined;
          return (ctx) => a.ensureMargin({ rawMargin: snap.rawMargin + micros / 1e6, restoreGrowthRelease: true }, ctx);
        }
        const usd = ep.plan.kind === "emergency" ? this.addable(ep, index, snap) : Math.min(step.usd - done.usd, want, this.addable(ep, index, snap));
        if (usd < 0.01 || !(s.short > 0)) return undefined;
        return (ctx) => a.ensureMargin({ rawMargin: snap.rawMargin + usd }, ctx);
      }
      case "removeMargin": {
        const usd = step.usd - done.usd;
        if (usd < 0.01) return undefined;
        const short = prefundedShortIndex(ep.plan);
        return (ctx) => a.ensureMargin({ rawMargin: snap.rawMargin - usd,
          ...(short >= 0 && { reserveForGrowth: short === ep.plan.steps.length - 1 ? "trigger" : "emergency" }) }, ctx);
      }
      case "bridge": {
        let usd = step.usd;
        if (ep.plan.kind === "flat") {
          // A consolidating flat moves what is free once the short is closed, less the withdrawal reserve.
          usd = maxWithdrawalUsd(pre.freeMargin ?? 0);
          if (usd < this.d.policy.minTransferUsd) return undefined;
        } else if (step.direction === "toHyperCore" && this.stagesToHl(ep)) {
          // What its borrow or its shrink's keep staged, never more: a cap at the target LTV on the fresh oracle (a
          // shrink's keep also at its quote's minimum less the least repay: executor.ts keepTerms) made it less than
          // planned, the rest of x staying as debt not taken, a little less margin to Hyperliquid. No cent's tolerance
          // up to x: a keep k a cent or less under x leaves the wallet k and the swap's surplus over its minimum, none
          // at the slippage bound, so a burn of x there is refused, and each retry with it. Floored to the base unit
          // (the staged sum's float noise, under a millionth of one, is not a unit short).
          usd = Math.min(usd, Math.floor(ep.staged.chainUsd * 1e6 + 1e-6) / 1e6);
          const policy = this.d.policy;
          const ordinary = this.bridgePurpose(ep) === "rebalance";
          const minimum = ordinary ? policy.minRebalanceTransferUsd! : policy.minTransferUsd;
          if (usd < minimum || (ordinary && usd <= policy.costs.bridgeFee(usd, step.direction))) return undefined;
        }
        return (ctx) => a.bridgeOnce({ direction: step.direction, usd, purpose: this.bridgePurpose(ep) }, ctx);
      }
    }
  }

  private bridgePurpose(ep: EpisodeState): "rebalance" | undefined {
    return ep.plan.kind === "recentre" && ep.goal.kind === "run" && this.d.policy.minRebalanceTransferUsd !== undefined ? "rebalance" : undefined;
  }

  /** The plan stages USDC for its transfer to Hyperliquid: a borrow, or a shrink that keeps (expect.ts stagingFor). */
  private stagesToHl(ep: EpisodeState): boolean {
    return ep.plan.steps.some((s, i) => stagingFor(s) === "toHyperCore" && staging(ep, ep.planBase + i, s));
  }

  /**
   * Free USDC an addMargin may take: what is free net of staging (under goal local, what is free at all: local re-adds
   * the staged margin), less a withdrawal the plan still has to make.
   */
  private addable(ep: EpisodeState, index: number, snap: EngineSnapshot): number {
    const done = new Set(ep.steps.filter((s) => s.done).map((s) => s.index));
    const withdrawal = ep.plan.steps.find((s, i) => s.kind === "bridge" && s.direction === "fromHyperCore" && !done.has(ep.planBase + i) && ep.planBase + i !== index);
    const keep = withdrawal && withdrawal.kind === "bridge" && ep.staged.hlUsd === 0 ? withdrawal.usd + HL_WITHDRAW_RESERVE_USD : 0;
    const free = ep.goal.kind === "local" ? (preOf(snap).freeMargin ?? 0) : snap.policy.freeMargin;
    return Math.max(0, free - keep);
  }

  // ── The ladder ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Take a rung past L0: journal it (a recovery entry, and the re-plan it brings) and return undefined for the group
   * to continue on the new plan, or the tick's result (L5, an abort).
   */
  private climb(ep: EpisodeState, index: number | undefined, rung: Rung): TickResult | undefined {
    const snap = this.snap!;
    const hlUp = !snap.down.hl;
    const baseUp = !snap.down.base;
    switch (rung.level) {
      case "L0":
        return undefined;
      case "L1": {
        if (ep.l1 >= this.d.engine.maxReplans) {
          // A leg below emergency with no working path while both venues respond: L4.
          if (ep.plan.kind === "emergency" && hlUp && baseUp && ep.goal.kind !== "flat") return this.climb(ep, index, { level: "L4", reason: `the emergency has no working path after ${ep.l1} re-plans: ${rung.reason}` });
          return ep.open.length > 0 ? this.halt(ep.id, `out of re-plans: ${rung.reason}`) : this.abortResult(ep, `out of re-plans (${ep.l1}): ${rung.reason}`);
        }
        this.recovery(ep, { level: "L1", reason: rung.reason, ...(index !== undefined && { step: index }) });
        return this.planRung(this.log.load(ep.id), rung.reason);
      }
      case "L2": {
        // Hedged within tolerance after all: nothing to restore, the plan is re-made instead.
        if (!unhedged(snap.policy, this.d.policy.maxNetDeltaRatio)) return this.climb(ep, index, { level: "L1", reason: `${rung.reason} (still hedged)` });
        if (!l2Left(ep)) return this.halt(ep.id, `the hedge cannot be restored: ${rung.reason}`);
        const h = hedgeSteps(snap.policy, this.d.targets, rung.failed, hlUp, baseUp);
        if ("halt" in h) return this.halt(ep.id, `${rung.reason}; ${h.halt}`);
        // The rest of the episode is dropped: L2's steps are its plan from here (fold), timed from when the hedge broke.
        this.recovery(ep, { level: "L2", reason: rung.reason, ...(index !== undefined && { step: index }), steps: h.steps });
        return undefined;
      }
      case "L3": {
        // The goal switch and its plan are two entries: a process that stops between them plans the goal on resume.
        this.recovery(ep, { level: "L3", reason: rung.reason, ...(index !== undefined && { step: index }), goal: { kind: "local" } });
        return this.planRung(this.log.load(ep.id), `L3: ${rung.reason}`);
      }
      case "L4": {
        if (!hlUp || !baseUp) return this.halt(ep.id, `flat needs both venues (${snap.down.base ?? snap.down.hl}): the long is kept, hedged as it is; ${rung.reason}`);
        this.recovery(ep, { level: "L4", reason: rung.reason, ...(index !== undefined && { step: index }), goal: { kind: "flat" } });
        return this.planRung(this.log.load(ep.id), `L4: ${rung.reason}`);
      }
      case "L5":
        return this.halt(ep.id, rung.reason);
    }
  }

  /**
   * The plan of the rung `ep.unplanned` names (L1, L3, L4), journaled just before: L1 the goal's again (an emergency
   * first, but under goal flat with both venues up: the flat closes the endangered leg itself), L3 local's, L4 the flat,
   * journaled `replanned` (`why`). The hedge first: when this episode's own steps have the hedge off (an L1 or L3 that is
   * no emergency: hedgeFirst), L2's hedge-restoring steps are journaled instead, right after the rung, and run as the
   * plan; fold keeps `unplanned`, and the group plans the rung once they are done, on the reading after them (runGroup).
   * Returns the tick's result when the episode halts or ends (no plan for an L1: an image is not re-planned).
   */
  private planRung(ep: EpisodeState, why: string): TickResult | undefined {
    const level = ep.unplanned!;
    // The hedge first (never beside an emergency, which hedgeFirst leaves to L1's plan: it acts on both legs itself).
    const first = level !== "L4" ? this.hedgeFirst(ep) : undefined;
    if (first) {
      this.recovery(ep, { level: "L2", reason: first.reason, steps: first.steps });
      return undefined;
    }
    const snap = this.snap!;
    const c = this.goalContext(snap);
    let plan: EpisodePlan | undefined;
    try {
      if (level === "L4") plan = planFlat(c);
      else if (level === "L3") plan = planLocal(c, ep.staged);
      else {
        const emergency = this.emergencyPlan(snap);
        plan = emergency && !(ep.goal.kind === "flat" && this.bothUp(snap)) ? emergency : this.planFor(ep.goal, c, ep.staged, { replan: true });
      }
    } catch (err) {
      return this.halt(ep.id, `cannot re-plan (${level}): ${errorLine(err)}`);
    }
    if (!plan) return ep.open.length > 0 ? this.halt(ep.id, why) : this.abortResult(ep, `${ep.goal.kind} cannot be re-planned: ${why}`);
    this.replan(ep, plan, why);
    return undefined;
  }

  /**
   * The hedge first (the group order's one exception in recovery, see the header): L2's hedge-restoring steps to run
   * before the plan of a rung that re-plans (L1, L3), while this episode's own steps have the hedge off (hedgeOffSince)
   * and the reading shows it off. They act on the venue that responds fastest without the one whose step just failed
   * (hedgeSteps "other": Hyperliquid while it is up and did not fail, else Base; the failed venue only when the other
   * cannot act), so the restore never waits for the rung's own Base steps (L3 local's repay, two transactions). None for
   * a plan that restores the hedge itself (restoresHedge), under goal flat, past L2's count, or beside an emergency (it
   * acts on both legs itself, and pre-empts).
   */
  private hedgeFirst(ep: EpisodeState): { steps: Step[]; reason: string } | undefined {
    const snap = this.snap!;
    if (restoresHedge(ep.plan.kind) || ep.goal.kind === "flat" || !unhedged(snap.policy, this.d.policy.maxNetDeltaRatio)) return undefined;
    if (!l2Left(ep)) return undefined;
    const since = this.hedgeOffSince(ep);
    if (since === undefined) return undefined;
    try {
      if (this.emergencyPlan(snap)) return undefined;
    } catch {
      return undefined;
    }
    const steps = this.restoreSteps(this.failedVenue(ep));
    if (!steps) return undefined;
    const off = Math.round((this.d.now() - since) / 1000);
    return { steps, reason: `the hedge first, before ${ep.unplanned}'s plan: off ${off} s by this episode's steps (net delta ${this.netDeltaUsd(snap).toFixed(2)} USD)` };
  }

  /**
   * The hedge first's steps from this reading (hedgeSteps "other"): on Hyperliquid while it is up and is not the venue
   * whose step just failed (`failed`), else on Base; the venue that failed only when the other cannot act. Undefined
   * when neither can restore it.
   */
  private restoreSteps(failed: "base" | "hl" | undefined): Step[] | undefined {
    const snap = this.snap!;
    const hlUp = !snap.down.hl;
    const baseUp = !snap.down.base;
    let h = hedgeSteps(snap.policy, this.d.targets, "other", hlUp && failed !== "hl", baseUp && failed !== "base");
    if ("halt" in h && failed) h = hedgeSteps(snap.policy, this.d.targets, "other", hlUp, baseUp);
    return "steps" in h ? h.steps : undefined;
  }

  /** The venue of the step whose failure took the rung `ep.unplanned` names (its recovery entry's step, failed and not done), or undefined (a divergence). */
  private failedVenue(ep: EpisodeState): "base" | "hl" | undefined {
    const r = ep.recoveries.findLast((x) => x.level === ep.unplanned);
    const st = r?.step !== undefined ? ep.steps.find((s) => s.index === r.step) : undefined;
    if (!st || st.failed.length === 0 || st.done) return undefined;
    const step = st.intents.at(-1)?.target ?? ep.plan.steps[r!.step! - ep.planBase];
    return step ? venueOf(step) : undefined;
  }

  private recovery(ep: EpisodeState, data: { level: RecoveryLevel; reason: string; step?: number; goal?: Goal; steps?: Step[] }): void {
    this.log.append(ep.id, "recovery", data);
    this.reached(data.level);
    void this.alert(rungIndex(data.level) >= 4 ? "critical" : "warn", `episode ${ep.id}: ${data.level}: ${data.reason}`);
  }

  /**
   * A new plan for the episode, journaled `replanned` (maxReplans bounds the L1 recoveries, not these), with what stays
   * staged: an emergency spends what was staged (it is planned on the reading with nothing staged); goal local keeps it
   * (it unstages it); any other plan keeps only what a transfer it still makes was staged for.
   */
  private replan(ep: EpisodeState, plan: EpisodePlan, reason: string): EpisodeState {
    const sends = (direction: "toHyperCore" | "fromHyperCore") => plan.steps.some((s) => s.kind === "bridge" && s.direction === direction);
    const staged = plan.kind === "emergency" ? NO_STAGED : ep.goal.kind === "local" ? ep.staged : { chainUsd: sends("toHyperCore") ? ep.staged.chainUsd : 0, hlUsd: sends("fromHyperCore") ? ep.staged.hlUsd : 0 };
    this.log.append(ep.id, "replanned", { plan, fingerprint: fingerprint(plan), count: ep.replans + 1, reason, staged });
    telemetry(this.d.log, "plan", () => ({ phase: "replanned", kind: plan.kind, ...(plan.cause && { cause: plan.cause }), ...(plan.cashSource && { cashSource: plan.cashSource }), ...(plan.growthOrder && { growthOrder: plan.growthOrder }), ...(plan.bridgeSuppression && { bridgeSuppression: plan.bridgeSuppression }), stepCount: plan.steps.length, configHash: this.d.configHash }), { episode: ep.id });
    if (!sameStaged(staged, this.snap!.staged)) this.snap = withStaged(this.snap!, staged);
    return this.log.load(ep.id);
  }

  private reached(level: RecoveryLevel): void {
    if (this.level === undefined || rungIndex(level) > rungIndex(this.level)) this.level = level;
    this.d.faults.reached(level);
  }

  // ── Ends ────────────────────────────────────────────────────────────────────────────────────────────────────────

  /** L5: the episode stays open, resume keeps settling its keys; it ends `aborted` once none is open. */
  private halt(id: string, reason: string): TickResult {
    this.markHalted(id, reason);
    return this.finish("halted", id, reason);
  }

  /** Journal L5 (once per reason) and alert with the exact `lfa resolve` commands. */
  private markHalted(id: string, reason: string): EpisodeState {
    const now = this.log.load(id);
    if (now.halted?.reason !== reason) this.log.append(id, "halted", { reason, resolve: resolveCommands(now.open) });
    this.reached("L5");
    void this.alert("critical", `episode ${id} halted: ${reason}${now.open.length > 0 ? `; settle with: ${resolveCommands(now.open).join(" | ")}` : ""}`);
    return this.log.load(id);
  }

  /**
   * The plan is done: `completed`, unless it was a rewind (L2, L3 or L4 took over from the goal, which was not
   * reached; not an L1's hedge first, after which the goal was re-planned: episode.ts `rewind`): then `aborted`
   * (`aborted:drill` when a drill caused it), so a goal that keeps failing trips the breaker.
   */
  private canFollowBaseFlat(ep: EpisodeState, snap: EngineSnapshot, fallback?: { readback: BaseFlatReadback; planBase: number }): boolean {
    if (!fallback || fallback.planBase !== ep.planBase || fallback.readback.episode !== ep.id || this.stale !== undefined || snap.down.base === undefined || snap.down.hl !== undefined) return false;
    const p = snap.balances?.lendingPosition, wallet = snap.policy.walletCollateral;
    if (!p || ![p.collateral, p.debt, p.borrowShares].every(x => typeof x === "bigint" && x >= 0n) || typeof wallet !== "number" || !Number.isFinite(wallet) || wallet < 0) return false;
    const elapsed = this.d.now() - fallback.readback.startedAt, mono = process.hrtime.bigint() - fallback.readback.startedMonotonicNs;
    const limit = this.d.engine.maxUnhedgedSeconds * 1000;
    return elapsed >= 0 && elapsed <= limit && mono >= 0n && mono <= BigInt(limit) * 1000000n && !ep.open.some(x => x.key.kind === "baseTx");
  }

  private baseFlatState(snap: EngineSnapshot): "flat" | "residue" | "unproved" {
    const p = snap.balances?.lendingPosition, wallet = snap.policy.walletCollateral;
    if (!p || this.stale !== undefined || snap.down.base !== undefined || typeof wallet !== "number" || !Number.isFinite(wallet) || wallet < 0 ||
      ![p.collateral, p.debt, p.borrowShares].every(x => typeof x === "bigint" && x >= 0n)) return "unproved";
    return p.collateral === 0n && p.debt === 0n && p.borrowShares === 0n && wallet === 0 ? "flat" : "residue";
  }

  private complete(ep: EpisodeState): TickResult {
    // An end is valid only with no key open (an older step's key still settling, e.g. under an emergency's re-plan).
    if (ep.open.length > 0) return this.finish("waiting", ep.id, `the plan is done; ${ep.open.length} key(s) still settling before the episode ends`);
    const rewind = ep.rewind;
    if (rewind) return this.abortResult(ep, `rewound (${rewind.level}): ${rewind.reason}`);
    this.log.end(ep.id, "completed", { costUsd: ep.costUsd });
    return this.finish("ended", ep.id, `completed: ${ep.plan.reason}`, "completed");
  }

  /**
   * Ends the episode `aborted`, or `aborted:drill` when the failure that ended it hit an armed fault (episode.ts
   * endingFault: the one whose rung started its rewind, else its last failed attempt): a drill recovered at L0 and a
   * real failure after it count for the breakers; an attempt after the drill's rewind began (retried at L0) does not
   * make it real. `next` hands over to that goal.
   */
  private abort(ep: EpisodeState, reason: string, next?: Goal): EpisodeEnd {
    const point = endingFault(ep);
    if (point && !next) {
      this.log.end(ep.id, "aborted:drill", { reason, costUsd: ep.costUsd, point });
      return "aborted:drill";
    }
    this.log.end(ep.id, "aborted", { reason, costUsd: ep.costUsd, ...(next && { next }) });
    void this.alert("warn", `episode ${ep.id} aborted: ${reason}`);
    return "aborted";
  }

  private abortResult(ep: EpisodeState, reason: string): TickResult {
    return this.finish("ended", ep.id, reason, this.abort(ep, reason));
  }

  // ── Guards ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** An invariant is at stake: an emergency, a leg below its emergency distance, or the hedge off. */
  private invariant(emergency: EpisodePlan | undefined): boolean {
    return emergency !== undefined || this.endangered() || unhedged(this.snap!.policy, this.d.policy.maxNetDeltaRatio);
  }

  /**
   * Why work that is not an invariant halts: a venue that cannot be read (`unread`: a later tick may read it), or a
   * transfer marked CHECK MANUALLY.
   */
  private venueHalt(snap: EngineSnapshot): { why: string; unread: boolean } | undefined {
    const down = snap.down.base ?? snap.down.hl;
    if (down) return { why: `${snap.down.base ? "Base" : "Hyperliquid"} cannot be read (${down}): only an emergency acts`, unread: true };
    const manual = snap.inFlight.find((t) => t.note?.includes(MANUAL));
    return manual && { why: `transfer ${manual.id}: ${manual.note}`, unread: false };
  }

  /**
   * The breakers over the last 24 h of episodes, for work toward `goal`. Never for a flat: it only reduces exposure, so
   * neither the aborted count nor the cost breakers keep an operator's close or flatten (or an L4) from exiting.
   */
  private breaker(goal: Goal): string | undefined {
    if (goal.kind === "flat") return undefined;
    const why = breaker(inWindow(this.log.newestFirst(), this.d.now()), this.d.engine, this.d.now());
    if (why) this.once("breaker", "critical", `breaker: ${why}; only emergencies and the hedge restore act (no flatten)`);
    else this.alerted.delete("breaker");
    return why;
  }

  /** A separate scoped backoff. It never changes the old breakers, keys, retry budgets or invariant plans. */
  private failureBackoff(plan: EpisodePlan, ep?: EpisodeState): string | undefined {
    if (restoresHedge(plan.kind) || this.d.journal.actions(FAILURE_CONTROL_KIND).length === 0) return;
    try {
      const planSeq = ep && this.d.journal.action(ep.id)?.steps.findLast(e => e.step === "planned" || e.step === "replanned")?.seq;
      return failureWait(this.d.journal, this.d.config.strategy.market, plan, this.d.now(), ep?.id, planSeq);
    }
    catch { return "cannot verify deterministic failure controls; normal work stopped"; }
  }

  /**
   * Principle 8: the plan an episode ended with came back unchanged: wait, doubling per repeat, up to `backoff.max`
   * (an emergency never waits; a hedge restore on HEDGE_BACKOFF_MS).
   */
  private noProgress(plan: EpisodePlan, backoff: { first: number; max: number } = NO_PROGRESS_BACKOFF_MS): string | undefined {
    if (plan.kind === "emergency") return undefined;
    const fp = fingerprint(plan);
    const { streak, lastEnd } = sameStreak(this.log.newestFirst(), fp);
    if (streak === 0) return undefined;
    const until = lastEnd + Math.min(backoff.first * 2 ** (streak - 1), backoff.max);
    if (this.d.now() >= until) return undefined;
    const why = `no progress: the same plan as the last ${streak} episode(s) (${plan.reason}); backing off until ${new Date(until).toISOString()}`;
    this.once(`no-progress:${fp}`, "warn", why);
    return why;
  }

  /** Non-urgent Base steps wait while the base fee is over engine.gasCapGwei (emergencies are never capped). */
  private gasCapped(steps: Step[]): string | undefined {
    const snap = this.snap!;
    if (!steps.some((s) => STEP_VENUE[s.kind] === "base") || snap.baseFeeGwei <= this.d.engine.gasCapGwei) {
      this.alerted.delete("gas");
      return undefined;
    }
    const why = `base fee ${snap.baseFeeGwei} gwei over engine.gasCapGwei (${this.d.engine.gasCapGwei}): non-urgent Base steps wait`;
    this.once("gas", "warn", why);
    return why;
  }

  // ── The step's context ──────────────────────────────────────────────────────────────────────────────────────────

  /** Whether the episode's steps act urgently now: an emergency or a hedge restore, or anything run while a leg is below emergency (a flat closing it). */
  private urgent(ep: EpisodeState): boolean {
    return urgentPlan(ep.plan.kind) || this.endangered();
  }

  /**
   * The ActionContext of one attempt. record() journals `step:<i>:intent` (fsynced, principle 1) with the key's
   * expected post-state and the staged balances once it applies, in the same Journal the nonce allocator reads;
   * settled() journals the outcome against the step's open intent of that key; fault() journals a drill's firing
   * before it is applied. `credit`: what our transfers not final yet may credit (arrivals.ts creditInFlight), from the
   * journal as it is now, so a transfer this group sent a step ago counts: its credit may land on the venue between
   * the reading `pre` came from and the action's compare-and-set (the live L5 run of 2026-10-19: CCTP fast landed on
   * Hyperliquid between resizeShort's read-back and addMargin's compare-and-set, which found it stale, and the image,
   * which cannot be re-planned, aborted). `hlAt`: when `pre`'s Hyperliquid reading was taken, for the funding settled
   * at :00 since (ActionContext.hlAt).
   */
  private ctx(ep: EpisodeState, index: number, step: Step, attempt: number, pre: LegState, slippageBps?: number, hlAt?: number): ActionContext {
    const id = ep.id;
    const fresh = this.snap && !this.stale && this.navReadWindow && navReadQualification(this.snap, { ...this.navReadWindow, observedAtMs: diagnosticClock(() => this.d.now()) }) === undefined;
    const borrowShares = fresh ? navBorrowShares(this.snap!, this.market.collateral.decimals, this.market.loan.decimals) : undefined;
    const candidate = fresh ? { base: this.snap!.down.base === undefined, hl: this.snap!.down.hl === undefined, prices: { ...this.snap!.prices },
      ...(this.snap!.down.base === undefined && Number.isFinite(this.snap!.policy.walletCollateral) && this.snap!.policy.walletCollateral! >= 0 && { walletCollateral: this.snap!.policy.walletCollateral }),
      ...(borrowShares !== undefined && { borrowShares }) } : undefined;
    const parsed = EPISODE_DATA.intent.shape.preRead.safeParse(candidate);
    const preRead = parsed.success ? parsed.data : undefined;
    return {
      episode: id,
      step: index,
      attempt,
      pre,
      credit: creditInFlight(this.d.journal),
      ...(hlAt !== undefined && { hlAt }),
      urgent: this.urgent(ep),
      ...(slippageBps !== undefined && { slippageBps }),
      record: (key) => {
        const now = this.log.load(id);
        const s = now.steps.find((x) => x.index === index);
        if (!mayRecord(s, key)) throw new Error(`step ${index} of ${id} has an open key: ${keyId(s!.intents[openIntents(s)[0]!]!.key)}`);
        this.log.append(id, "intent", { target: step, attempt, pre, ...(preRead && { preRead }), expectedPost: expectedPost(key, pre, this.market), key, staged: stagedAfter(key, now, index, step, this.market) }, index);
      },
      settled: (key, s) => {
        const now = this.log.load(id);
        const rec = now.steps.find((x) => x.index === index);
        const intent = openIntents(rec).find((i) => keyId(rec!.intents[i]!.key) === keyId(key));
        if (intent === undefined) throw new Error(`step ${index} of ${id}: a settlement for ${keyId(key)}, which has no open intent`);
        this.log.append(id, "settled", { intent, by: "engine", ...s }, index);
        if (s.status === "applied" && s.block !== undefined) this.minBlock = Math.max(this.minBlock ?? 0, s.block);
      },
      fault: (point) => this.fault(id, index, attempt, point),
    };
  }

  private fault(id: string, index: number, attempt: number, point: FaultPoint) {
    const kind = this.d.faults.at(point);
    if (kind) this.log.append(id, "fault", { attempt, point, kind }, index);
    return kind;
  }

  /** The next attempt number of a step: one past every attempt it journaled (a new cloid, never a reused one). */
  private nextAttempt(ep: EpisodeState, index: number): number {
    const s = ep.steps.find((x) => x.index === index);
    if (!s) return 0;
    return Math.max(-1, ...s.intents.map((x) => x.attempt), ...s.failed.map((x) => x.attempt), ...s.faults.map((x) => x.attempt)) + 1;
  }

  /**
   * The step's last key applied (a cancel aside), and what it left (appliedPost: its expectedPost, an order's by what
   * filled, `filled` as its settlement journaled it), which the venue must show next.
   */
  private lastApplied(ep: EpisodeState, index: number): { intent: StepIntent; post: LegState; filled?: number } | undefined {
    const s = ep.steps.find((x) => x.index === index);
    const applied = (s?.settled ?? []).flatMap((x) => {
      const i = x.status === "applied" ? s!.intents[x.intent]! : undefined;
      if (!i || (i.key.kind === "baseTx" && i.key.cancelOf)) return [];
      const filled = x.status === "applied" ? x.filled : undefined;
      return [{ intent: i, post: appliedPost(i, { filled }), ...(filled !== undefined && { filled }) }];
    });
    return applied.at(-1);
  }

  /**
   * What the venues must show once step `index` is done: what its last applied key left (lastApplied); when that key's
   * result was partial (an order filled short, and its remainder needed nothing more: a remainder under Hyperliquid's
   * $10 minimum, hedged), the same fields as that partial result observed them.
   */
  private stepExpect(ep: EpisodeState, index: number): LegState {
    const applied = this.lastApplied(ep, index);
    if (!applied) return {};
    const partial = ep.steps.find((x) => x.index === index)!.failed.findLast((f) => f.class === "partial" && f.attempt === applied.intent.attempt && f.observed);
    if (!partial) return applied.post;
    return defined(Object.fromEntries(Object.keys(applied.post).map((k) => [k, partial.observed![k as keyof LegState]])) as LegState);
  }

  private async reread(id: string): Promise<EngineSnapshot | string> {
    return this.read(this.log.load(id));
  }

  // ── Results and alerts ──────────────────────────────────────────────────────────────────────────────────────────

  private netDeltaUsd(snap: EngineSnapshot): number {
    const s = snap.policy;
    return Math.abs((s.collateral + (s.walletCollateral ?? 0)) * s.ratio - s.short) * s.mark;
  }

  /**
   * The tick's result. isSafe on this tick's reading, unsafe as well where that reading cannot vouch for a venue: one
   * that could not be read (its fields are the last good reading, or what our last step there left: withConfirmed), or
   * a read after a step that failed.
   */
  private finish(status: Status, id: string | undefined, reason: string, end?: EpisodeEnd): TickResult {
    const open = this.log.openIds().flatMap((x) => this.log.load(x).open);
    const snap = this.snap;
    const leg = (venue: "base" | "hl") => (this.confirmed[venue] && Object.keys(this.confirmed[venue]).length > 0 ? "as our last step there left it, not read back" : "the last good reading");
    const unseen = snap
      ? [
          ...(snap.down.base ? [`Base cannot be read (${snap.down.base}): its leg is ${leg("base")}`] : []),
          ...(snap.down.hl ? [`Hyperliquid cannot be read (${snap.down.hl}): its leg is ${leg("hl")}`] : []),
          ...(this.stale ? [this.stale] : []),
        ]
      : [];
    const safe: SafeVerdict = snap ? isSafe(snap.policy, this.d.targets, this.d.policy.maxNetDeltaRatio, open, unseen) : { safe: false, netDeltaUsd: 0, toleranceUsd: 0, reasons: ["no reading of the venues"] };
    return { status, ...(id && { episode: id }), ...(end && { end }), ...(this.level && { recovery: this.level }), safe, open, reason };
  }

  /**
   * L5 with no episode of this config to halt (`settling`: one of another config whose keys settle); alerted once per
   * reason. `unread`: only because a venue cannot be read (TickResult.unread).
   */
  private haltWithout(reason: string, settling?: EpisodeState, unread = false): TickResult {
    this.once("halt", "critical", reason);
    const r = this.finish("halted", settling?.id, reason);
    return unread ? { ...r, unread: true } : r;
  }

  /** The alerts a reading raises: low ETH (for an urgent send at a spiking base fee too), a transfer slow to arrive. */
  private alertOn(snap: EngineSnapshot): void {
    const urgentEth = (URGENT_STEP_GAS * EXECUTION.baseFeeMultiple.urgent * URGENT_SPIKE * snap.baseFeeGwei) / 1e9;
    const need = Math.max(this.d.engine.lowEthAlert, urgentEth);
    if (snap.balances.walletEth < need) this.once("low-eth", "warn", `low ETH for gas on the chain: ${snap.balances.walletEth} (alert under ${need}: engine.lowEthAlert, or an urgent send of the largest step at ${URGENT_SPIKE}× today's base fee)`);
    else this.alerted.delete("low-eth");
    // A slow transfer is waited for (only emergencies act meanwhile, and it never escalates to a flatten): an alert.
    for (const t of snap.inFlight) {
      if (this.d.now() - Date.parse(t.startedAt) > BRIDGE_SLOW_MS) this.once(`slow:${t.id}`, "warn", `transfer ${t.id} (${t.direction}) still ${t.status} after ${BRIDGE_SLOW_MS / 60_000} min${t.note ? `: ${t.note}` : ""}`);
    }
  }

  private once(key: string, severity: "info" | "warn" | "critical", text: string): void {
    if (this.alerted.get(key) === text) return;
    this.alerted.set(key, text);
    void this.alert(severity, text);
  }

  /** Alerts never stop the engine. */
  private async alert(severity: "info" | "warn" | "critical", text: string): Promise<void> {
    try {
      await this.d.alerter.send(severity, text);
    } catch (err) {
      this.d.log.warn("engine.alert", { error: errorLine(err) });
    }
  }
}

/**
 * Where a step runs in its group (see the header): a perp emergency's free-margin addMargin (its first step) 0; Base
 * steps 1; the bridge send to Hyperliquid (a Base burn) 2; Hyperliquid steps 3; a withdrawal from Hyperliquid 4 (it
 * sends what the Hyperliquid steps before it freed). Ties keep the plan's order.
 */
/** Only new cash-releasing plans encode this adjacent pair. Old journaled bridge-first plans retain their order. */
function buybackBeforeBridge(plan: EpisodePlan, pos: number): boolean {
  const shrink = plan.steps[pos - 1];
  const next = plan.steps[pos + 1];
  const bridge = next?.kind === "addMargin" ? plan.steps[pos + 2] : next;
  return plan.kind === "recentre" && plan.steps[pos]?.kind === "resizeShort" &&
    shrink?.kind === "resizeLong" && (shrink.keep ?? 0) > 0 && bridge?.kind === "bridge" && bridge.direction === "toHyperCore";
}

function groupRank(plan: EpisodePlan, step: Step, pos: number): number {
  if (plan.kind === "emergency" && pos === 0 && step.kind === "addMargin") return 0;
  if (buybackBeforeBridge(plan, pos) || (step.kind === "addMargin" && buybackBeforeBridge(plan, pos - 1))) return 2;
  if (step.kind === "bridge") return step.direction === "toHyperCore" ? 2 : 4;
  return STEP_VENUE[step.kind] === "base" ? 1 : 3;
}

/**
 * How long a key whose settling fails in transport stays pending (settled again next tick) before its outcome counts
 * as unknown: until what its venue may still do with it is over. A Base tx: its cancel's own deadline past its own; an
 * HL key: its give-up horizon (hl-keys.ts); a transfer: its status read failing is pending anyway (it moves on its own).
 */
function settleHorizon(k: ActionKey): number {
  switch (k.kind) {
    case "baseTx":
      return k.deadline + EXECUTION.baseDeadlineMs.normal;
    case "hlOrder":
      return hlGiveUpAt(k.expiresAfter);
    case "hlMargin":
    case "hlLeverage":
      return hlGiveUpAt(k.signed.expiresAfter);
    case "bridge":
      return Infinity;
  }
}

const configChanged = (from: string, to: string) => `the config changed under the episode (${from.slice(0, 12)}… → ${to.slice(0, 12)}…)`;

/** Anything an action throws, as a failure class: an ActionError as is; anything else (a drill's throw, a bug) as transient. */
function asActionError(err: unknown): ActionError {
  rethrowSubmissionDenial(err);
  return err instanceof ActionError ? err : new ActionError("transient", `unexpected: ${errorLine(err)}`, { cause: err });
}

const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** What Hyperliquid must show of an HL step: its short, rawMargin and setting (free USDC moves with transfers). */
const hlFields = (l: LegState): LegState | undefined => {
  const out = defined({ short: l.short, rawMargin: l.rawMargin, perpLeverage: l.perpLeverage });
  return Object.keys(out).length > 0 ? out : undefined;
};
