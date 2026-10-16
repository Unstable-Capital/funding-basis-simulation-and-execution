/**
 * The engine (SERVICE-PLAN decision 5): one engine performs every action that changes a venue, so start, rebalance,
 * close, flatten and recovery share the journal, the ladder and the tests. `tick(goal)`:
 *
 * 1. resume(): every open key is settled through Actions.settle; an open episode continues only under its journaled
 *    config hash (otherwise, once its keys are settled, it is aborted to `local`; until then only an emergency acts, as
 *    its own episode); a halted episode with no key open ends `aborted`. Our transfers in flight are polled (an
 *    arrival is what `run` plans next).
 * 2. readFresh(): Base pinned at our last receipt's block, Hyperliquid polled until it shows our last action.
 * 3. Invariants pre-empt the goal: an emergency first (never blocked by a transfer in flight, a breaker or the gas
 *    cap), then the hedge (L2 for a gap of another cause).
 * 4. The open episode continues, or the goal is planned (goals.ts) as a new episode.
 * 5. One group runs (runGroup); the hedge is checked after it.
 *
 * How a plan is grouped and ordered. A plan (the policy's, or a goal's) is a list of steps; each tick runs the steps
 * not done yet as one group, in this order (groupRank), ties in plan order:
 *   1. Base (lending) steps: repay, resizeLong, borrow. They go first because Base is the slower, less reliable venue,
 *      and each is confirmed (TxLane's receipt, then a reading pinned at its block, checked against the step's
 *      expected post-state) before the next step starts, so nothing that depends on it acts on a guess.
 *   2. The bridge send to Hyperliquid (the burn on Base). Its quote passed its fee cap before the borrow that stages it
 *      (principle 6).
 *   3. Hyperliquid steps: removeMargin, resizeShort, addMargin. The policy sizes them from the USDC already on
 *      Hyperliquid; what needs the bridged USDC is the arrival plan (planArrival), planned by a later tick once the
 *      transfer has landed. A group never waits inside for an arrival.
 *   4. A withdrawal from Hyperliquid, after the Hyperliquid steps that free its USDC.
 *   The exceptions: a perp emergency's free-margin addMargin (its first step; it depends on nothing) goes first; a
 *   hedge restore (L2, or the policy's hedge plan) may act on Hyperliquid alone; an emergency acts on the venue that
 *   responds while the other is down (blocked()). A start that must bridge sends the transfer alone and opens both
 *   legs on its arrival, so no leg waits unhedged for a transfer.
 *
 * How a re-plan happens (the ladder, recover.ts nextRung, taken by climb()):
 *   - A failed attempt is journaled `failed` with its class. transient, refused and reverted retry the same step (L0:
 *     a new attempt number, a fresh reading and quote) after 2, 5 and 15 s, at most engine.maxRetries times; a
 *     partial short fill retries its remainder as often. unknown never retries: L5 (principle 2).
 *   - Out of retries, or infeasible: the bridge, or a removeMargin staging a withdrawal → L3 (goal local); the short →
 *     L2 (the other leg follows it back; never the venue that just failed); a start's short → L4 (flat); a flat's step
 *     → L5 (its buy-back gets one attempt per slippage first); anything else → L1. A stale or diverged result (the
 *     venue moved under the step, nothing was done) → L1, but L3 for the bridge or a withdrawal's staging.
 *   - L1 re-plans the episode's goal from a fresh reading: journaled `recovery` (L1) then `replanned`; the new plan's
 *     steps continue the episode's step indexes. At most engine.maxReplans L1 re-plans per episode; past that an
 *     emergency with both venues up escalates to L4, anything else ends `aborted` (or L5 while a key is open). The
 *     same happens when the previous step's expected post-state is not met (divergence) before the next step runs.
 *   - A new emergency re-plans any non-emergency episode at once (journaled `replanned`, not counted as an L1).
 *   - L2 replaces the rest of the episode with its hedge-restoring steps (at most twice, within
 *     engine.maxUnhedgedSeconds of the failure, else L5); L3 and L4 switch the goal to local or flat and re-plan.
 *   - An episode a rewind (L2, L3, L4) finished ends `aborted` (`aborted:drill` when a drill fired in it), so a goal
 *     that keeps failing trips the breakers (3 aborted in 24 h → L5, never a flatten).
 *
 * Principles 1-8, where they live: 1 intent before action: ctx().record (journaled and fsynced before the action
 * runs); 2 an unknown outcome halts (L5) and is never resent: nextRung, climb, continueEpisode; 3 call() derives each
 * amount from the fresh reading (less what the step's applied keys already did: expect.ts stepProgress), runGroup
 * checks the previous step's expected post-state, and each intent journals the staged USDC once it applies (expect.ts
 * stagedAfter); 4 read() passes minBlock and hlExpect; 5 groupRank (chain first, but an emergency's free-margin
 * step); 6 bridgeToQuote and preQuote before the staging step; 7 emergencies skip the transfer, breaker, gas and
 * back-off checks, run urgent, and act beside an episode of another config; 8 noProgress().
 */
import { formatUnits } from "viem";
import { HL_WITHDRAW_RESERVE_USD } from "../bridge/hypercore.ts";
import { BRIDGE_KIND, transferFromJournal } from "../bridge/types.ts";
import { errorLine } from "../chain/rpc.ts";
import type { MarketConfig } from "../config/schema.ts";
import { isKill } from "../exec/drill.ts";
import { preOf } from "../exec/snapshot.ts";
import type { Step } from "../rebalance/policy.ts";
import { distances } from "../rebalance/policy.ts";
import { EpisodeLog, fingerprint, keyId, mayRecord, NO_STAGED, openIntents, type EpisodeState } from "./episode.ts";
import { diverges, expectedPost, staging, stagedAfter, stepProgress } from "./expect.ts";
import { flatWithdrawal, planEmergency, planFlat, planHedge, planImage, planLocal, planRun, planStart, type GoalContext } from "./goals.ts";
import { hedgeSteps, nextRung, resolveCommands, rungIndex, type Rung } from "./recover.ts";
import { breaker, isSafe, netDelta } from "./safe.ts";
import {
  ActionError,
  configHash,
  EPISODE_KIND,
  EXECUTION,
  goalSchema,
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
  type LegState,
  type OpenAction,
  type PriceStamp,
  type RecoveryLevel,
  type SafeVerdict,
  type Settlement,
  type TickResult,
} from "./types.ts";

