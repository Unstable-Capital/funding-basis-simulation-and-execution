/**
 * What a stage left, from the journal and the venue reads (never from stdout): the episodes it began, every entry of
 * theirs in journal order (intents, settlements, failures, faults, recoveries), the transfers it started and when they
 * arrived, the swaps its resizes were quoted at, the readings before and after, and the windows in which the hedge was
 * off. assertions.ts judges A1–A11 and the stage's own checks on it; the record (record.ts) keeps it.
 */
import { formatUnits } from "viem";
import { BRIDGE_KIND, transferFromJournal, type Transfer } from "../bridge/types.ts";
import type { Config } from "../config/schema.ts";
import { EpisodeLog, type EpisodeState } from "../engine/episode.ts";
import { EPISODE_KIND, parseEpisodeStep, type EngineSnapshot, type EpisodePhase, type EpisodePlan, type Goal, type LegState, type LongResizer, type PriceStamp, type StepDone, type StepIntent, type TickResult } from "../engine/types.ts";
import type { ClosePlan, OpenPlan } from "../executor/executor.ts";
import { hedgeToleranceUsd } from "../rebalance/policy.ts";
import type { Journal } from "../state/journal.ts";
import type { SwapQuote } from "../swap/aggregator.ts";
import type { PlanCheck } from "./expect.ts";

/** The journal's last entry's seq: a window's start. */
export const journalSeq = (journal: Journal): number => journal.actions().reduce((m, a) => Math.max(m, a.steps.at(-1)?.seq ?? 0), 0);

/**
 * The journal's last episode entry (an action's, not a transfer's status): what a plan check's staleness compares (W:
 * one after the check read the venues, and the watcher that ran meanwhile acted).
 */
export const episodeSeq = (journal: Journal): number => journal.actions(EPISODE_KIND).reduce((m, a) => Math.max(m, a.steps.at(-1)?.seq ?? 0), 0);

/** One journal entry of an episode, its step name split. */
export interface TrailEntry {
  seq: number;
  /** Journal time, ms. */
  at: number;
  episode: string;
  phase: EpisodePhase;
  index?: number;
  data: Record<string, unknown>;
}

/** The entries of the episodes begun in (from, to], in journal order. */
export function trailSince(journal: Journal, from: number, to = Infinity): TrailEntry[] {
  const out: TrailEntry[] = [];
  for (const a of journal.actions(EPISODE_KIND)) {
    const first = a.steps[0]!.seq;
    if (first <= from || first > to) continue;
    for (const e of a.steps) {
      const name = parseEpisodeStep(e.step);
      if (name) out.push({ seq: e.seq, at: Date.parse(e.at), episode: a.id, phase: name.phase, ...(name.index !== undefined && { index: name.index }), data: e.data });
    }
  }
  return out.sort((x, y) => x.seq - y.seq);
}

/** The episodes begun in (from, to], oldest first, folded. */
export function episodesSince(journal: Journal, from: number, to = Infinity): EpisodeState[] {
  const log = new EpisodeLog(journal);
  return journal
    .actions(EPISODE_KIND)
    .filter((a) => a.steps[0]!.seq > from && a.steps[0]!.seq <= to)
    .map((a) => log.load(a.id));
}

/** A transfer the stage started, with its journal times. */
export interface TransferRun {
  transfer: Transfer;
  /** Journal seq of its first entry and its arrival (if it arrived). */
  seq: number;
  arrivedSeq?: number;
  startedAt: number;
  arrivedAt?: number;
  /** Hyperliquid's withdrawal fee debited on top of the amount (fake bridge: its sourceDebit), USD. */
  sourceDebitUsd: number;
}

/** The bridge's transfers begun in (from, to]. */
export function transfersSince(journal: Journal, from: number, to = Infinity): TransferRun[] {
  return journal
    .actions(BRIDGE_KIND)
    .filter((a) => a.steps[0]!.seq > from && a.steps[0]!.seq <= to)
    .map((a) => {
      const arrived = a.steps.find((s) => s.step === "arrived");
      return {
        transfer: transferFromJournal(a),
        seq: a.steps[0]!.seq,
        ...(arrived && { arrivedSeq: arrived.seq, arrivedAt: Date.parse(arrived.at) }),
        startedAt: Date.parse(a.startedAt),
        sourceDebitUsd: Number(formatUnits(BigInt((a.data.sourceDebit as string | undefined) ?? 0), 6)),
      };
    });
}

/** One resize of the long as quoted and signed (its plan after the last re-quote): A6 judges its routes. */
export interface SwapRecord {
  at: number;
  kind: "grow" | "shrink";
  /** What it swaps: a grow the flash debt plus equity (loan base units), a shrink the collateral sold (collateral base units). */
  input: bigint;
  /** The plan as signed: OpenPlan.quotes / ClosePlan.quote are updated by the re-quote right before the call. */
  plan: OpenPlan | ClosePlan;
}

/** The quotes of a record, as signed. */
export const quotesOf = (r: SwapRecord): SwapQuote[] => ("quotes" in r.plan ? r.plan.quotes : [r.plan.quote]);

