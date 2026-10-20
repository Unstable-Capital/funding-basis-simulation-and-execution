/**
 * The episode journal (SERVICE-PLAN decision 5, "Episode journal"): entries of kind "episode", appended through the
 * process's one Journal (the nonce allocator reads TxLane's keys from the same one), each checked against
 * episodeEntrySchema before it is written, and foldEpisode, which folds one episode's entries and throws on an
 * inconsistent journal (an L5 halt: nothing is trusted that the journal cannot explain).
 */
import { Journal } from "../state/journal.ts";
import {
  EPISODE_ENDS,
  EPISODE_KIND,
  episodeEntrySchema,
  episodeStep,
  type ActionKey,
  type Episode,
  type EpisodeData,
  type EpisodeEnd,
  type EpisodeEntry,
  type EpisodePhase,
  type EpisodePlan,
  type FoldEpisode,
  type Goal,
  type OpenAction,
  type Staged,
} from "./types.ts";

export const NO_STAGED: Staged = Object.freeze({ chainUsd: 0, hlUsd: 0 });

/** How a key is told apart from the step's other keys: a tx by its hash, an order by its cloid, a signed move by its nonce. */
export function keyId(k: ActionKey): string {
  switch (k.kind) {
    case "baseTx":
      return k.hash;
    case "hlOrder":
      return `hlOrder:${k.cloid}`;
    case "hlMargin":
    case "hlLeverage":
      return `${k.kind}:${k.signed.nonce}`;
    case "bridge":
      return `bridge:${k.stepKey}:${k.direction}:${k.usd}`;
  }
}

/** Three significant digits: a plan made again from a slightly moved state still has the same fingerprint. */
const sig3 = (x: number) => (x === 0 ? "0" : Number(x.toPrecision(3)).toString());

/**
 * A plan's identity for the no-progress guard (principle 8): kind, cause, and each step with its amount to 3
 * significant digits. A hedge plan's addMargin has none: it re-adds the margin a buy-back releases, a share of the
 * short's margin with its unrealized PnL, which moves with every mark; the engine adds what is free when it runs. With
 * the amount in, a hedge restore that keeps failing would never back off (HEDGE_BACKOFF_MS) while the price moves.
 */
export function fingerprint(plan: EpisodePlan): string {
  const steps = plan.steps.map((s) => {
    switch (s.kind) {
      case "resizeLong":
        return `resizeLong:${sig3(s.collateral)}${s.keep ? `:keep:${sig3(s.keep)}` : ""}`;
      case "resizeShort":
        return `resizeShort:${sig3(s.size)}`;
      case "bridge":
        return `bridge:${s.direction}:${sig3(s.usd)}`;
      case "addMargin":
        return plan.kind === "hedge" ? "addMargin" : `addMargin:${sig3(s.usd)}`;
      default:
        return `${s.kind}:${sig3(s.usd)}`;
    }
  });
  return [plan.kind, plan.cause ?? "-", ...steps].join("/");
}

export type StepRecord = Episode["steps"][number];