export const createEngine = ((deps: EngineDeps): Engine => new EpisodeEngine(deps)) satisfies CreateEngine;

/** Principle 8: a plan that comes back unchanged after an episode waits this long, doubled per repeat, up to `max`. */
export const NO_PROGRESS_BACKOFF_MS = { first: 60_000, max: 3_600_000 };
/** A transfer in flight longer than this is alerted on (CCTP standard takes 15–19 min, fast ~20 s). */
export const BRIDGE_SLOW_MS = 30 * 60_000;
/** Steps (attempts aside) one tick may run: every rung is bounded; this bounds a bug. */
const MAX_STEPS_PER_TICK = 64;
/** L2 at most twice per episode: the short, then (that venue having failed) the long. */
const MAX_L2 = 2;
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

type Outcome = { kind: "done"; expect: LegState; transferId?: string } | { kind: "failed"; rung: Rung };
type Status = TickResult["status"];

class EpisodeEngine implements Engine {
  private readonly log: EpisodeLog;
  private readonly market: MarketConfig;
  private readonly config: Record<string, unknown>;
  /** Base reads at or after our last receipt's block (principle 4). */
  private minBlock?: number;
  /** What Hyperliquid must show of our last action before a reading counts (principle 4). */
  private hlExpect?: LegState;
  /** Alerts of a lasting condition already sent, by condition. */
  private readonly alerted = new Map<string, string>();
  // This tick's reading, highest rung, and the settlements resume() found.
  private snap?: EngineSnapshot;
  private level?: RecoveryLevel;
  private readonly settlements = new Map<string, Settlement>();

  constructor(private readonly d: EngineDeps) {
    if (configHash(d.config) !== d.configHash) throw new Error("EngineDeps.configHash is not the hash of EngineDeps.config");
    this.log = new EpisodeLog(d.journal);
    this.market = d.config.markets[d.config.strategy.market]!;
    this.config = JSON.parse(JSON.stringify(d.config)) as Record<string, unknown>;
    // Our last receipt's block, so a restart never plans on a reading older than what it already did.
    for (const a of d.journal.actions(EPISODE_KIND)) {
      for (const e of a.steps) {
        const b = (e.data.prices as PriceStamp | undefined)?.block ?? (e.data.block as number | undefined);
        if (typeof b === "number" && b > (this.minBlock ?? -1)) this.minBlock = b;
      }
    }
  }

  async tick(input: Goal): Promise<TickResult> {
    const goal = goalSchema.parse(input);
    this.snap = undefined;
    this.level = undefined;
    this.settlements.clear();

    // 1. resume
    let ep: EpisodeState | undefined;
    try {
      ep = await this.resume();
    } catch (err) {
      if (isKill(err)) throw err;
      return this.stop("halted", undefined, `cannot resume: ${errorLine(err)}`);
    }
    // An episode runs only under its journaled config: under another one it is aborted to local once none of its keys
    // is open; until then only an emergency acts (as its own episode, under this config).
    let settling: EpisodeState | undefined;
    if (ep && ep.configHash !== this.d.configHash) {
      if (ep.open.length > 0) settling = ep;
      else this.abort(ep, configChanged(ep.configHash, this.d.configHash), { kind: "local" });
      ep = undefined;
    }
    if (ep?.halted && ep.open.length === 0) {
      this.abort(ep, `halted: ${ep.halted.reason}`);
      ep = undefined;
    }
    await this.pollTransfers();

    // 2. a fresh reading
    const read = await this.read(ep ?? settling);
    if (typeof read === "string") {
      if (ep) return this.halt(ep, read);
      return this.stop("halted", settling, read);
    }
    const snap = read;
    if (snap.balances.walletEth < this.d.engine.lowEthAlert) this.once("low-eth", "warn", `low ETH for gas on the chain: ${snap.balances.walletEth} (alert under ${this.d.engine.lowEthAlert})`);
    else this.alerted.delete("low-eth");
    // A slow transfer is waited for (only emergencies act meanwhile, and it never escalates to a flatten): an alert.
    for (const t of snap.inFlight) {
      if (this.d.now() - Date.parse(t.startedAt) > BRIDGE_SLOW_MS) this.once(`slow:${t.id}`, "warn", `transfer ${t.id} (${t.direction}) still ${t.status} after ${BRIDGE_SLOW_MS / 60_000} min${t.note ? `: ${t.note}` : ""}`);
    }

    // 3. invariants: an emergency first
    let emergency: EpisodePlan | undefined;
    try {
      emergency = planEmergency(this.goalContext(snap));
    } catch (err) {
      return ep ? this.halt(ep, `cannot plan on this reading: ${errorLine(err)}`) : this.stop("halted", undefined, `cannot plan on this reading: ${errorLine(err)}`);
    }
    if (settling) {
      if (!emergency) return this.finish("waiting", settling, `episode ${settling.id} runs under another config: its ${settling.open.length} key(s) settle before it is aborted to local; only an emergency acts meanwhile`);
      return this.newEpisode({ kind: "emergency-only" }, emergency, true);
    }
    // 4. continue the open episode, or plan the goal
    return ep ? this.continueEpisode(ep, emergency) : this.newEpisode(goal, emergency);
  }

  // ── 1. resume ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Settle every open key of every open episode; the latest open episode is the one that continues. */
  private async resume(): Promise<EpisodeState | undefined> {
    const ids = this.log.openIds();
    let current: EpisodeState | undefined;
    for (const id of ids) {
      let ep = this.log.load(id);
      for (const o of ep.open) this.settlements.set(keyId(o.key), await this.settleKey(ep, o));
      ep = this.log.load(id);
      // One episode continues: the latest. An older one (an emergency started beside an episode whose keys were still
      // settling under another config, or another process's) ends once nothing of it is open.
      if (current && current.open.length === 0) {
        if (current.configHash !== this.d.configHash) this.abort(current, configChanged(current.configHash, this.d.configHash), { kind: "local" });
        else this.abort(current, `superseded by ${id}`);
      }
      current = ep;
    }
    return current;
  }

  private async settleKey(ep: EpisodeState, o: OpenAction): Promise<Settlement> {
    const intent = ep.steps.find((s) => s.index === o.step)!.intents[o.intent]!;
    try {
      return await this.d.actions.settle(o, this.ctx(ep, o.step, intent.target, o.attempt, intent.pre));
    } catch (err) {
      if (isKill(err)) throw err;
      return { status: "unknown", note: errorLine(err) };
    }
  }