/** A LongResizer that records every plan it hands out (the harness wires it into the engine's actions). */
export function recordingResizer(inner: LongResizer, out: SwapRecord[], now: () => number = Date.now): LongResizer {
  return {
    async prepareGrow(p) {
      const plan = await inner.prepareGrow(p);
      out.push({ at: now(), kind: "grow", input: p.debt + (p.equity ?? 0n), plan });
      return plan;
    },
    async prepareShrink(p) {
      const plan = await inner.prepareShrink(p);
      out.push({ at: now(), kind: "shrink", input: p.collateral, plan });
      return plan;
    },
  };
}

/** Each engine tick a phase ran, as the record keeps it. */
export interface TickSample {
  at: number;
  status: TickResult["status"];
  reason: string;
  episode?: string;
  end?: string;
  recovery?: string;
  safe: boolean;
  netDeltaUsd: number;
  toleranceUsd: number;
}
export const tickSample = (r: TickResult, at: number): TickSample => ({
  at,
  status: r.status,
  reason: r.reason,
  ...(r.episode && { episode: r.episode }),
  ...(r.end && { end: r.end }),
  ...(r.recovery && { recovery: r.recovery }),
  safe: r.safe.safe,
  netDeltaUsd: r.safe.netDeltaUsd,
  toleranceUsd: r.safe.toleranceUsd,
});

/** One phase as it ran. */
export interface PhaseRun {
  name: string;
  goal: Goal;
  /** The effective config (overlay included) and what its trigger did. */
  config: Config;
  configHash: string;
  overlay?: object;
  trigger: string;
  /** A scripted price move applied before the plan check (forks). */
  move?: number;
  setup?: string;
  /** The setup's transfer (the operator's `lfa bridge`, outside every episode). */
  setupTransfer?: string;
  /** LFA_FAULTS of the phase, when armed (--drill); `undrilled` when the stage's optional drill was left off. */
  drill?: string;
  undrilled?: string;
  predicted?: EpisodePlan;
  check?: PlanCheck;
  /** The journal window it acted in, and the episodes it began there. */
  fromSeq: number;
  toSeq: number;
  episodes: string[];
  startedAt: number;
  endedAt: number;
  ticks: TickSample[];
  /** idle / aborted / halted / timeout as driveGoal ended; failed: a command error; skipped: nothing to do (recorded why). */
  outcome: "idle" | "aborted" | "halted" | "timeout" | "failed" | "skipped" | "mismatch";
  error?: string;
  /** Restarts after a drilled kill, with the same overlay: a new child (in-process, everything rebuilt; supervised, a new process). */
  /** Its resizes were quoted and signed by a process that records no quote (`lfa run`, a supervised daemon phase): why. */
  unrecorded?: string;
  restarts: { at: number; reason: string; configHash: string }[];
  before: EngineSnapshot;
  after?: EngineSnapshot;
}

export interface StageEvidence {
  phases: PhaseRun[];
  episodes: EpisodeState[];
  trail: TrailEntry[];
  transfers: TransferRun[];
  swaps: SwapRecord[];
  before: EngineSnapshot;
  after: EngineSnapshot;
  /** The prices journaled for the final step of the stage's last episode with one (A1, A2, A4). */
  finalPrices?: PriceStamp;
}

/** The prices of the stage's final step: the last `done` (journal order) of its last episode that has one. */
export function finalPrices(trail: readonly TrailEntry[]): PriceStamp | undefined {
  const done = trail.filter((e) => e.phase === "done");
  return (done.at(-1)?.data as StepDone | undefined)?.prices;
}

/**
 * The stage's unhedged windows (unhedgedWindows), measured one way wherever they are judged or recorded: the hedge
 * ratio, the lot and the mark of the reading before the stage, at `maxNetDeltaRatio` (the monitor's, which no overlay
 * changes).
 */
export const stageWindows = (ev: Pick<StageEvidence, "trail" | "before">, maxNetDeltaRatio: number): UnhedgedWindow[] =>
  unhedgedWindows(ev.trail, { ratio: ev.before.policy.ratio, lot: ev.before.lot, maxNetDeltaRatio, mark: ev.before.policy.mark });

/** A window in which the hedge was off: |Q·r − S| × mark over its tolerance. */
export interface UnhedgedWindow {
  from: number;
  to: number;
  seconds: number;
  /** The largest |Q·r − S| × mark in it, and whether the long was the larger leg. */
  notionalUsd: number;
  netLong: boolean;
  /** |mark at its end / mark at its start − 1|. */
  move: number;
}

/**
 * The unhedged windows of a trail: both legs tracked from each intent's `pre` (a full fresh reading) and each done's
 * `observed` (its own leg), at each step's journaled prices; a window opens when the net delta passes the hedge
 * tolerance and closes at the step that brings it back (or at the trail's end).
 *
 * A drilled kill (its `fault` entry, journaled before the SIGKILL) stops the process between a step's effect and its
 * `done` (L4: after the long's grow is confirmed): the legs moved at or before the kill, but the trail shows it only
 * once the restarted process journals a leg (the killed step's `done` may show none: the next step's `pre` does). A
 * window that opens at the first entry after a kill that shows a leg therefore opens at the kill, so that the restart's
 * time counts in it (N1: L4's 30 s net-long bound measures the real window).
 */