/** An episode folded with what the engine needs beyond the frozen Episode. */
export interface EpisodeState extends Episode {
  /** The goal it was planned for; `goal` is the active one (an L3 or L4 switches it). */
  planGoal: Goal;
  /** The active plan's first step index (each later plan continues after every step planned before it). */
  planBase: number;
  /** Steps planned so far across plans: the next plan's base. */
  planned: number;
  /** Each done's and failed's cost with its journal time (ms), for the rolling breakers. */
  costs: { at: number; usd: number }[];
  /** Journal time (ms) of the end. */
  endedAt?: number;
  /** The fault points fired in it (drills), in order. */
  faultPoints: EpisodeData<"fault">["point"][];
  /** The planned plan's kind and fingerprint (the no-progress guard compares the plan before an episode). */
  planKind: EpisodePlan["kind"];
  planFingerprint: string;
  /** An abort's hand-over goal. */
  next?: Goal;
  /** Ended by the operator (an abort journaled `by: operator`): the breakers do not count it. */
  endedBy?: "operator";
  /**
   * When the hedge broke, for L2's time limit (engine.maxUnhedgedSeconds): the journal time of the first entry of the
   * step whose failure took the plan's first L2 (else of that recovery entry). Read from the journal, so a restart keeps
   * it. A new plan (`replanned`) clears it: an L2 after it (the hedge first's L2, then the rung's plan breaking the
   * hedge again) times its own window, never one an earlier restore already closed.
   */
  l2Since?: number;
  /**
   * The first rewind (L2, L3, L4) of the episode, which ends it `aborted` (engine.ts complete). Not an L1's hedge first
   * (an L2 journaled while that L1's plan is still to make, unplanned "L1"): the goal is re-planned after it, so the
   * episode completes when that plan does.
   */
  rewind?: Episode["recoveries"][number];
  /**
   * The L1 re-plans engine.maxReplans bounds: those since the plan last became an emergency (an emergency pre-empting
   * a plan gets its own budget, so one that replaces a plan out of re-plans is not flattened at its first stale step).
   */
  l1: number;
  /**
   * A rung that re-plans (L1; L3 local and L4 flat, which switch the goal) whose new plan is not journaled yet: until its
   * replanned. Either the process died between the recovery entry and its plan (resume plans it before anything runs,
   * never the abandoned plan), or the hedge goes first (an L2 journaled right after the rung, which keeps it: engine.ts
   * planRung plans the rung once L2's steps are done, on the reading after them).
   */
  unplanned?: "L1" | "L3" | "L4";
  /** The last failed attempt, in journal order. */
  lastFailure?: { step: number; attempt: number };
  /**
   * The failed attempt whose rung started the episode's first rewind (L2, L3, L4): the last failure of the recovery's
   * step (else the last failure) when it was journaled. Whether a drill ended it (endingFault).
   */
  rewindCause?: { step: number; attempt: number };
}

/**
 * The armed fault point of the failure that ended `ep`, if a drill caused it: the failure that started its rewind
 * (rewindCause), else (a halt, or no rewind) its last failed attempt. An attempt after the drill's rewind began (a
 * refusal retried at L0, a remainder) does not make a drill's rewind a real failure; a real failure that halted it does.
 * The engine's abort (aborted vs aborted:drill) and A11 (acceptance/assertions.ts) read this one rule.
 */
export function endingFault(ep: Pick<EpisodeState, "halted" | "rewindCause" | "lastFailure" | "steps">): EpisodeData<"fault">["point"] | undefined {
  const f = (!ep.halted && ep.rewindCause) || ep.lastFailure;
  return f && ep.steps.find((s) => s.index === f.step)?.faults.findLast((x) => x.attempt === f.attempt)?.point;
}

function fail(id: string, why: string): never {
  throw new Error(`episode ${id}: inconsistent journal: ${why}`);
}

/** Keys of a step recorded and not yet settled. */
export const openIntents = (s: StepRecord | undefined): number[] => {
  if (!s) return [];
  const settled = new Set(s.settled.map((x) => x.intent));
  return s.intents.flatMap((_, i) => (settled.has(i) ? [] : [i]));
};

/** A cancel (a baseTx key with cancelOf) may go beside open baseTx keys; any other key needs the step to have none open. */
export function mayRecord(s: StepRecord | undefined, key: ActionKey): boolean {
  const open = openIntents(s).map((i) => s!.intents[i]!.key);
  return open.length === 0 || (key.kind === "baseTx" && key.cancelOf !== undefined && open.every((k) => k.kind === "baseTx"));
}

/**
 * Folds one episode's entries, in journal order. Throws (an inconsistent journal, L5) on: no planned first, or a
 * second; a step index no plan has; a settled for an intent that does not exist or already settled; an intent while
 * the step has another open key (but a cancel beside open txs); a done before its keys settled, or a second done; an
 * end that follows an open key; any entry after the end.
 */