  /** The bridge intent that started each journaled transfer (by the transferId its settlement names). */
  private transferIntents(): Map<string, OpenAction> {
    const out = new Map<string, OpenAction>();
    for (const a of this.d.journal.actions(EPISODE_KIND)) {
      const intents = new Map<number, typeof a.steps>();
      for (const e of a.steps) {
        const m = /^step:(\d+):(intent|settled)$/.exec(e.step);
        if (!m) continue;
        const i = Number(m[1]);
        if (m[2] === "intent") intents.set(i, [...(intents.get(i) ?? []), e]);
        else if (typeof e.data.transferId === "string") {
          const intent = intents.get(i)?.[e.data.intent as number];
          if (intent) out.set(e.data.transferId, { episode: a.id, step: i, intent: e.data.intent as number, attempt: intent.data.attempt as number, key: intent.data.key as ActionKey, since: intent.at });
        }
      }
    }
    return out;
  }

  /** Advance our transfers in flight (the bridge's status() moves them on: arrival, CHECK MANUALLY). */
  private async pollTransfers(): Promise<void> {
    const open = this.d.journal.open(BRIDGE_KIND);
    if (open.length === 0) return;
    const intents = this.transferIntents();
    for (const a of open) {
      const o = intents.get(a.id);
      if (!o) continue;
      try {
        await this.d.actions.settle(o, POLL);
      } catch (err) {
        if (isKill(err)) throw err;
        this.d.log.warn("engine.transfer.poll", { id: a.id, error: errorLine(err) });
      }
    }
  }

  /** A transfer of ours that arrived after the last episode was planned: what `run` plans next (planArrival). */
  private pendingArrival(): { direction: "toHyperCore" | "fromHyperCore"; usd: number } | undefined {
    const planned = Math.max(0, ...this.d.journal.actions(EPISODE_KIND).map((a) => a.steps[0]!.seq));
    const ours = this.transferIntents();
    let found: { seq: number; direction: "toHyperCore" | "fromHyperCore"; usd: number } | undefined;
    for (const a of this.d.journal.actions(BRIDGE_KIND)) {
      if (a.step !== "arrived" || !ours.has(a.id)) continue;
      const seq = a.steps.at(-1)!.seq;
      if (seq <= planned || (found && found.seq > seq)) continue;
      const t = transferFromJournal(a);
      found = { seq, direction: t.direction, usd: Number(formatUnits(t.amount - t.fee, 6)) };
    }
    return found && { direction: found.direction, usd: found.usd };
  }

  // ── 2. reading ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** A fresh reading (principle 4), or why there is none. hlExpect is asked once: L5 handles what HL never shows. */
  private async read(ep?: EpisodeState): Promise<EngineSnapshot | string> {
    const hlExpect = this.hlExpect;
    this.hlExpect = undefined;
    try {
      this.snap = await this.d.readFresh({ ...(this.minBlock !== undefined && { minBlock: this.minBlock }), ...(hlExpect && { hlExpect }), staged: ep?.staged ?? NO_STAGED });
      return this.snap;
    } catch (err) {
      if (isKill(err)) throw err;
      return err instanceof ActionError && err.failure === "unknown" ? `outcome unknown: ${err.message}` : `cannot read the venues: ${errorLine(err)}`;
    }
  }

  private goalContext(snap: EngineSnapshot): GoalContext {
    return { config: this.d.config, targets: this.d.targets, policy: this.d.policy, snap };
  }

  // ── 4. continue or plan ─────────────────────────────────────────────────────────────────────────────────────────

  private async continueEpisode(ep: EpisodeState, emergency: EpisodePlan | undefined): Promise<TickResult> {
    const snap = this.snap!;
    // A new emergency pre-empts whatever the episode was doing: a re-plan, not a failure's rung (no recovery entry, not
    // counted against maxReplans, and it disarms no drill).
    if (emergency && ep.plan.kind !== "emergency") return this.runGroup(this.replan(ep, emergency, `a new emergency: ${emergency.reason}`));
    if (ep.open.length > 0) {
      const unknown = ep.open.find((o) => this.settlements.get(keyId(o.key))?.status === "unknown");
      if (unknown && !ep.halted) return this.halt(ep, `the outcome of ${unknown.episode}:${unknown.step}:${unknown.intent} is unknown: ${this.settlements.get(keyId(unknown.key))!.note}`);
      return this.finish(ep.halted ? "halted" : "waiting", ep, `${ep.open.length} key(s) still settling`);
    }
    if (ep.plan.kind === "emergency") return this.runGroup(ep);
    const down = snap.down.base ?? snap.down.hl;
    if (down) return this.halt(ep, `${snap.down.base ? "Base" : "Hyperliquid"} cannot be read (${down}): only an emergency acts`);
    const manual = snap.inFlight.find((t) => t.note?.includes(MANUAL));
    if (manual) return this.halt(ep, `transfer ${manual.id}: ${manual.note}`);
    if (ep.plan.kind !== "hedge") {
      const br = this.breaker();
      if (br) return this.halt(ep, `breaker: ${br}`);
      const capped = this.gasCapped(this.remaining(ep).map((x) => x.step));
      if (capped) return this.finish("waiting", ep, capped);
    }
    return this.runGroup(ep);
  }

