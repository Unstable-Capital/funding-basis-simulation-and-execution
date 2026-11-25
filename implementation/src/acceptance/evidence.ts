/**
 * What a stage left, from the journal and the venue reads (never from stdout): the episodes it began, every entry of
 * theirs in journal order (intents, settlements, failures, faults, recoveries), the transfers it started and when they
 * arrived, the swaps its resizes were quoted at, the readings before and after, and the windows in which the hedge was
 * off. assertions.ts judges A1–A11 and the stage's own checks on it; the record (record.ts) keeps it.
 */
import { formatUnits } from "viem";
import { BRIDGE_KIND, transferFromJournal, type Transfer } from "../bridge/types.ts";
import type { Config } from "../config/schema.ts";
import { ourTransfers } from "../engine/arrivals.ts";
import { EpisodeLog, type EpisodeState } from "../engine/episode.ts";
import { doneLegs } from "../engine/safe.ts";
import { creditSide, preOf } from "../exec/snapshot.ts";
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

/** The step kinds whose action may move a transfer's destination balance: Hyperliquid's free USDC, or the wallet's. */
const MOVES: Record<"freeMargin" | "wallet", ReadonlySet<string>> = {
  freeMargin: new Set(["resizeShort", "addMargin", "removeMargin", "bridge"]),
  wallet: new Set(["resizeLong", "borrow", "repay", "bridge"]),
};

/** Transfers on different source routes may credit the same HyperCore account. Missing historical
 * recipient/chain evidence cannot distinguish two otherwise matching destinations. */
function sharesDestination(a: Transfer, b: Transfer): boolean {
  if (a.id === b.id || a.direction !== b.direction) return false;
  if (a.recipient && b.recipient && a.recipient.toLowerCase() !== b.recipient.toLowerCase()) return false;
  return a.direction === "toHyperCore" || !a.chain || !b.chain || a.chain === b.chain;
}

/**
 * The transfers `snap` counts in flight (its journal's open ones) whose credit their destination already shows, by id
 * with how it shows: the bridge journals an arrival only once its own source reports it (Iris reports a CCTP forward
 * ≈ 10 s after Hyperliquid credits it; Circle's mint on the chain before Iris names its transaction), and the process
 * that would follow it may have stopped meanwhile (L5 live: the image aborted with its deposit in flight, judged while
 * Hyperliquid showed the credit: counted twice, its loss read −25.17). Such a transfer is in its destination's balance
 * and is not counted in flight too (spend.ts equityOf); A5 says it is credited, the journal not final yet. Read-only
 * (the supervisor never holds the journal, so never asks the bridge, whose status() writes):
 * - `received`: what a record of the venues' own shows it delivered (Hyperliquid's ledger, a mint's receipt: the live
 *   extras, by transfer id);
 * - else our journaled readings of its destination since it was sent: a rise of half its net amount between two of them
 *   with no action of ours between that may move that balance (an attempt's fresh pre-state over the reading before it;
 *   a stale attempt's read-back, nothing done, over the attempt's pre-state), or in `snap` over the last of them. A credit
 *   that landed under one of our own actions (between its pre-state and its read-back) is not told from it here.
 */