export function fold(entries: readonly EpisodeEntry[]): EpisodeState {
  const first = entries[0];
  if (!first || first.phase !== "planned") throw new Error(`inconsistent episode journal: ${first ? `${first.id} starts with ${first.phase}` : "no entries"}, not planned`);
  const id = first.id;
  const p = first.data;
  const ep: EpisodeState = {
    id,
    goal: p.goal,
    planGoal: p.goal,
    config: p.config,
    configHash: p.configHash,
    plan: p.plan,
    fingerprint: p.fingerprint,
    replans: 0,
    staged: p.staged,
    steps: [],
    open: [],
    recoveries: [],
    costUsd: 0,
    planBase: 0,
    planned: p.plan.steps.length,
    costs: [],
    faultPoints: [],
    l1: 0,
    planKind: p.plan.kind,
    planFingerprint: p.fingerprint,
  };
  const steps = new Map<number, StepRecord & { at: string[]; first: number }>();
  for (const e of entries.slice(1)) {
    if (e.id !== id) fail(id, `entry ${e.seq} belongs to ${e.id}`);
    if (ep.end) fail(id, `${e.step} after the end (${ep.end})`);
    const at = Date.parse(e.at);
    if ("index" in e) {
      if (e.index >= ep.planned) fail(id, `${e.step}: no plan has step ${e.index} (${ep.planned} planned)`);
      const s = steps.get(e.index) ?? { index: e.index, intents: [], settled: [], failed: [], faults: [], at: [], first: at };
      steps.set(e.index, s);
      switch (e.phase) {
        case "intent":
          if (!mayRecord(s, e.data.key)) fail(id, `${e.step}: a key while step ${e.index} has another open`);
          s.intents.push(e.data);
          s.at.push(e.at);
          break;
        case "settled": {
          const intent = s.intents[e.data.intent];
          if (!intent) fail(id, `${e.step}: intent ${e.data.intent} does not exist`);
          if (s.settled.some((x) => x.intent === e.data.intent)) fail(id, `${e.step}: intent ${e.data.intent} settled twice`);
          s.settled.push(e.data);
          if (e.data.status === "applied") ep.staged = intent.staged;
          break;
        }
        case "done":
          if (openIntents(s).length > 0) fail(id, `${e.step} before its keys settled`);
          if (s.done) fail(id, `${e.step}: a second done`);
          s.done = e.data;
          ep.costs.push({ at, usd: e.data.costUsd });
          break;
        case "failed":
          s.failed.push(e.data);
          ep.costs.push({ at, usd: e.data.costUsd });
          ep.lastFailure = { step: e.index, attempt: e.data.attempt };
          break;
        case "fault":
          s.faults.push(e.data);
          ep.faultPoints.push(e.data.point);
          break;
      }
      continue;
    }
    switch (e.phase) {
      case "planned":
        fail(id, "a second planned");
        break;
      case "replanned":
        // An emergency pre-empting another plan starts its own L1 budget.
        if (e.data.plan.kind === "emergency" && ep.plan.kind !== "emergency") ep.l1 = 0;
        newPlan(ep, e.data.plan, e.data.fingerprint);
        ep.replans += 1;
        ep.staged = e.data.staged;
        ep.unplanned = undefined;
        ep.l2Since = undefined;
        break;
      case "recovery": {
        // An L1's hedge first (engine.ts planRung): an L2 right after the L1, its plan still to make.
        const l1First = e.data.level === "L2" && ep.unplanned === "L1" && ep.recoveries.at(-1)?.level === "L1";
        const rewind = (e.data.level === "L2" && !l1First) || e.data.level === "L3" || e.data.level === "L4";
        ep.recoveries.push(e.data);
        if (e.data.level === "L1") ep.l1 += 1;
        if (rewind) ep.rewind ??= e.data;
        if (rewind && ep.rewindCause === undefined) {
          const failed = e.data.step !== undefined ? steps.get(e.data.step)?.failed.at(-1) : undefined;
          const cause = failed && e.data.step !== undefined ? { step: e.data.step, attempt: failed.attempt } : ep.lastFailure;
          if (cause) ep.rewindCause = cause;
        }
        if (e.data.level === "L2" && ep.l2Since === undefined) ep.l2Since = (e.data.step !== undefined ? steps.get(e.data.step)?.first : undefined) ?? at;
        if (e.data.goal) ep.goal = e.data.goal;
        if (e.data.level === "L1" || e.data.level === "L3" || e.data.level === "L4") ep.unplanned = e.data.level;
        // L2's hedge-restoring steps are the episode's plan from then on (a rung's plan still to make waits for them).
        if (e.data.steps) {
          const plan: EpisodePlan = { kind: "hedge", cause: "hedge", steps: e.data.steps, reason: e.data.reason };
          newPlan(ep, plan, fingerprint(plan));
        }
        break;
      }
      case "halted":
        ep.halted = e.data;
        break;
      case "completed":
      case "aborted":
      case "aborted:drill": {
        const open = [...steps.values()].filter((s) => openIntents(s).length > 0);
        if (open.length > 0) fail(id, `${e.phase} while step ${open[0]!.index} has a key open`);
        ep.end = e.phase;
        ep.endedAt = at;
        if (e.phase === "aborted" && e.data.next) ep.next = e.data.next;
        if (e.phase === "aborted" && e.data.by) ep.endedBy = e.data.by;
        break;
      }
    }
  }
  ep.steps = [...steps.values()].sort((a, b) => a.index - b.index).map(({ at: _, first: __, ...s }) => s);
  ep.open = [...steps.values()].flatMap((s) =>
    openIntents(s).map((i): OpenAction => ({ episode: id, step: s.index, intent: i, attempt: s.intents[i]!.attempt, key: s.intents[i]!.key, since: s.at[i]! })),
  );
  ep.costUsd = ep.costs.reduce((a, c) => a + c.usd, 0);
  return ep;
}