  /** `onlyEmergency`: an emergency beside an open episode of another config (tick), which keeps any hand-over for later. */
  private async newEpisode(goal: Goal, emergency: EpisodePlan | undefined, onlyEmergency = false): Promise<TickResult> {
    const snap = this.snap!;
    const c = this.goalContext(snap);
    // An abort that named the next goal (local, after a config change) hands over to it, with what it left staged.
    const handover = onlyEmergency ? undefined : this.handover();
    const active = handover?.goal ?? goal;
    let plan: EpisodePlan;
    if (emergency && (active.kind !== "flat" || onlyEmergency)) plan = emergency;
    else {
      const down = snap.down.base ?? snap.down.hl;
      if (down) return this.stop("halted", undefined, `${snap.down.base ? "Base" : "Hyperliquid"} cannot be read (${down}): only an emergency acts`);
      const nd = netDelta(snap.policy, this.d.policy.maxNetDeltaRatio);
      if (active.kind !== "flat" && nd.netDeltaUsd > nd.toleranceUsd) {
        // The hedge pre-empts the goal (a gap of another cause: a liquidation, ADL, a crash): L2.
        const h = planHedge(c);
        if ("halt" in h) return this.stop("halted", undefined, h.halt);
        plan = h;
        this.level = "L2";
      } else {
        const manual = snap.inFlight.find((t) => t.note?.includes(MANUAL));
        if (manual) return this.stop("halted", undefined, `transfer ${manual.id}: ${manual.note}`);
        try {
          plan = this.planGoal(active, c, handover?.staged);
        } catch (err) {
          return this.stop("halted", undefined, `cannot plan ${active.kind}: ${errorLine(err)}`);
        }
        if (plan.steps.length === 0 && !handover) return this.finish(snap.inFlight.length > 0 ? "waiting" : "idle", undefined, plan.reason);
        if (plan.steps.length > 0) {
          const br = this.breaker();
          if (br) return this.stop("halted", undefined, `breaker: ${br}`);
          const wait = this.noProgress(plan);
          if (wait) return this.finish("waiting", undefined, wait);
          const capped = this.gasCapped(plan.steps);
          if (capped) return this.finish("waiting", undefined, capped);
        }
      }
    }
    const id = this.log.begin({ goal: active, fingerprint: fingerprint(plan), plan, config: this.config, configHash: this.d.configHash, staged: handover?.staged ?? NO_STAGED });
    await this.alert(plan.kind === "emergency" ? "critical" : "info", `${active.kind}: ${plan.kind}${plan.cause ? ` (${plan.cause})` : ""}: ${plan.reason}`);
    return this.runGroup(this.log.load(id));
  }

  /** The goal's plan now (goals.ts). */
  private planGoal(goal: Goal, c: GoalContext, staged = NO_STAGED): EpisodePlan {
    switch (goal.kind) {
      case "run": {
        const arrival = this.pendingArrival();
        const p = arrival ? planRun(c, arrival) : undefined;
        return p && p.steps.length > 0 ? p : planRun(c);
      }
      case "emergency-only":
        return { kind: "none", steps: [], reason: "emergency-only: no emergency" };
      case "start":
        return planStart(c, this.startRebalances());
      case "local":
        return planLocal(c, staged);
      case "flat":
        return planFlat(c, goal.consolidate);
      case "image": {
        if (this.imageDone(goal)) {
          const arrival = this.pendingArrival();
          const p = arrival && planRun(c, arrival);
          return p && p.steps.length > 0 ? p : { kind: "none", steps: [], reason: "image: done" };
        }
        return planImage(c, goal.image);
      }
    }
  }

  // ── 5. one group ────────────────────────────────────────────────────────────────────────────────────────────────