export function creditedInFlight(journal: Journal, snap: Pick<EngineSnapshot, "inFlight" | "policy" | "balances" | "rawMargin">, received: ReadonlyMap<string, number> = new Map()): Map<string, string> {
  const out = new Map<string, string>();
  if (snap.inFlight.length === 0) return out;
  const ours = ourTransfers(journal);
  const history = journal.actions(BRIDGE_KIND).map(a => ({ peer: transferFromJournal(a), last: a.steps.at(-1)!.seq }));
  const entries = journal
    .actions(EPISODE_KIND)
    .flatMap((a) => a.steps.map((e) => ({ e, episode: a.id })))
    .sort((x, y) => x.e.seq - y.e.seq);
  for (const t of snap.inFlight) {
    const net = Number(formatUnits(t.amount - t.fee, 6));
    const where = t.direction === "toHyperCore" ? "Hyperliquid" : "the wallet";
    const got = received.get(t.id);
    if (got !== undefined) {
      out.set(t.id, `${where}'s own record shows ${got.toFixed(2)} USDC received`);
      continue;
    }
    const side = creditSide(t.direction);
    const send = ours.get(t.id);
    const from = send?.seq ?? journal.action(t.id)?.steps[0]?.seq;
    if (from === undefined || !(net > 0)) continue;
    // A balance rise has no transfer ID. A peer may already have arrived since our send and
    // disappeared from inFlight, or carry its own receipt while still marked sent. Neither
    // supplies a second credit attributable to this transfer.
    const ambiguous = snap.inFlight.some(peer => sharesDestination(t, peer)) ||
      history.some(({ peer, last }) => {
        if (!sharesDestination(t, peer)) return false;
        if (last >= from) return true;
        if (peer.status === "arrived") return false;
        // A failed transfer whose source moved (or whose withdrawal nonce may still land)
        // remains unresolved even when the journal marked it final before this send.
        if (peer.status === "failed") return Boolean(peer.sourceTx || peer.sourceMoved || peer.hlNonce !== undefined);
        return true;
      });
    if (ambiguous) continue;
    /** Our last reading of the destination, and whether no action of ours that may move it came after it. */
    let last: { usd: number; clean: boolean } | undefined;
    const pres = new Map<string, number>();
    let shown: string | undefined;
    const rose = (usd: number, base: number | undefined) => base !== undefined && usd >= base + net / 2;
    const says = (usd: number, base: number, what: string) => `${where}'s ${side === "freeMargin" ? "free USDC" : "USDC"} ${usd.toFixed(2)}, up from ${base.toFixed(2)} ${what}`;
    for (const { e, episode } of entries) {
      if (e.seq < from) continue;
      const name = parseEpisodeStep(e.step);
      if (name?.index === undefined) continue;
      const key = `${episode}:${name.index}`;
      if (name.phase === "intent") {
        const intent = e.data as StepIntent;
        // The matching send debits the source. Its own pre-state is a clean baseline
        // for a later destination credit even when the send was the last group action.
        const ownSend = e.seq === send?.seq && intent.key.kind === "bridge" && intent.key.direction === t.direction;
        const movesDestination = !ownSend && MOVES[side].has(intent.target.kind);
        const usd = (e.data as StepIntent).pre[side];
        if (usd === undefined) {
          if (last && movesDestination) last = { ...last, clean: false };
          continue;
        }
        if (last?.clean && rose(usd, last.usd)) {
          shown = says(usd, last.usd, `at our reading before it (seq ${e.seq})`);
          break;
        }
        pres.set(key, usd);
        last = { usd, clean: !movesDestination };
      } else if (name.phase === "done" || name.phase === "failed") {
        const usd = (e.data.observed as LegState | undefined)?.[side];
        // The attempt's pre-state: a stale attempt journaled before its intent (its check against ctx.pre) has none.
        const pre = pres.get(key);
        pres.delete(key);
        if (usd === undefined) continue;
        if (name.phase === "failed" && e.data.class === "stale") {
          const base = pre ?? (last?.clean ? last.usd : undefined);
          if (rose(usd, base)) {
            shown = says(usd, base!, `before a stale attempt that did nothing (seq ${e.seq})`);
            break;
          }
        }
        last = { usd, clean: true };
      }
    }
    if (!shown && last?.clean) {
      const usd = preOf(snap as EngineSnapshot)[side];
      if (usd !== undefined && rose(usd, last.usd)) shown = says(usd, last.usd, "at our last reading since it was sent");
    }
    if (shown) out.set(t.id, shown);
  }
  return out;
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
    ...(inner.prepareWalletSale && { prepareWalletSale: inner.prepareWalletSale.bind(inner) }),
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
 * legs (safe.ts doneLegs: its own, a resize of the long at its target where its read-back failed), at each step's
 * journaled prices; a window opens when the net delta passes the hedge tolerance and closes at the step that brings it
 * back (or at the trail's end). The engine's unhedged budget tracks them the same way (safe.ts hedgeOffSince).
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
  /** Each step's target, by episode and index (its latest intent's). */
  const targets = new Map<string, StepIntent["target"]>();
  for (const e of trail) {
    let leg: LegState | undefined;
    if (e.phase === "fault") {
      if (e.data.kind === "kill") killedAt ??= e.at;
      continue;
    }
    if (e.phase === "intent") {
      leg = (e.data as StepIntent).pre;
      targets.set(`${e.episode}:${e.index}`, (e.data as StepIntent).target);
    } else if (e.phase === "done") {
      const d = e.data as StepDone;
      leg = doneLegs(d.observed, targets.get(`${e.episode}:${e.index}`));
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