function newPlan(ep: EpisodeState, plan: EpisodePlan, fp: string): void {
  ep.plan = plan;
  ep.fingerprint = fp;
  ep.planBase = ep.planned;
  ep.planned += plan.steps.length;
}

export const foldEpisode = fold satisfies FoldEpisode;

/**
 * The episode entries of the process's Journal: read (each parsed by episodeEntrySchema), folded, and appended (each
 * checked by the same schema before it is written, so a malformed entry is never journaled).
 */
export class EpisodeLog {
  constructor(readonly journal: Journal) {}

  /** Every episode id, oldest first. */
  ids(): string[] {
    return this.journal.actions(EPISODE_KIND).map((a) => a.id);
  }

  /** Every episode folded, newest first, folded as it is reached (the rules over history stop early). */
  *newestFirst(): Generator<EpisodeState> {
    for (const id of this.ids().reverse()) yield this.load(id);
  }

  /** Episodes not ended, oldest first. */
  openIds(): string[] {
    return this.journal.open(EPISODE_KIND).map((a) => a.id);
  }

  entries(id: string): EpisodeEntry[] {
    return (this.journal.action(id)?.steps ?? []).map((e) => episodeEntrySchema.parse(e));
  }

  load(id: string): EpisodeState {
    return fold(this.entries(id));
  }

  /** A new episode: its planned entry, fsynced. */
  begin(data: EpisodeData<"planned">): string {
    const id = Journal.newId(EPISODE_KIND);
    this.append(id, "planned", data);
    return id;
  }

  append<P extends EpisodePhase>(id: string, phase: P, data: EpisodeData<P>, index?: number): void {
    const end = (EPISODE_ENDS as readonly string[]).includes(phase);
    const step = index === undefined ? episodeStep(phase as "planned") : episodeStep(phase as "intent", index);
    // Checked as the journal would hold it, before anything is written.
    episodeEntrySchema.parse({ seq: 1, at: new Date(0).toISOString(), id, kind: EPISODE_KIND, step, ...(end ? { final: true } : {}), data: JSON.parse(JSON.stringify(data)) });
    if (end) this.journal.end(id, EPISODE_KIND, step, data as Record<string, unknown>);
    else this.journal.append(id, EPISODE_KIND, step, data as Record<string, unknown>);
  }

  end(id: string, phase: EpisodeEnd, data: EpisodeData<EpisodeEnd>): void {
    this.append(id, phase, data);
  }
}