export function unhedgedWindows(trail: readonly TrailEntry[], o: { ratio: number; lot: number; maxNetDeltaRatio: number; mark: number }): UnhedgedWindow[] {
  let q: number | undefined;
  let s: number | undefined;
  let mark = o.mark;
  const out: UnhedgedWindow[] = [];
  let open: { from: number; mark: number; notional: number; netLong: boolean } | undefined;
  /** A drilled kill's time, until the next entry that carries legs. */
  let killedAt: number | undefined;
  for (const e of trail) {
    let leg: LegState | undefined;
    if (e.phase === "fault") {
      if (e.data.kind === "kill") killedAt ??= e.at;
      continue;
    }
    if (e.phase === "intent") leg = (e.data as StepIntent).pre;
    else if (e.phase === "done") {
      const d = e.data as StepDone;
      leg = d.observed;
      mark = d.prices.mark;
    } else continue;
    // The first entry after a kill that shows a leg (the killed step's `done` may show none: its read-back was lost).
    const shows = leg.collateral !== undefined || leg.short !== undefined;
    const killed = shows ? killedAt : undefined;
    if (shows) killedAt = undefined;
    if (leg.collateral !== undefined) q = leg.collateral;
    if (leg.short !== undefined) s = leg.short;
    if (q === undefined || s === undefined) continue;
    const net = (q * o.ratio - s) * mark;
    const tolerance = hedgeToleranceUsd({ collateral: q, ratio: o.ratio, short: s, mark, lot: o.lot }, o.maxNetDeltaRatio);
    if (Math.abs(net) > tolerance) {
      if (!open) open = { from: killed ?? e.at, mark, notional: Math.abs(net), netLong: net > 0 };
      else open.notional = Math.max(open.notional, Math.abs(net));
    } else if (open) {
      out.push({ from: open.from, to: e.at, seconds: (e.at - open.from) / 1000, notionalUsd: open.notional, netLong: open.netLong, move: Math.abs(mark / open.mark - 1) });
      open = undefined;
    }
  }
  if (open) {
    const end = trail.at(-1)!.at;
    out.push({ from: open.from, to: end, seconds: (end - open.from) / 1000, notionalUsd: open.notional, netLong: open.netLong, move: Math.abs(mark / open.mark - 1) });
  }
  return out;
}

/** A drill's firing (a `fault` entry), where and when. */
export interface Firing {
  seq: number;
  at: number;
  episode: string;
  step: number;
  attempt: number;
  point: string;
  kind: string;
}
export const firings = (trail: readonly TrailEntry[]): Firing[] =>
  trail.filter((e) => e.phase === "fault").map((e) => ({ seq: e.seq, at: e.at, episode: e.episode, step: e.index!, attempt: e.data.attempt as number, point: e.data.point as string, kind: e.data.kind as string }));

/** Attempts per step of each episode: its intents, its failures by class, whether it closed. */
export function attempts(episodes: readonly EpisodeState[]) {
  return episodes.map((ep) => ({
    episode: ep.id,
    goal: ep.planGoal.kind,
    plan: `${ep.planKind}${ep.plan.cause ? `/${ep.plan.cause}` : ""}`,
    end: ep.end ?? "open",
    steps: ep.steps.map((s) => ({
      index: s.index,
      kind: s.intents[0]?.target.kind ?? "?",
      intents: s.intents.length,
      failed: s.failed.reduce<Record<string, number>>((m, f) => ({ ...m, [f.class]: (m[f.class] ?? 0) + 1 }), {}),
      done: s.done !== undefined,
    })),
    recoveries: ep.recoveries.map((r) => r.level),
  }));
}

/** Latencies of the stage's episodes (planned → end) and steps (first intent → done), seconds. */
export function latencies(trail: readonly TrailEntry[]) {
  const byEpisode = new Map<string, TrailEntry[]>();
  for (const e of trail) byEpisode.set(e.episode, [...(byEpisode.get(e.episode) ?? []), e]);
  return [...byEpisode].map(([episode, es]) => {
    const planned = es.find((e) => e.phase === "planned")?.at ?? es[0]!.at;
    const end = es.find((e) => e.phase === "completed" || e.phase === "aborted" || e.phase === "aborted:drill");
    const steps = new Map<number, { first: number; done?: number; kind?: string }>();
    for (const e of es) {
      if (e.index === undefined) continue;
      const s = steps.get(e.index) ?? { first: e.at };
      if (e.phase === "intent") s.kind ??= (e.data as StepIntent).target.kind;
      if (e.phase === "done") s.done = e.at;
      steps.set(e.index, s);
    }
    return {
      episode,
      seconds: end ? (end.at - planned) / 1000 : undefined,
      steps: [...steps].map(([index, s]) => ({ index, kind: s.kind, seconds: s.done !== undefined ? (s.done - s.first) / 1000 : undefined })),
    };
  });
}