  /** The active plan's steps not done yet, in group order (groupRank). */
  private remaining(ep: EpisodeState): { index: number; step: Step }[] {
    const done = new Set(ep.steps.filter((s) => s.done).map((s) => s.index));
    return ep.plan.steps
      .map((step, pos) => ({ index: ep.planBase + pos, step, rank: groupRank(ep.plan, step, pos) }))
      .filter((x) => !done.has(x.index))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ index, step }) => ({ index, step }));
  }

  private async runGroup(start: EpisodeState): Promise<TickResult> {
    let ep = start;
    const quoted = new Set<number>();
    let expect: LegState | undefined;
    for (let n = 0; n < MAX_STEPS_PER_TICK; n++) {
      ep = this.log.load(ep.id);
      // L5 stops everything but an emergency (an emergency re-planned into a halted episode still runs).
      if (ep.halted && ep.plan.kind !== "emergency") return this.finish("halted", ep, ep.halted.reason);
      const snap = this.snap!;
      const order = this.remaining(ep);
      const urgent = ep.plan.kind === "emergency";
      // A venue that cannot be read: an emergency acts on the other one (as far as the other leg's safety allows);
      // anything else halts, hedged.
      const runnable = order.filter((x) => !this.blocked(x.step, snap, urgent));
      if (runnable.length < order.length && !urgent) return this.halt(ep, `a venue cannot be read (${snap.down.base ?? snap.down.hl}): only an emergency acts`);
      const next = runnable[0];
      if (!next) {
        if (order.length > 0) return this.finish("ran", ep, `the emergency ran what it could; the rest waits for ${snap.down.base ? "Base" : "Hyperliquid"} (${snap.down.base ?? snap.down.hl})`);
        // A halted episode ends aborted (next tick, once its keys are settled), never completed.
        if (ep.halted) return this.finish("halted", ep, ep.halted.reason);
        // An emergency ran beside a key still settling (principle 2): nothing else acts until it is known, the hedge
        // restore (L2) included; the next tick settles it.
        if (ep.open.length > 0) return this.finish("waiting", ep, `the group ran; ${ep.open.length} key(s) still settling: only an emergency acts until they are known`);
        // The group ran: the hedge is checked after every group.
        const nd = netDelta(snap.policy, this.d.policy.maxNetDeltaRatio);
        if (nd.netDeltaUsd > nd.toleranceUsd && ep.plan.kind !== "flat") {
          const r = this.climb(ep, undefined, { level: "L2", reason: `unhedged after the group (net delta ${nd.netDeltaUsd.toFixed(2)} USD)`, failed: "other" });
          if (r) return r;
          continue;
        }
        return this.complete(ep);
      }
      // Principle 3: the previous step's expected post-state, on the fresh reading, before the next acts.
      if (expect) {
        const off = diverges(expect, preOf(snap), snap.lot, 0.001 * snap.policy.short * snap.policy.mark);
        expect = undefined;
        if (off.length > 0) {
          const r = this.climb(ep, next.index, { level: "L1", reason: `diverged from the previous step's expected post-state: ${off.join(", ")}` });
          if (r) return r;
          continue;
        }
      }
      // Principle 6: the bridge is quoted before anything is staged for it.
      const bridge = this.bridgeToQuote(ep, next.index, next.step, quoted);
      if (bridge) {
        quoted.add(bridge.index);
        const rung = await this.preQuote(ep, bridge.index, bridge.step);
        if (rung) {
          const r = this.climb(ep, bridge.index, rung);
          if (r) return r;
          continue;
        }
      }
      const out = await this.runStep(ep, next.index, next.step);
      if (out.kind === "failed") {
        // The rung is taken on what the venues show now (a last partial fill moved the short; L2 sizes from it).
        if (out.rung.level !== "L5" && typeof (await this.reread(ep.id)) === "string") return this.halt(this.log.load(ep.id), `the venues cannot be read after ${next.step.kind} failed`);
        const r = this.climb(this.log.load(ep.id), next.index, out.rung);
        if (r) return r;
        continue;
      }
      expect = out.expect;
      if (out.transferId) {
        const t = this.d.journal.action(out.transferId);
        const note = t ? transferFromJournal(t).note : undefined;
        if (note?.includes(MANUAL)) return this.halt(this.log.load(ep.id), `transfer ${out.transferId}: ${note}`);
      }
      if (typeof (await this.reread(ep.id)) === "string") return this.halt(this.log.load(ep.id), "the venues cannot be read after the step");
    }
    return this.halt(this.log.load(ep.id), `more than ${MAX_STEPS_PER_TICK} steps in one tick`);
  }

  /**
   * Whether a step must wait for a venue that cannot be read. An emergency acts on the other venue, but never takes a
   * leg below the other while that one's venue cannot act unless the leg itself is below emergency.
   */
  private blocked(step: Step, snap: EngineSnapshot, urgent: boolean): boolean {
    const venue = step.kind === "bridge" ? (step.direction === "fromHyperCore" ? "hl" : "base") : (STEP_VENUE[step.kind] as "base" | "hl");
    if (snap.down[venue]) return true;
    if (!urgent) return false;
    const s = snap.policy;
    const d = distances(s, this.d.targets);
    if (step.kind === "resizeLong" && snap.down.hl && step.collateral * s.ratio < s.short) return !(d.lending < this.d.targets.lending.emergency);
    if (step.kind === "resizeShort" && snap.down.base && step.size < (s.collateral + (s.walletCollateral ?? 0)) * s.ratio) return !(d.perp < this.d.targets.perp.emergency);
    return false;
  }

  /** The bridge step to quote before `step` runs (principle 6): before its staging step, else before the bridge itself. */
  private bridgeToQuote(ep: EpisodeState, index: number, step: Step, quoted: Set<number>): { index: number; step: Extract<Step, { kind: "bridge" }> } | undefined {
    const pos = index - ep.planBase;
    const steps = ep.plan.steps;
    let at: number | undefined;
    if (staging(ep, index, step)) at = steps.findIndex((s, i) => i > pos && s.kind === "bridge" && s.direction === (step.kind === "borrow" ? "toHyperCore" : "fromHyperCore"));
    else if (step.kind === "bridge" && !steps.slice(0, pos).some((s, i) => staging(ep, ep.planBase + i, s) && (s.kind === "borrow") === (step.direction === "toHyperCore"))) at = pos;
    if (at === undefined || at < 0 || quoted.has(ep.planBase + at)) return undefined;
    const b = steps[at]!;
    if (b.kind !== "bridge" || ep.plan.kind === "flat") return undefined;
    return { index: ep.planBase + at, step: b };
  }

  /** Principle 6: quoteBridge as the bridge step's attempt; a refusal stages nothing (L0, then L3). */
  private async preQuote(ep: EpisodeState, index: number, step: Extract<Step, { kind: "bridge" }>): Promise<Rung | undefined> {
    let attempt = this.nextAttempt(this.log.load(ep.id), index);
    for (let retries = 0; ; retries++, attempt++) {
      try {
        await this.d.actions.quoteBridge({ direction: step.direction, usd: step.usd }, { fault: (p) => this.fault(ep.id, index, attempt, p) });
        return undefined;
      } catch (err) {
        if (isKill(err)) throw err;
        const e = asActionError(err);
        this.log.append(ep.id, "failed", { class: e.failure, attempt, error: e.message, costUsd: 0 }, index);
        const rung = nextRung({ cls: e.failure, error: e.message, step, preShort: 0, goal: ep.goal.kind, plan: ep.plan.kind, retries, remainders: 0, maxRetries: this.d.engine.maxRetries, staging: false });
        if (rung.level !== "L0") return rung;
        await this.d.sleep(rung.delayMs);
      }
    }
  }

  /**
   * One step: attempts until done or a rung past L0. Each attempt reads fresh (principle 3), gets a new attempt
   * number (a new cloid) and its amount from that reading; a failure is journaled with its class, then nextRung picks
   * L0 (retry after its delay, or a partial fill's remainder) or hands the rung back.
   */
  private async runStep(start: EpisodeState, index: number, step: Step): Promise<Outcome> {
    let ep = start;
    let attempt = this.nextAttempt(ep, index);
    const urgent = ep.plan.kind === "emergency" || ep.plan.kind === "hedge";
    // L2's time limit, from when the hedge broke (journaled: a restart keeps it).
    const deadline = ep.l2Since !== undefined ? ep.l2Since + this.d.engine.maxUnhedgedSeconds * 1000 : undefined;
    for (let retries = 0, remainders = 0; ; attempt++) {
      const snap = this.snap!;
      const pre = preOf(snap);
      const slippageBps = ep.plan.kind === "flat" && step.kind === "resizeShort" ? EXECUTION.buyBackSlippageBps[Math.min(retries, EXECUTION.buyBackSlippageBps.length - 1)] : undefined;
      const ctx = this.ctx(ep, index, step, attempt, pre, slippageBps);
      const act = this.call(ep, index, step, snap);
      let res: ActionResult | undefined;
      let err: ActionError | undefined;
      try {
        res = act ? await act(ctx) : { kind: "done", observed: {}, prices: { ts: this.d.now() }, costUsd: 0 };
      } catch (x) {
        if (isKill(x)) throw x;
        err = asActionError(x);
      }
      ep = this.log.load(ep.id);
      if (res?.kind === "done") {
        const prices = { ...snap.prices, ...defined(res.prices) } as PriceStamp;
        this.log.append(ep.id, "done", { observed: res.observed, prices, costUsd: res.costUsd, ...(res.transferId && { transferId: res.transferId }) }, index);
        if (res.prices.block !== undefined) this.minBlock = Math.max(this.minBlock ?? 0, res.prices.block);
        const expect = this.lastExpected(this.log.load(ep.id), index);
        if (STEP_VENUE[step.kind] === "hl") this.hlExpect = hlFields(Object.keys(res.observed).length > 0 ? res.observed : expect);
        return { kind: "done", expect, ...(res.transferId && { transferId: res.transferId }) };
      }
      const cls = res ? (res.kind === "partial" ? "partial" : "stale") : err!.failure;
      const error = res ? (res.kind === "partial" ? "filled short of the target" : "the venue no longer shows ctx.pre: nothing was done") : err!.message;
      const observed = res?.observed ?? err?.observed;
      const costUsd = res && res.kind === "partial" ? res.costUsd : (err?.costUsd ?? 0);
      this.log.append(ep.id, "failed", { class: cls, attempt, error, costUsd, ...(observed && { observed }) }, index);
      if (res?.kind === "partial" && STEP_VENUE[step.kind] === "hl") this.hlExpect = hlFields(res.observed);
      let rung = nextRung({ cls, error, step, preShort: pre.short ?? 0, goal: ep.goal.kind, plan: ep.plan.kind, retries, remainders, maxRetries: this.d.engine.maxRetries, staging: staging(ep, index, step) });
      if (rung.level === "L0" && deadline !== undefined && this.d.now() + rung.delayMs > deadline) rung = { level: "L5", reason: `the hedge is not restored within engine.maxUnhedgedSeconds (${this.d.engine.maxUnhedgedSeconds} s): ${error}` };
      if (rung.level !== "L0") return { kind: "failed", rung };
      if (cls === "partial") remainders++;
      else retries++;
      if (rung.delayMs > 0) await this.d.sleep(rung.delayMs);
      // Fresh state for the retry; an emergency that appeared meanwhile pre-empts a non-emergency step (L1).
      const fresh = await this.read(ep);
      if (typeof fresh === "string") return { kind: "failed", rung: { level: "L5", reason: fresh } };
      let emergency: EpisodePlan | undefined;
      try {
        emergency = urgent ? undefined : planEmergency(this.goalContext(fresh));
      } catch (x) {
        return { kind: "failed", rung: { level: "L5", reason: `cannot plan on this reading: ${errorLine(x)}` } };
      }
      if (emergency) return { kind: "failed", rung: { level: "L1", reason: "a new emergency during the retries" } };
    }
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
        // Its swap landed: the long is resized (a re-run would trade the swap's slippage again).
        if (done.swapped) return undefined;
        // Goal start opens the long from the wallet's unstaged USDC as equity, at the target LTV on the oracle; every
        // other grow takes none.
        const equityUsd = ep.goal.kind === "start" ? Math.max(0, Math.min((pre.wallet ?? 0) - ep.staged.chainUsd, (step.collateral - s.collateral) * s.oracle * (1 - this.d.targets.targetLtv))) : undefined;
        return (ctx) => a.ensureLong({ collateral: step.collateral, ...(equityUsd !== undefined && { equityUsd }) }, ctx);
      }
      case "borrow": {
        const usd = step.usd - done.usd;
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
      case "resizeShort":
        return (ctx) => a.ensureShort({ size: step.size }, ctx);
      case "addMargin": {
        const usd = Math.min(step.usd - done.usd, this.addable(ep, index, snap));
        if (usd < 0.01 || !(s.short > 0)) return undefined;
        return (ctx) => a.ensureMargin({ rawMargin: snap.rawMargin + usd }, ctx);
      }
      case "removeMargin": {
        const usd = step.usd - done.usd;
        if (usd < 0.01) return undefined;
        return (ctx) => a.ensureMargin({ rawMargin: snap.rawMargin - usd }, ctx);
      }
      case "bridge": {
        // A consolidating flat moves what is free once the short is closed, less the withdrawal reserve.
        const usd = ep.plan.kind === "flat" ? flatWithdrawal(pre.freeMargin ?? 0) : step.usd;
        if (ep.plan.kind === "flat" && usd < this.d.policy.minTransferUsd) return undefined;
        return (ctx) => a.bridgeOnce({ direction: step.direction, usd }, ctx);
      }
    }
  }

  /** Free USDC an addMargin may take: what is free net of staging, less a withdrawal the plan still has to make. */
  private addable(ep: EpisodeState, index: number, snap: EngineSnapshot): number {
    const done = new Set(ep.steps.filter((s) => s.done).map((s) => s.index));
    const withdrawal = ep.plan.steps.find((s, i) => s.kind === "bridge" && s.direction === "fromHyperCore" && !done.has(ep.planBase + i) && ep.planBase + i !== index);
    const keep = withdrawal && withdrawal.kind === "bridge" && ep.staged.hlUsd === 0 ? withdrawal.usd + HL_WITHDRAW_RESERVE_USD : 0;
    return Math.max(0, snap.policy.freeMargin - keep);
  }

  // ── The ladder ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Take a rung past L0: journal it (a recovery entry, and the re-plan it brings) and return undefined for the group
   * to continue on the new plan, or the tick's result (L5, an abort).
   */
  private climb(ep: EpisodeState, index: number | undefined, rung: Rung): TickResult | undefined {
    const snap = this.snap!;
    const c = this.goalContext(snap);
    const hlUp = !snap.down.hl;
    const baseUp = !snap.down.base;
    switch (rung.level) {
      case "L0":
        return undefined;
      case "L1": {
        const l1 = ep.recoveries.filter((r) => r.level === "L1").length;
        if (l1 >= this.d.engine.maxReplans) {
          // A leg below emergency with no working path while both venues respond: L4.
          if (ep.plan.kind === "emergency" && hlUp && baseUp && ep.goal.kind !== "flat") return this.climb(ep, index, { level: "L4", reason: `the emergency has no working path after ${l1} re-plans: ${rung.reason}` });
          return ep.open.length > 0 ? this.halt(ep, `out of re-plans: ${rung.reason}`) : this.abortResult(ep, `out of re-plans (${l1}): ${rung.reason}`);
        }
        let plan: EpisodePlan | undefined;
        try {
          plan = this.replanFor(ep, c);
        } catch (err) {
          return this.halt(ep, `cannot re-plan: ${errorLine(err)}`);
        }
        this.recovery(ep, { level: "L1", reason: rung.reason, ...(index !== undefined && { step: index }) });
        if (!plan) return ep.open.length > 0 ? this.halt(ep, rung.reason) : this.abortResult(this.log.load(ep.id), `${ep.goal.kind} cannot be re-planned: ${rung.reason}`);
        this.replan(this.log.load(ep.id), plan, rung.reason);
        return undefined;
      }
      case "L2": {
        const nd = netDelta(snap.policy, this.d.policy.maxNetDeltaRatio);
        // Hedged within tolerance after all: nothing to restore, the plan is re-made instead.
        if (!(nd.netDeltaUsd > nd.toleranceUsd)) return this.climb(ep, index, { level: "L1", reason: `${rung.reason} (still hedged)` });
        if (ep.recoveries.filter((r) => r.level === "L2").length >= MAX_L2) return this.halt(ep, `the hedge cannot be restored: ${rung.reason}`);
        const h = hedgeSteps(snap.policy, this.d.targets, rung.failed, hlUp, baseUp);
        if ("halt" in h) return this.halt(ep, `${rung.reason}; ${h.halt}`);
        // The rest of the episode is dropped: L2's steps are its plan from here (fold), timed from when the hedge broke.
        this.recovery(ep, { level: "L2", reason: rung.reason, ...(index !== undefined && { step: index }), steps: h.steps });
        return undefined;
      }
      case "L3": {
        this.recovery(ep, { level: "L3", reason: rung.reason, ...(index !== undefined && { step: index }), goal: { kind: "local" } });
        const now = this.log.load(ep.id);
        this.replan(now, planLocal(c, now.staged), `L3: ${rung.reason}`);
        return undefined;
      }
      case "L4": {
        if (!hlUp || !baseUp) return this.halt(ep, `flat needs both venues (${snap.down.base ?? snap.down.hl}): the long is kept, hedged as it is; ${rung.reason}`);
        this.recovery(ep, { level: "L4", reason: rung.reason, ...(index !== undefined && { step: index }), goal: { kind: "flat" } });
        this.replan(this.log.load(ep.id), planFlat(c), `L4: ${rung.reason}`);
        return undefined;
      }
      case "L5":
        return this.halt(ep, rung.reason);
    }
  }

  /** The active goal's plan again, from the fresh reading (L1); image cannot be re-planned (undefined). */
  private replanFor(ep: EpisodeState, c: GoalContext): EpisodePlan | undefined {
    const emergency = planEmergency(c);
    if (emergency && ep.goal.kind !== "flat") return emergency;
    switch (ep.goal.kind) {
      case "run":
        return planRun(c);
      case "emergency-only":
        return { kind: "none", steps: [], reason: "emergency-only: the emergency is over" };
      case "start":
        return planStart(c, false);
      case "local":
        return planLocal(c, ep.staged);
      case "flat":
        return planFlat(c, ep.goal.consolidate);
      case "image":
        return undefined;
    }
  }

  private recovery(ep: EpisodeState, data: { level: RecoveryLevel; reason: string; step?: number; goal?: Goal; steps?: Step[] }): void {
    this.log.append(ep.id, "recovery", data);
    this.reached(data.level);
    void this.alert(rungIndex(data.level) >= 4 ? "critical" : "warn", `episode ${ep.id}: ${data.level}: ${data.reason}`);
  }

  /** A new plan for the episode, journaled `replanned` (maxReplans bounds the L1 recoveries, not these). */
  private replan(ep: EpisodeState, plan: EpisodePlan, reason: string): EpisodeState {
    this.log.append(ep.id, "replanned", { plan, fingerprint: fingerprint(plan), count: ep.replans + 1, reason, staged: ep.staged });
    return this.log.load(ep.id);
  }

  private reached(level: RecoveryLevel): void {
    if (this.level === undefined || rungIndex(level) > rungIndex(this.level)) this.level = level;
    this.d.faults.reached(level);
  }

  // ── Ends ────────────────────────────────────────────────────────────────────────────────────────────────────────

  /** L5: the episode stays open, resume keeps settling its keys; it ends `aborted` once none is open. */
  private halt(ep: EpisodeState, reason: string): TickResult {
    const now = this.log.load(ep.id);
    if (now.halted?.reason !== reason) this.log.append(ep.id, "halted", { reason, resolve: resolveCommands(now.open) });
    this.reached("L5");
    void this.alert("critical", `episode ${ep.id} halted: ${reason}${now.open.length > 0 ? `; settle with: ${resolveCommands(now.open).join(" | ")}` : ""}`);
    return this.finish("halted", this.log.load(ep.id), reason);
  }

  /**
   * The plan is done: `completed`, unless it was a rewind (L2, L3 or L4 took over from the goal, which was not
   * reached): then `aborted` (`aborted:drill` when a drill fired), so a goal that keeps failing trips the breaker.
   */
  private complete(ep: EpisodeState): TickResult {
    // An end is valid only with no key open (an older step's key still settling, e.g. under an emergency's re-plan).
    if (ep.open.length > 0) return this.finish("waiting", ep, `the plan is done; ${ep.open.length} key(s) still settling before the episode ends`);
    const rewind = ep.recoveries.find((r) => r.level === "L2" || r.level === "L3" || r.level === "L4");
    if (rewind) return this.abortResult(ep, `rewound (${rewind.level}): ${rewind.reason}`);
    this.log.end(ep.id, "completed", { costUsd: ep.costUsd });
    return this.finish("ended", this.log.load(ep.id), `completed: ${ep.plan.reason}`, "completed");
  }

  /** Ends the episode `aborted`, or `aborted:drill` when it fired an armed fault (not counted by the breakers); `next` hands over to that goal. */
  private abort(ep: EpisodeState, reason: string, next?: Goal): EpisodeEnd {
    const point = ep.faultPoints.at(-1);
    if (point && !next) {
      this.log.end(ep.id, "aborted:drill", { reason, costUsd: ep.costUsd, point: point as FaultPoint });
      return "aborted:drill";
    }
    this.log.end(ep.id, "aborted", { reason, costUsd: ep.costUsd, ...(next && { next }) });
    void this.alert("warn", `episode ${ep.id} aborted: ${reason}`);
    return "aborted";
  }

  private abortResult(ep: EpisodeState, reason: string): TickResult {
    const end = this.abort(ep, reason);
    return this.finish("ended", this.log.load(ep.id), reason, end);
  }

  /**
   * The goal an abort named, with what it left staged, while no episode of a goal has been planned since (an
   * emergency or a hedge restore pre-empting it does not take the hand-over: it runs first, then the named goal).
   */
  private handover(): { goal: Goal; staged: EpisodeState["staged"] } | undefined {
    for (const id of this.log.ids().reverse()) {
      const ep = this.log.load(id);
      if (ep.planKind === "emergency" || ep.planKind === "hedge") continue;
      return ep.end === "aborted" && ep.next ? { goal: ep.next, staged: ep.staged } : undefined;
    }
    return undefined;
  }

  // ── Guards ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** The breakers over the last 24 h of episodes (newest first, stopping before the window). */
  private breaker(): string | undefined {
    const since = this.d.now() - EXECUTION.breakerWindowMs;
    const recent: EpisodeState[] = [];
    for (const id of this.log.ids().reverse()) {
      const ep = this.log.load(id);
      if (ep.end && ep.endedAt! < since) break;
      recent.push(ep);
    }
    const why = breaker(recent, this.d.engine, this.d.now());
    if (why) this.once("breaker", "critical", `breaker: ${why}; only emergencies act (no flatten)`);
    else this.alerted.delete("breaker");
    return why;
  }

  /** Principle 8: the plan an episode ended with came back unchanged: wait, doubling per repeat (emergencies never wait). */
  private noProgress(plan: EpisodePlan): string | undefined {
    if (plan.kind === "emergency" || plan.kind === "hedge") return undefined;
    const fp = fingerprint(plan);
    let streak = 0;
    let lastEnd = 0;
    for (const id of this.log.ids().reverse()) {
      const ep = this.log.load(id);
      if (ep.planFingerprint !== fp) break;
      streak++;
      lastEnd = Math.max(lastEnd, ep.endedAt ?? 0);
    }
    if (streak === 0) return undefined;
    const until = lastEnd + Math.min(NO_PROGRESS_BACKOFF_MS.first * 2 ** (streak - 1), NO_PROGRESS_BACKOFF_MS.max);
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

  /** A start sizes from the balances as they are once its transfer arrived (the latest episode: a start that bridged). */
  private startRebalances(): boolean {
    const last = this.log.ids().at(-1);
    if (!last) return true;
    const ep = this.log.load(last);
    return !(ep.planGoal.kind === "start" && ep.end === "completed" && ep.plan.steps.some((s) => s.kind === "bridge"));
  }

  /**
   * image(x) is one-shot: done once an episode of it ended (completed, or aborted part-way: it is relative to the state
   * it was planned on, so it is never run again on top of itself) and no other goal has run since.
   */
  private imageDone(goal: Extract<Goal, { kind: "image" }>): boolean {
    for (const id of this.log.ids().reverse()) {
      const ep = this.log.load(id);
      if (ep.planGoal.kind !== "image") return false;
      if (JSON.stringify(ep.planGoal) === JSON.stringify(goal) && ep.planKind === "image" && ep.end) return true;
    }
    return false;
  }

  // ── The step's context ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The ActionContext of one attempt. record() journals `step:<i>:intent` (fsynced, principle 1) with the key's
   * expected post-state and the staged balances once it applies, in the same Journal the nonce allocator reads;
   * settled() journals the outcome against the step's open intent of that key; fault() journals a drill's firing
   * before it is applied.
   */
  private ctx(ep: EpisodeState, index: number, step: Step, attempt: number, pre: LegState, slippageBps?: number): ActionContext {
    const id = ep.id;
    return {
      episode: id,
      step: index,
      attempt,
      pre,
      urgent: ep.plan.kind === "emergency" || ep.plan.kind === "hedge",
      ...(slippageBps !== undefined && { slippageBps }),
      record: (key) => {
        const now = this.log.load(id);
        const s = now.steps.find((x) => x.index === index);
        if (!mayRecord(s, key)) throw new Error(`step ${index} of ${id} has an open key: ${keyId(s!.intents[openIntents(s)[0]!]!.key)}`);
        this.log.append(id, "intent", { target: step, attempt, pre, expectedPost: expectedPost(key, pre, this.market), key, staged: stagedAfter(key, now, index, step, this.market) }, index);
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

  /** The step's expected post-state: that of its last key applied (a cancel expects nothing). */
  private lastExpected(ep: EpisodeState, index: number): LegState {
    const s = ep.steps.find((x) => x.index === index);
    const applied = (s?.settled ?? []).map((x) => (x.status === "applied" ? s!.intents[x.intent]! : undefined)).filter((i) => i && !(i.key.kind === "baseTx" && i.key.cancelOf));
    return applied.at(-1)?.expectedPost ?? {};
  }

  private async reread(id: string): Promise<EngineSnapshot | string> {
    return this.read(this.log.load(id));
  }

  // ── Results and alerts ──────────────────────────────────────────────────────────────────────────────────────────

  private finish(status: Status, ep: EpisodeState | undefined, reason: string, end?: EpisodeEnd): TickResult {
    const open = this.log.openIds().flatMap((id) => this.log.load(id).open);
    const safe: SafeVerdict = this.snap
      ? isSafe(this.snap.policy, this.d.targets, this.d.policy.maxNetDeltaRatio, open)
      : { safe: false, netDeltaUsd: 0, toleranceUsd: 0, reasons: ["no reading of the venues"] };
    return { status, ...(ep && { episode: ep.id }), ...(end && { end }), ...(this.level && { recovery: this.level }), safe, open, reason };
  }

  /** A result without an episode; a halt alerts once per reason. */
  private stop(status: Status, ep: EpisodeState | undefined, reason: string): TickResult {
    if (status === "halted") this.once("halt", "critical", reason);
    return this.finish(status, ep, reason);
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
export function groupRank(plan: Pick<EpisodePlan, "kind" | "steps">, step: Step, pos: number): number {
  if (plan.kind === "emergency" && pos === 0 && step.kind === "addMargin") return 0;
  if (step.kind === "bridge") return step.direction === "toHyperCore" ? 2 : 4;
  return STEP_VENUE[step.kind] === "base" ? 1 : 3;
}

const configChanged = (from: string, to: string) => `the config changed under the episode (${from.slice(0, 12)}… → ${to.slice(0, 12)}…)`;

/** Anything an action throws, as a failure class: an ActionError as is; anything else (a drill's throw, a bug) as transient. */
function asActionError(err: unknown): ActionError {
  return err instanceof ActionError ? err : new ActionError("transient", `unexpected: ${errorLine(err)}`, { cause: err });
}

const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** What Hyperliquid must show of an HL step: its short, rawMargin and setting (free USDC moves with transfers). */
const hlFields = (l: LegState): LegState | undefined => {
  const out = defined({ short: l.short, rawMargin: l.rawMargin, perpLeverage: l.perpLeverage });
  return Object.keys(out).length > 0 ? out : undefined;
};
