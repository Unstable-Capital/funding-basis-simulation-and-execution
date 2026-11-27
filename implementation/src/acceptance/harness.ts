/**
 * The acceptance harness (SERVICE-PLAN "P8a1 Acceptance harness" and "P8a2"): `lfa acceptance` as the supervisor of
 * stages L0–L8. The supervisor reads (the venues, the journal) and judges; every action is a child's (child.ts): a
 * phase's setup, its goal under the stage's overlay with its drill, recovery's goals, the spend cap's flatten.
 *
 * Two ways to run the children, the same stage data, plan check, assertions and records either way:
 * - supervised (P8a2, the live run; the scripted fork twin): the venue's `supervisor` (processes.ts). The supervisor
 *   never holds the journal's writer lock: each child is a process, `lfa acceptance --child --stage Lk --overlay <file>`,
 *   that takes it and ticks the engine until quiescent; a drilled kill SIGKILLs it and the supervisor starts a new one
 *   with the same overlay (the same config hash: the episode resumes). L5's re-centre is the unmodified daemon: `lfa run`
 *   with LFA_FAULTS and --drill stripped, stopped with SIGTERM once the journal shows it quiescent, before the
 *   supervisor does anything itself. `lfa run --emergency-only` watches the position whenever no child runs (W): between
 *   stages (it outlives the invocation: a reviewer reads each stage's record before the next `--only`), and within a
 *   stage through the supervisor's own reads (preconditions, plan checks, evidence, recovery's verdicts): it is stopped
 *   just before each child starts and started again just after the child ends (never between a drilled kill and its
 *   restart, which resumes the overlay's episode the watcher would abort). A supervisor that dies while a child runs
 *   leaves its episode under the overlay's hash: the child stops after its tick and starts the watcher, whose `lfa run`
 *   aborts it to `local` once its keys settle; one that dies while no child runs leaves the watcher watching; an
 *   interrupted one (Ctrl-C, SIGTERM, a terminal's hangup) stops the child after its tick and starts the watcher itself
 *   before it exits.
 * - in-process (a fork rehearsal; sim-world in the unit tests): runChild in this process, a drilled kill a
 *   SimulatedKill that rebuilds everything in-process (`restarted`), as a new child would.
 *
 * For each stage:
 * 1. Preconditions (preconditions.ts): the journal's writer lock (supervised: free or this run's watcher's; in-process:
 *    this run's), no key open, the expected state from the venue reads and the data directory, spend under the run's
 *    limit (spend.ts spendLimit), BTC moved < 1.5% in the hour; for a stage that starts at rest (L5, L6, L6b, L7a:
 *    StageSpec.startsAtRest), P.rest: goal run under the defaults plans nothing.
 * 2. Where those but P.rest hold, what goal run under the defaults would plan first is settled by children under the
 *    defaults, outside the stage's evidence (settlePending): before any stage from an open position, what an earlier
 *    stage left for it (an arrival of ours, or a hand-over to local: a stage interrupted after its transfer arrived, or
 *    whose open episode the watcher aborted), which the stage's plan check would see instead of the stage's plan; before
 *    one that starts at rest, anything (a re-centre a failed attempt of it left), until goal run plans nothing, bounded.
 *    Its spend is the run's (the cap checked before each child), not the stage's. Then the preconditions again.
 * 3. Each phase: its trigger (stages.ts: an overlay, an image, a fork price move, or the defaults) and its journaled
 *    setup (the operator's `lfa bridge`, a child); then the plan check before acting (expect.ts: kind, cause, step
 *    kinds, and the transfer's direction only when |excess| > minTransferUsd + fees). A mismatch stops the stage before
 *    it acts (`--from Lk` reruns it), recovering whatever an earlier phase left. A trigger that finds nothing to act on
 *    skips an optional phase (the "then the defaults" relevers); any other phase skipped ends the stage "skipped",
 *    never "pass": a stage that did nothing proves nothing.
 * 4. (Supervised) The watcher stopped; the plan check stale if an episode was journaled since it read (the watcher
 *    acted meanwhile): the phase stops before it acts. The phase's child, driving its goal to its end: its drill armed
 *    only with --drill (LFA_FAULTS = the phase's spec,
 *    LFA_FAULTS_SINCE = the journal's last seq at the stage's start: an earlier stage's firings and recoveries never
 *    consume or disarm it), restarted with the same overlay after a drilled kill; the stage deadline disarms its
 *    `reject until` faults and ends it. A phase marked `until: "episode"` (L6, L6b) stops at its first episode's end:
 *    the overlay is dropped at once.
 * 5. Assertions A1–A11 and the stage's own checks, from venue reads at the journaled prices (assertions.ts). Only
 *    readings that saw both venues are judged (createReadFresh hands back a venue's last reading when it cannot read
 *    it, flagged in `down`): retried, else the stage "could not be judged". The after-read is taken at or past the
 *    block of every withdrawal's mint (Circle's forwarded mint raises no read-your-writes floor of ours). A transfer the
 *    children left in flight is waited for (supervised: the watcher journals its arrival, awaitArrivals); one still in
 *    flight whose credit its destination already shows is counted there only, and A5 says so (creditedInFlight).
 * 6. The record, logs/acceptance-<ts>/Lk.json (record.ts).
 * 7. (Supervised) `lfa run --emergency-only` watching (waited for until it holds the journal), the position open,
 *    until the next stage; stopped when nothing is open.
 *
 * Every failure after the preconditions lands in the stage's record and its recovery, never in an exception: the
 * engine builds, the setup, the plan check's reading, a killed child's restart and the venue reads are each retried
 * (ENGINE_TRIES, backing off on the venue's clock) and then recorded as the phase's failure; anything else runStage
 * throws is recovered on the defaults by runAcceptance and recorded. A failed stage runs recovery (recover(): goal
 * local under the defaults, with the engine's invariants, an emergency and the hedge restore, first; flat when still
 * unsafe; the hedge restore alone when even flat fails), then the run stops; `--from` resumes.
 *
 * Spend is capped (spend.ts spendLimit: the run's maxSpendUsd, or what maxTotalSpendUsd leaves after every earlier
 * live run's spend, less the flatten reserve sized from the larger of the position and the run's full one: N5): at the
 * limit (checked by the child after every tick, by the supervisor at every look while `lfa run` runs a daemon phase,
 * and by the supervisor after every stage, whatever its status) the run stops and flattens, which the reserve pays for; the run is then "capped" and no stage
 * starts on it again. A run spans invocations: `--only Lk` continues the latest live run that is not complete (its
 * run.json keeps the run's starting equity and journal position, what earlier runs had spent, and what it has spent),
 * so the cap counts every stage of it, reruns included; a capped run, or one under another capital profile, is
 * refused, and a new run needs `--new-run --acknowledge-spend <usd>` with at least what the previous one spent, and
 * is refused once the runs' spend leaves no stage room under maxTotalSpendUsd (N4).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { formatUnits } from "viem";
import type { TransferRequest } from "../bridge/command.ts";
import type { Direction, Transfer } from "../bridge/types.ts";
import type { TransferCheck, ExecutorCheck } from "../check/position.ts";
import { errorLine } from "../chain/rpc.ts";
import type { CommandVenue, runFlat } from "../cli/engine-command.ts";
import type { Context } from "../cli/context.ts";
import { driveDefaults } from "../cli/engine-venue.ts";
import { deepMerge, parseConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { isSafe, startRebalances } from "../engine/safe.ts";
import { configHash, NO_FAULTS, type AcceptanceConfig, type EngineSnapshot, type Faults, type Goal, type ReadFresh } from "../engine/types.ts";
import { isKill } from "../exec/drill.ts";
import type { JournalRange } from "../execution-gaps/model.ts";
import { rebalancePolicy } from "../rebalance/policy.ts";
import type { Journal } from "../state/journal.ts";
import type { Targets } from "../strategy/targets.ts";
import { applyWaivers, assertStage, passed, result, type AssertionResult, type StageCheckInput, type TimingMode } from "./assertions.ts";
import { downOf, drillFaults, FAULTS_SINCE, readClean, retrying, runChild, spendCall, type ChildCall, type ChildResult } from "./child.ts";
import type { RunConfigs } from "./config.ts";
import {
  attempts,
  creditedInFlight,
  episodeSeq,
  episodesSince,
  finalPrices,
  journalSeq,
  latencies,
  quotesOf,
  stageWindows,
  trailSince,
  transfersSince,
  type PhaseRun,
  type StageEvidence,
  type SwapRecord,
  type TransferRun,
  type UnhedgedWindow,
} from "./evidence.ts";
import { checkPlan, expectTransfer, predictPlan } from "./expect.ts";
import { pendingSettle, planLine, preconditions, preflightChecks, quoteFee, SETTLE_EPISODES } from "./preconditions.ts";
import type { CapitalProfile } from "./profiles.ts";
import { recordDir, writeRecord } from "./record.ts";
import { costed, equityOf, feeEstimate, flattenReserve, limitDetail, spendLimit, spendOf, type Spend } from "./spend.ts";
import type { PhaseContext, StagePhase, StageSpec, TriggerMethod } from "./stages.ts";

/** The engine on the venue under one config, with what the commands print through. */
export interface StageEngine {
  ev: CommandVenue;
  /** The engine's reading (startReads around the raw one): what the plan check plans from. */
  readFresh: ReadFresh;
  report: Parameters<typeof runFlat>[2];
}

/** What the venue reads for A5, A6 and A8 beyond the engine's reading. */
export interface VenueExtras {
  /** The stage's transfers with what their destinations and Hyperliquid's ledger show (live), or as journaled. */
  transferChecks: TransferCheck[];
  /** The executor's history in the stage's blocks (A6), where it can be read. */
  executor?: ExecutorCheck;
  /** The executor's own balances (A8: it holds nothing between calls). */
  holdings?: { executorUsdc: number; executorCollateral: number };
  /** What could not be read (the transfers then as journaled): the stage is not judged as verified. */
  unread?: string;
}

/** How the harness runs a child: in this process (runChild), or as a process (a Supervisor's). */
export interface Children {
  /**
   * Run `call` to its end; `restarted`: a new child after a drilled kill of the previous one. `planCheckedAt`: a phase's
   * first child, the journal's last episode entry (evidence.ts episodeSeq) when its plan check read the venues: a
   * supervised child that could not start is not started again once an episode was journaled after it (the watcher
   * that ran meanwhile acted: the plan check no longer holds, W).
   */
  run(call: ChildCall, o: { restarted: boolean; planCheckedAt?: number }): Promise<ChildResult>;
}

/**
 * A supervised run's processes (P8a2, processes.ts): the children as processes, the unmodified daemon for L5, the
 * between-stage watcher, and the writer lock seen from outside.
 */
export interface Supervisor {
  children: Children;
  /**
   * P.lock: the journal's writer lock is free, or held by this run's watcher (stopped just before each child takes it);
   * not by `lfa run`, lfa.service, a child or any other writer.
   */
  lock(): AssertionResult;
  /** Stop the watcher, `lfa run --emergency-only` (SIGTERM, then wait for it to exit). What it did, for the record. */
  unwatch(): Promise<string>;
  /**
   * Have `lfa run --emergency-only` watch the position (it outlives this invocation): the one running is kept, else one
   * is started. `wait` (default true): until it holds the journal (a stage's end); false: started and recorded only
   * (between a stage's children: the next child stops it at once). `by`: who started it, for its record.
   */
  watch(o?: { wait?: boolean; by?: string }): Promise<string>;
  /**
   * A `daemon` phase: `lfa run` (LFA_FAULTS and --drill stripped) until the journal shows it quiescent after `fromSeq`,
   * then SIGTERM; stopped likewise once `spend` (the run's cap, as a child checks it) is reached, its result `capped`.
   */
  daemon(o: { fromSeq: number; deadline: number; spend?: { fromSeq: number; limitUsd: number } }): Promise<ChildResult>;
  /**
   * Look at the journal, reading only, every pollMs (its own pause) until `until()` holds or `ms` passed: whether it
   * holds. A transfer a stage's children left in flight is followed by the watcher meanwhile (its tick polls our
   * transfers and journals their arrival). At once once interrupted.
   */
  waitJournal(until: () => boolean, ms: number): Promise<boolean>;
}

/** Where a run acts: the live venues, a fork rehearsal of them, or (tests) sim-world. */
export interface AcceptanceVenue {
  readonly label: "live" | "rehearsal" | "sim";
  readonly live: boolean;
  /**
   * The time bounds its stages are judged by (assertions.ts TimingMode, K9); default: "fork" for a rehearsal, "live"
   * otherwise (the live venues, and sim-world at live speed).
   */
  readonly timing?: TimingMode;
  /** The data directory's journal (a rehearsal's own): in-process, this process its one writer; supervised, a read-only view of what the children write. */
  readonly journal: Journal;
  /** What runStart and runFlat take of the CLI's context. */
  readonly command: Pick<Context, "market" | "key" | "log" | "store" | "env" | "perp">;
  /** The hedge coin's maximum leverage on Hyperliquid (a candidate config's targets are derived with it). */
  readonly maxLeverage: number;
  /** The engine under `config` with `faults`; `restarted` after a drilled kill: everything in-process rebuilt. Its resizes are recorded in `swaps`. */
  engine(config: Config, faults: Faults, o: { restarted: boolean; swaps: SwapRecord[] }): Promise<StageEngine>;
  /** The operator's transfer (`lfa bridge`), a stage's setup: journaled as a bridge command, followed to its arrival. */
  transfer(se: StageEngine, request: TransferRequest): Promise<{ id: string; transfer?: Transfer }>;
  /** Forks: move every venue's price by `fraction` (the price kit). */
  movePrice?(fraction: number): Promise<void>;
  /** The hedge coin's move over the last hour (max/min − 1 of its 1-minute candles; 0 where nothing moves it but the harness). */
  btcMove1h(): Promise<number>;
  /** L0's probes of the venue itself: the executor verified (its routers allowed, Morpho's authorization), the swap service's /health, Iris reachable. */
  probes(): Promise<AssertionResult[]>;
  extras(se: StageEngine, since: { at: number; block: number }): Promise<VenueExtras>;
  /** Optional read-only sidecar, after stage recording and watcher restoration. Never changes assertions/status. */
  executionGaps?(record: StageRecord, recordDir: string, range: JournalRange): Promise<string>;
  /** The chain's block of an arrived withdrawal's mint (its destinationTx's receipt), where it can be read: the after-read waits for it. */
  arrivalBlock?(t: Transfer): Promise<number | undefined>;
  /** What A6 allows: the routers a resize may swap through, and how its quotes may be made (`via`); `recorded`: every resize's quote is recorded. */
  readonly swapRoutes: { allowList: string[]; via: string[]; recorded: boolean };
  /** Supervised (P8a2): the children are processes; absent, they run in this process. */
  readonly supervisor?: Supervisor;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Between ticks while waiting (driveGoal's pollMs). */
  readonly pollMs: number;
  /** The data directory's logs (records go under it, logs/acceptance-<ts>/). */
  readonly logsDir: string;
}

export interface RunOptions {
  stages: readonly StageSpec[];
  /** --drill: arm each stage's drill (LFA_FAULTS set per phase); without it the drill stages are refused. */
  drill: boolean;
  method: TriggerMethod;
  profile: CapitalProfile;
  /** The process's environment: an LFA_FAULTS of the operator's own is refused (the harness sets each phase's). */
  env: NodeJS.ProcessEnv;
  /**
   * Start a new run rather than continue the latest live one (default: continue it, so the spend cap spans reruns).
   * Refused live while that run is not complete unless `acknowledgeSpendUsd` is at least what it spent.
   */
  newRun?: boolean;
  /** --acknowledge-spend: what the operator acknowledges the previous run spent (see `newRun`). */
  acknowledgeSpendUsd?: number;
  print?: (line: string) => void;
  /** Each stage's evidence as it is judged (tests, tools). */
  onEvidence?: (stage: StageSpec, ev: StageEvidence, extras: VenueExtras, check: StageCheckInput) => void;
}

export type StageStatus = "pass" | "fail" | "skipped" | "refused";

export interface StageRecord {
  stage: string;
  title: string;
  proves: number[];
  status: StageStatus;
  reason?: string;
  method: TriggerMethod;
  profile: string;
  venue: AcceptanceVenue["label"];
  startedAt: string;
  endedAt: string;
  seconds: number;
  preconditions: AssertionResult[];
  /** What goal run under the defaults planned first, settled before the stage (settlePending): the run's spend, not the stage's evidence. */
  settled?: SettleRecord;
  phases: ReturnType<typeof phaseRecord>[];
  assertions: AssertionResult[];
  episodes: ReturnType<typeof attempts>;
  latencies: ReturnType<typeof latencies>;
  /** `credited`: in flight in the journal when judged, its credit already on its destination (evidence.ts creditedInFlight). */
  transfers: { id: string; direction: Direction; amountUsd: number; feeUsd: number; hlFeeUsd: number; status: string; seconds?: number; credited?: string }[];
  fees: { estimateUsd: number; stage: Spend; cumulative: Spend };
  prices: { journaled?: EngineSnapshot["prices"]; before?: EngineSnapshot["prices"]; after?: EngineSnapshot["prices"]; deltaP?: number };
  unhedged: UnhedgedWindow[];
  swaps: { kind: string; at: string; quotes: { aggregator: string; via: string; router: string; minAmountOut: string }[] }[];
  /** Supervised: the watcher stopped before the stage and restarted after it, the daemon spawned. */
  supervision?: string[];
  recovery?: RecoveryRecord;
  /** The spend cap stopped the run in or after this stage (why), and its flatten. */
  capped?: string;
  flatten?: RecoveryRecord;
  record?: string;
}

export interface RecoveryRecord {
  why: string;
  steps: { goal: string; outcome: string; reason: string }[];
  safe: boolean;
  reasons: string[];
}

/** What a stage settled first under the defaults (settlePending), for its record. */
export interface SettleRecord {
  /** What goal run under the defaults planned first (preconditions.ts pendingSettle). */
  why: string;
  /** Each child (goal run under the defaults until its episode ended): the plan it was started on, how it ended. */
  steps: { plan: string; outcome: string; reason: string }[];
  /** At rest after it (goal run under the defaults plans nothing): a stage that starts at rest only. */
  rest?: boolean;
  /** What it spent (costed over its journal window; the equity it lost, read before and after): the run's, not the stage's. */
  spend: Spend;
  /** Why it stopped short of what it settles, or never started. */
  stopped?: string;
  /** The run's spend cap stopped its child (runAcceptance flattens). */
  capped?: string;
}

export interface RunResult {
  dir: string;
  status: "pass" | "fail" | "stopped";
  reason?: string;
  records: StageRecord[];
  spend: Spend;
}

/** A run's anchor, kept in its run.json: the spend cap counts from here, across invocations. */
export interface RunAnchor {
  startedAt: number;
  startSeq: number;
  equityUsd: number;
  venue: AcceptanceVenue["label"];
  profile: string;
  method: TriggerMethod;
  stages: { stage: string; status: StageStatus; at: string }[];
  /** What the run had spent when its anchor was last saved. */
  spent?: Spend;
  /**
   * What the live runs before this one had spent when it started (each by its record, the one it followed as measured
   * then): the authorisation across runs (maxTotalSpendUsd) counts it with this run's spend (N4).
   */
  priorUsd?: number;
  /** L8 passed: the run is complete (the next invocation starts another). */
  complete?: string;
  /** The spend cap stopped it (why): no stage starts on it again, and a new run needs --new-run --acknowledge-spend. */
  capped?: string;
  /** The run this one followed under --new-run, and what the operator acknowledged it spent. */
  previous?: { dir: string; spentUsd: number; acknowledgedUsd: number; capped?: string };
}

/** Restarts after drilled kills, at most (each a new child). */
const MAX_RESTARTS = 5;

/** Drills, stages and methods the run refuses before anything is read (see RunOptions). */
export function refusals(o: Pick<RunOptions, "stages" | "drill" | "method" | "env">, venue: Pick<AcceptanceVenue, "movePrice" | "label">): string[] {
  const out: string[] = [];
  if (o.env.LFA_FAULTS) out.push("LFA_FAULTS is set: the harness arms each stage's own drill (with --drill); unset it");
  if (o.env[FAULTS_SINCE]) out.push(`${FAULTS_SINCE} is set: the harness sets it at each stage's start; unset it`);
  if (!o.drill) {
    const need = o.stages.filter((s) => s.phases.some((p) => p.drill?.required)).map((s) => s.id);
    if (need.length > 0) out.push(`${need.join(", ")} ${need.length === 1 ? "is a drill" : "are drills"} (a fault armed until recovery): run with --drill`);
  }
  if (o.method === "price" && !venue.movePrice) out.push(`--trigger price moves the price kit: a fork only (mode fork with the scripted price kit), not the ${venue.label} venue`);
  return out;
}

const isOpen = (s: EngineSnapshot) => s.policy.collateral > 0 || s.policy.short > 0;

/**
 * The children of an in-process run: runChild in this process on `venue`, its drill armed through the production
 * constructor with the environment a child process would get (LFA_FAULTS, LFA_FAULTS_SINCE, --drill); a drilled kill
 * (SimulatedKill) ends it "killed".
 */
export function inProcessChildren(venue: AcceptanceVenue, configs: RunConfigs, print?: (line: string) => void): Children {
  return {
    async run(call, o) {
      const sink = { ticks: [], swaps: [] } as Pick<ChildResult, "ticks" | "swaps">;
      try {
        const faults = call.drill ? drillFaults({ LFA_FAULTS: call.drill.spec, [FAULTS_SINCE]: String(call.drill.since) }, ["--drill"], venue.journal) : NO_FAULTS;
        return await runChild(venue, configs, call, { faults, restarted: o.restarted, sink, ...(print && { print }) });
      } catch (err) {
        if (isKill(err)) return { exit: "killed", error: errorLine(err), ...sink };
        return { exit: "done", outcome: "failed", error: errorLine(err), ...sink };
      }
    },
  };
}

/** Run the selected stages on `venue` (see the module comment). */
export async function runAcceptance(venue: AcceptanceVenue, configs: RunConfigs, o: RunOptions): Promise<RunResult> {
  const print = o.print ?? ((line: string) => console.log(line));
  const refused = refusals(o, venue);
  // The profile's overrides are part of the run's configs (cli/acceptance.ts merges them into the base): refused otherwise.
  if (configHash(parseConfig(deepMerge(configs.raw, o.profile.config))) !== configHash(configs.base)) refused.push(`the run's configs were not built with the $${o.profile.name} profile's overrides`);
  if (refused.length > 0) throw new Error(`acceptance refused: ${refused.join("; ")}`);
  const swaps: SwapRecord[] = [];
  /** The children as started (the phases' own, restarted after a drilled kill); `watched` around each one-shot child. */
  const raw = venue.supervisor?.children ?? inProcessChildren(venue, configs, print);
  const watched = (notes: string[]): Children => (venue.supervisor ? watchedChildren(venue.supervisor, notes, print) : raw);
  // Nothing has acted yet: a failure to build or read here only stops the run. This engine only reads.
  const base = await retrying(venue, "the engine under the defaults", () => venue.engine(configs.base, NO_FAULTS, { restarted: false, swaps: [] }), { print });
  const readBase = () => base.ev.readRaw({ staged: NO_STAGED });
  let last = await readClean(venue, readBase);
  if (downOf(last)) throw new Error(`acceptance: the venues cannot be read (${downOf(last)}): nothing started`);
  /** A reading of both venues now, or undefined (the last good one stays `last`). */
  const tryRead = async (): Promise<EngineSnapshot | undefined> => {
    const s = await readClean(venue, readBase).catch(() => undefined);
    if (!s || downOf(s)) return undefined;
    return (last = s);
  };

  // The run: the latest live one not complete continued (the spend cap spans --only invocations), else a new one.
  const slippageBps = configs.base.execution.slippageBps;
  /** The run's full position per leg on `equityUsd` (both legs at the defaults' leverage): what a stage may grow it to. */
  const fullLeg = (equityUsd: number) => equityUsd * base.ev.targets.leverage;
  const opened = openRun(venue, o, journalSeq(venue.journal), last, configs.acceptance, flattenReserve(configs.acceptance, last, slippageBps, { fullLegUsd: fullLeg(equityOf(last)) }));
  const { dir, anchor } = opened;
  const priorUsd = anchor.priorUsd ?? (venue.label === "live" ? olderRunsUsd(venue.logsDir, dir) : 0);
  const fullLegUsd = fullLeg(anchor.equityUsd);
  /** The flatten reserve on the position `snap` shows (default the last reading), or on the run's full one when more (N5). */
  const reserveAt = (snap?: EngineSnapshot) => flattenReserve(configs.acceptance, snap ?? last, slippageBps, { fullLegUsd });
  /** The run's spend limit on the position `snap` shows (default the last reading): spend.ts spendLimit. */
  const limits = (snap?: EngineSnapshot) => ({ priorUsd, reserveUsd: reserveAt(snap), sizedAt: `on the larger of the position now and the run's full one (≈ $${fullLegUsd.toFixed(0)} per leg)` });
  const limitAt = (snap?: EngineSnapshot) => spendLimit(configs.acceptance, limits(snap));
  print(`Acceptance ${opened.continued ? "run continued" : "run"}: ${dir} (${venue.label}${venue.supervisor ? ", supervised: each child a process" : ""}, method ${o.method}, capital profile $${o.profile.name}; spend cap ${configs.acceptance.maxSpendUsd} USD${priorUsd > 0 ? `, ${(configs.acceptance.maxTotalSpendUsd - priorUsd).toFixed(2)} left of the ${configs.acceptance.maxTotalSpendUsd} authorised across runs` : ""}; stops at ${limitDetail(configs.acceptance, limits())})`);
  if (anchor.previous) print(`  (after ${anchor.previous.dir}, which spent ${anchor.previous.spentUsd.toFixed(2)} USD: acknowledged ${anchor.previous.acknowledgedUsd.toFixed(2)})`);
  // Supervised (W): an open position is watched from the start, the run's own reads included (the watcher left by the
  // last invocation is kept; none is started beside another writer, which P.lock then refuses).
  if (venue.supervisor && isOpen(last) && venue.supervisor.lock().status === "pass") {
    const note = await venue.supervisor.watch({ wait: false, by: "the supervisor, at the run's start" });
    if (!/keeps watching/.test(note)) print(`  ${note}`);
  }
  const records: StageRecord[] = [];
  // Costed from the journal; the equity loss only on a reading of both venues, a transfer whose credit its destination
  // already shows counted there only (`credited`: default as our journaled readings show it).
  const spendNow = (snap?: EngineSnapshot, credited?: ReadonlyMap<string, string>): Spend => spendOf(costed(episodesSince(venue.journal, anchor.startSeq), transfersSince(venue.journal, anchor.startSeq)), snap ? anchor.equityUsd - equityAt(venue.journal, snap, credited) : 0);
  const saveAnchor = () => writeRecord(dir, "run", anchor);

  let status: RunResult["status"] = "pass";
  let reason: string | undefined;
  /** Supervised: the reading the last stage's end was judged on (the watcher kept or stopped by it): the run's end. */
  let ended: EngineSnapshot | undefined;
  let endedAny = false;
  for (const stage of o.stages) {
    const cannot = o.profile.cannot[stage.id];
    if (cannot) {
      const r: StageRecord = { ...emptyRecord(stage, o, venue, venue.now(), last.prices), status: "skipped", reason: `cannot run at $${o.profile.name}: ${cannot}` };
      records.push(r);
      r.record = writeRecord(dir, stage.id, r);
      print(`${stage.id} skipped: ${cannot}`);
      continue;
    }
    print(`\n=== ${stage.id} ${stage.title} ===`);
    const startedAt = venue.now();
    let evidenceFromSeq: number | undefined;
    if (venue.executionGaps) {
      try { evidenceFromSeq = journalSeq(venue.journal); }
      catch { print("  execution evidence scope unavailable; sidecar deferred and stage behavior unchanged"); }
    }
    let r: StageRecord;
    const supervision: string[] = [];
    const children = watched(supervision);
    try {
      r = await runStage({ venue, configs, o, stage, base, children, raw, swaps, anchor, spendNow, priorUsd, reserveAt, limitAt, print, supervision });
    } catch (err) {
      // runStage records every failure after its preconditions; anything else lands here: recovered on the defaults
      // as if the stage stopped part-way, recorded, and the run stops.
      print(`  the harness failed in ${stage.id}: ${errorLine(err)}`);
      const why = `the harness failed in ${stage.id}: ${errorLine(err)}`;
      // Supervised: the watcher on again, if the failure came between its stop and a child's start.
      if (venue.supervisor) await afterChild(venue.supervisor, supervision, print);
      r = { ...emptyRecord(stage, o, venue, startedAt, last.prices), status: "fail", reason: why, endedAt: new Date(venue.now()).toISOString(), recovery: await recover(venue, configs, children, print, why, { partway: true }) };
    }
    records.push(r);
    anchor.stages.push({ stage: stage.id, status: r.status, at: r.endedAt });
    for (const a of [...r.preconditions, ...r.assertions]) if (a.status === "fail" || a.status === "waived") print(`  ${a.status === "fail" ? "✗" : "~"} ${a.id}: ${a.detail}`);
    print(`${stage.id} ${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""}`);

    // The spend cap after every stage, whatever its status (a stage refused by P.spend included): stop and flatten.
    const snap = await tryRead();
    const spend = spendNow(snap);
    anchor.spent = spend;
    if (r.capped || spend.usd >= limitAt(snap)) {
      const why = r.capped ?? `spend ${spend.usd.toFixed(2)} USD (costed ${spend.costedUsd.toFixed(2)}, loss ${spend.lossUsd.toFixed(2)}) reached the run's limit: ${limitDetail(configs.acceptance, limits(snap))}`;
      // A reading that failed may hide an open position: flattened all the same.
      const open = snap === undefined || isOpen(snap);
      if (open) r.flatten = await flatten(venue, configs, children, print, `the spend cap: ${why}`);
      r.capped = why;
      status = "stopped";
      reason = `spend cap reached in ${stage.id}: ${why}; ${r.flatten ? `flattened (${r.flatten.safe ? "safe" : "NOT safe: see the record"})` : "nothing open to flatten"}. The run is capped: no stage starts on it again (a new run needs --new-run --acknowledge-spend)`;
      anchor.capped = reason;
      anchor.spent = spendNow(await tryRead());
    }
    // Supervised: the position watched until the next stage (P8a2 step 8) whenever a leg may be open (the watcher the
    // last child's end started, waited for until it holds the journal); stopped when nothing is open.
    if (venue.supervisor) {
      const end = await tryRead();
      ended = end;
      endedAny = true;
      if (end === undefined || isOpen(end)) supervision.push(await venue.supervisor.watch().catch((err: unknown) => `THE POSITION IS NOT WATCHED: \`lfa run --emergency-only\` could not be started (${errorLine(err)}): start it by hand`));
      else supervision.push(`nothing open: ${await venue.supervisor.unwatch().catch((err: unknown) => `the watcher could not be stopped (${errorLine(err)})`)}`);
      for (const line of supervision.slice(-1)) print(`  ${line}`);
    }
    if (supervision.length > 0) r.supervision = supervision;
    r.record = writeRecord(dir, stage.id, r);
    print(`  record: ${r.record}`);
    // Post-execution evidence never delays restoring the watcher or the spend-cap flatten above.
    if (venue.executionGaps && evidenceFromSeq !== undefined) {
      const lastRead = endedAny ? ended : snap;
      const protectedPosition = venue.supervisor && !supervision.at(-1)?.includes("THE POSITION IS NOT WATCHED");
      if ((lastRead && !isOpen(lastRead)) || protectedPosition) {
        try { print(`  execution evidence: ${await venue.executionGaps(r, dir, { fromSeqExclusive: evidenceFromSeq, toSeqInclusive: journalSeq(venue.journal) })}`); }
        catch { print("  execution evidence unavailable; stage result unchanged (use lfa execution-gaps to retry read-only)"); }
      } else print("  execution evidence deferred: restore position supervision first");
    }
    if (anchor.capped) {
      saveAnchor();
      break;
    }
    if (r.status === "pass") {
      if (stage.id === "L8") anchor.complete = "L8 passed: the run is complete";
      saveAnchor();
      continue;
    }
    status = r.status === "fail" ? "fail" : "stopped";
    reason = r.status === "skipped" ? `${stage.id} skipped: ${r.reason}` : `${stage.id} ${r.status}: ${r.reason ?? "see its record"}; rerun with --from ${stage.id}`;
    saveAnchor();
    break;
  }
  writeRecord(dir, "summary", { status, reason, stages: records.map((r) => ({ stage: r.stage, status: r.status, reason: r.reason, record: r.record })), ...(o.profile.gaps?.length && { notProven: o.profile.gaps }) });
  for (const g of o.profile.gaps ?? []) print(`NOT PROVEN at $${o.profile.name}: ${g}`);
  const end = endedAny ? ended : await tryRead();
  return { dir, status, ...(reason && { reason }), records, spend: spendNow(end) };
}

interface StageDeps {
  venue: AcceptanceVenue;
  configs: RunConfigs;
  o: RunOptions;
  stage: StageSpec;
  /** The supervisor's own engine under the defaults: it only reads. */
  base: StageEngine;
  /** One-shot children (the settle, a setup, recovery's): supervised, the watcher stopped before and started after each. */
  children: Children;
  /** The children as started: a phase's, whose restarts after a drilled kill follow at once (runStage stops and starts the watcher around them all). */
  raw: Children;
  swaps: SwapRecord[];
  anchor: RunAnchor;
  /** The run's spend on `snap` (`credited`: its in-flight transfers whose credit shows; default from the journal). */
  spendNow(snap?: EngineSnapshot, credited?: ReadonlyMap<string, string>): Spend;
  /** What earlier live runs spent (N4). */
  priorUsd: number;
  /** The flatten reserve on the position `snap` shows, or on the run's full one when more (spend.ts flattenReserve, N5). */
  reserveAt(snap?: EngineSnapshot): number;
  /** The run's spend limit on the position `snap` shows (spend.ts spendLimit, less reserveAt). */
  limitAt(snap?: EngineSnapshot): number;
  print(line: string): void;
  /** What the supervisor did around the stage (supervised runs). */
  supervision: string[];
}

async function runStage(d: StageDeps): Promise<StageRecord> {
  const { venue, configs, o, stage, children } = d;
  const startedAt = venue.now();
  // Supervised: the watcher keeps watching through the stage's reads (W); it is stopped only just before each child.
  const readBase = () => d.base.ev.readRaw({ staged: NO_STAGED });
  const done = (r: StageRecord): StageRecord => ({ ...r, endedAt: new Date(venue.now()).toISOString(), seconds: (venue.now() - startedAt) / 1000 });
  const unread = (err: unknown, settled?: SettleRecord) => done({ ...emptyRecord(stage, o, venue, startedAt), status: "refused", reason: `the venues could not be read (${errorLine(err)}): nothing done${settled ? " after the settle (see `settled`)" : ""}`, ...(settled && { settled }) });
  let before: EngineSnapshot;
  try {
    before = await readClean(venue, readBase);
  } catch (err) {
    return unread(err);
  }
  const targets = d.base.ev.targets;
  const preOn = async (snap: EngineSnapshot) =>
    preconditions({
      stage,
      journal: venue.journal,
      snap,
      targets,
      config: configs.base,
      acceptance: configs.acceptance,
      spend: d.spendNow(downOf(snap) ? undefined : snap),
      priorUsd: d.priorUsd,
      reserveUsd: d.reserveAt(snap),
      btcMove1h: await venue.btcMove1h().catch(() => Number.NaN),
      ...(venue.live && { state: venue.command.store.load() }),
      ...(venue.supervisor && { lock: venue.supervisor.lock() }),
    });
  let pre = await preOn(before);
  // What goal run under the defaults would plan first (a pending arrival or hand-over; before a stage that starts at
  // rest, anything): settled by children under the defaults, outside the stage's evidence, once every other
  // precondition holds; then the preconditions again, P.rest among them.
  const settle = await settlePending(d, readBase, before, pre, startedAt + configs.acceptance.stageDeadlineSeconds * 1000);
  const settled = settle?.record;
  if (settle?.after) {
    before = settle.after;
    pre = await preOn(before);
  } else if (settled && settled.steps.length > 0) {
    try {
      before = await readClean(venue, readBase);
    } catch (err) {
      return unread(err, settled);
    }
    pre = await preOn(before);
  }
  const fromSeq = journalSeq(venue.journal);
  const swapsFrom = d.swaps.length;
  const rec = (status: StageStatus, extra: Partial<StageRecord> = {}): StageRecord => done({ ...emptyRecord(stage, o, venue, startedAt, before.prices), status, preconditions: pre, ...(settled && { settled }), ...extra });
  if (settled?.capped) return rec("refused", { reason: `the settle under the defaults reached the run's spend cap: ${settled.capped}`, capped: settled.capped });
  if (!passed(pre)) return rec("refused", { reason: `preconditions: ${pre.filter((x) => x.status === "fail").map((x) => x.id).join(", ")}` });

  if (stage.readOnly) {
    const probes = await venue.probes().catch((err: unknown) => [result("L0.probes", false, `the venue's probes failed: ${errorLine(err)}`)]);
    const checks = [...(await preflightChecks({ snap: before, profile: o.profile, config: configs.base, quote: (usd, dir) => quoteFee(d.base.ev.bridge, usd, dir), signer: () => d.base.ev.hl.checkSigner() })), ...probes];
    return rec(passed(checks) ? "pass" : "fail", { assertions: checks, ...(passed(checks) ? {} : { reason: `preflight: ${checks.filter((x) => x.status === "fail").map((x) => x.id).join(", ")}` }) });
  }

  // The stage's own deadline counts from when it starts acting (a settle before it had its own, from the stage's start).
  const deadline = venue.now() + configs.acceptance.stageDeadlineSeconds * 1000;
  // The run's limit on the position the stage starts from (its flatten reserve sized from it, or from the run's full
  // position when more: N5, so a stage that grows the position keeps what closing it may cost).
  const spend = spendCall(d.anchor.startSeq, d.limitAt(before));
  const phases: PhaseRun[] = [];
  const phaseTargets: Targets[] = [];
  let endConfig = configs.base;
  const overlaid = (c: Config) => (stage.endAt === "none" ? configs.base : c);
  /** A phase that ended other than planned (the stage stops; recovered if it acted). */
  let failure: string | undefined;
  /** A non-optional phase nothing triggered: the stage proves nothing. */
  let skipped: string | undefined;
  /** The spend cap stopped a child (runAcceptance flattens). */
  let capped: string | undefined;
  /** A drilled kill's child was never restarted: recovery's first child rebuilds everything in-process. */
  let rebuild = false;
  /** Readings that never saw both venues: the stage is not judged on cached legs. */
  const unjudged: string[] = [];
  for (const [index, phase] of stage.phases.entries()) {
    // The stage deadline ends it between phases too (a phase started past it would still tick once).
    if (venue.now() >= deadline) {
      failure = `the stage deadline (${configs.acceptance.stageDeadlineSeconds} s) passed before "${phase.name}"`;
      break;
    }
    let snap: EngineSnapshot;
    try {
      snap = await readClean(venue, readBase);
    } catch (err) {
      failure = `${phase.name}: the venues could not be read before it (${errorLine(err)})`;
      break;
    }
    if (downOf(snap)) {
      failure = `${phase.name}: a venue could not be read before it (${downOf(snap)}): its trigger is not computed on a cached leg`;
      break;
    }
    const c: PhaseContext = { method: o.method, profile: o.profile, configs, snap, targets, policy: rebalancePolicy(configs.base, targets), maxLeverage: venue.maxLeverage };
    const trigger = phase.trigger?.(c) ?? { note: "the defaults" };
    const goal = phase.goal(c);
    const config = configs.with(trigger.overlay);
    const run: PhaseRun = {
      name: phase.name,
      goal,
      config,
      configHash: configHash(config),
      ...(trigger.overlay && { overlay: trigger.overlay }),
      trigger: trigger.note,
      ...(trigger.move !== undefined && { move: trigger.move }),
      fromSeq: journalSeq(venue.journal),
      toSeq: journalSeq(venue.journal),
      episodes: [],
      startedAt: venue.now(),
      endedAt: venue.now(),
      ticks: [],
      outcome: "skipped",
      restarts: [],
      before: snap,
    };
    phases.push(run);
    if (trigger.skip) {
      phaseTargets.push(targets);
      run.trigger = `${trigger.note}: skipped (${trigger.skip})`;
      d.print(`  ${phase.name}: skipped (${trigger.skip})${phase.optional ? "" : ": the stage proves nothing without it"}`);
      if (phase.optional) continue;
      skipped = `${phase.name}: ${trigger.skip}`;
      break;
    }
    const drill = phase.drill && o.drill ? phase.drill.spec : undefined;
    if (drill) run.drill = drill;
    else if (phase.drill) run.undrilled = `${phase.drill.spec} not armed (no --drill)`;
    const label = `${stage.id} phase ${index + 1}`;
    const finish = () => {
      run.toSeq = journalSeq(venue.journal);
      run.endedAt = venue.now();
      run.episodes = venue.journal.actions("episode").filter((a) => a.steps[0]!.seq > run.fromSeq && a.steps[0]!.seq <= run.toSeq).map((a) => a.id);
    };
    // The supervisor's reading engine under the phase's config, the journaled setup (a child), the price move (forks),
    // then the plan check before anything acts.
    let se: StageEngine;
    /** The journal's last episode entry when the plan check read the venues: one after it, and the check is stale. */
    let checkedAt = 0;
    try {
      se = await retrying(venue, "the phase's engine", () => venue.engine(config, NO_FAULTS, { restarted: false, swaps: [] }), { deadline, print: d.print });
      phaseTargets.push(se.ev.targets);
      endConfig = overlaid(config);
      d.print(`  ${phase.name} — ${trigger.note}${drill ? ` · drill ${drill}` : ""}`);
      if (phase.setup) {
        const { bridge } = phase.setup(c);
        const s = await children.run({ label: `${label} setup`, ...(trigger.overlay && { overlay: trigger.overlay }), run: { setup: { to: bridge.to, usd: bridge.usd } }, fromSeq: run.fromSeq, deadline, spend, configHash: run.configHash }, { restarted: false });
        if (s.exit !== "done" || s.outcome !== "idle") throw new Error(s.error ?? `the setup ${s.exit === "killed" ? "was killed" : `ended ${s.outcome}`}`);
        const t = s.transfer;
        run.setup = `lfa bridge --to ${bridge.to} --usd ${bridge.usd}: ${t?.transfer ? `transfer ${t.transfer.id} ${t.transfer.status}` : "nothing sent"}`;
        if (t?.transfer) run.setupTransfer = t.transfer.id;
      }
      if (trigger.move !== undefined) await venue.movePrice!(trigger.move);
      checkedAt = episodeSeq(venue.journal);
      const fresh = await readClean(venue, () => se.readFresh({ staged: NO_STAGED, goal }));
      if (downOf(fresh)) throw new Error(`a venue could not be read for the plan check (${downOf(fresh)}): no plan is checked on a cached leg`);
      const policy = rebalancePolicy(config, se.ev.targets);
      run.predicted = predictPlan(goal, fresh, { config, targets: se.ev.targets, policy, journal: venue.journal });
      const expected = phase.expect(c);
      const transfer = expectTransfer(expected.transfer, fresh, { config, targets: se.ev.targets, policy, rebalance: startRebalances(new EpisodeLog(venue.journal).newestFirst()) });
      run.check = checkPlan(expected, run.predicted, transfer, { snapshot: fresh, policy });
      d.print(`    plan: ${run.predicted.kind}${run.predicted.cause ? `/${run.predicted.cause}` : ""} [${run.check.steps.join(", ")}] · ${transfer.reason}${run.check.ok ? "" : ` · MISMATCH: ${run.check.problems.join("; ")}`}`);
    } catch (err) {
      run.outcome = "failed";
      run.error = errorLine(err);
      failure = `${phase.name}: ${run.error}`;
      finish();
      break;
    }
    if (!run.check.ok) {
      run.outcome = "mismatch";
      failure = `${phase.name}: the plan did not match before acting (${run.check.problems.join("; ")})`;
      break;
    }
    // The child: the goal driven to its end, a new one with the same overlay after a drilled kill. A daemon phase,
    // supervised, is `lfa run` itself.
    const call: ChildCall = {
      label,
      ...(trigger.overlay && { overlay: trigger.overlay }),
      run: { goal, ...(phase.until && { until: phase.until }) },
      ...(drill && { drill: { spec: drill, since: fromSeq } }),
      fromSeq: run.fromSeq,
      deadline,
      spend,
      configHash: run.configHash,
    };
    if (phase.daemon && venue.supervisor) {
      d.supervision.push(`${label}: \`lfa run\` (the unmodified daemon, LFA_FAULTS and --drill stripped) until quiescent, then SIGTERM`);
      run.unrecorded = "lfa run quotes and signs its own resizes: no quote is recorded (A6 judges them on the executor's history)";
    }
    // Supervised (W): the watcher stopped just before the phase's child (or `lfa run`) and started again just after it,
    // never between a drilled kill and its restart; the plan check stands only if nothing acted since it read.
    if (venue.supervisor) {
      const refused = await beforeChild(venue.supervisor, d.supervision, d.print);
      const now = episodeSeq(venue.journal);
      const stale = refused ?? (now !== checkedAt ? `an episode was journaled since the plan check read the venues (seq ${checkedAt} → ${now}: the watcher acted meanwhile), so its plan may not be the engine's now` : undefined);
      if (stale) {
        await afterChild(venue.supervisor, d.supervision, d.print);
        run.outcome = "failed";
        run.error = `not started: ${stale}`;
        failure = `${phase.name}: ${run.error}`;
        finish();
        break;
      }
    }
    let killed: string | undefined;
    try {
      for (let restarts = 0; ; restarts++) {
        const r = phase.daemon && venue.supervisor ? await venue.supervisor.daemon({ fromSeq: run.fromSeq, deadline, spend }) : await d.raw.run(call, { restarted: restarts > 0, ...(restarts === 0 && { planCheckedAt: checkedAt }) });
        run.ticks.push(...r.ticks);
        d.swaps.push(...r.swaps);
        if (r.exit === "killed") {
          killed = r.error ?? "killed";
          if (restarts >= MAX_RESTARTS) {
            run.outcome = "failed";
            run.error = `killed ${restarts + 1} times`;
            rebuild = true;
            break;
          }
          run.restarts.push({ at: venue.now(), reason: killed, configHash: run.configHash });
          d.print(`    child killed (${killed}): restarted with the same overlay (config ${run.configHash.slice(0, 12)})`);
          continue;
        }
        run.outcome = r.outcome ?? "failed";
        if (r.error) run.error = r.error;
        if (r.capped) capped = r.capped;
        if (r.configHash !== undefined && r.configHash !== run.configHash) {
          run.outcome = "failed";
          run.error = `the child ran under config ${r.configHash.slice(0, 12)}, not the phase's ${run.configHash.slice(0, 12)}`;
        }
        if (killed !== undefined && r.started === false) {
          run.error = `killed (${killed}), and the child could not be rebuilt: ${r.error}`;
          rebuild = true;
        }
        break;
      }
    } finally {
      if (venue.supervisor) await afterChild(venue.supervisor, d.supervision, d.print);
    }
    finish();
    if (trigger.move !== undefined && trigger.restore) {
      try {
        await venue.movePrice!(1 / (1 + trigger.move) - 1);
        run.trigger = `${run.trigger} (price moved back)`;
      } catch (err) {
        run.trigger = `${run.trigger} (the price could not be moved back: ${errorLine(err)})`;
      }
    }
    try {
      run.after = await readClean(venue, () => se.ev.readRaw({ staged: NO_STAGED }));
      if (downOf(run.after)) unjudged.push(`after "${phase.name}": ${downOf(run.after)}`);
    } catch (err) {
      unjudged.push(`after "${phase.name}": ${errorLine(err)}`);
    }
    if (capped || run.outcome !== phase.outcome) {
      failure = capped ? `${phase.name}: the spend cap: ${capped}` : `${phase.name}: ended ${run.outcome}${run.error ? ` (${run.error})` : ""}, expected ${phase.outcome}`;
      break;
    }
  }

  // Supervised: a transfer the stage sent still in flight in the journal when its children ended (a phase that stopped
  // part-way after sending it: L5's image, aborted) is followed by the watcher, which journals its arrival; the
  // supervisor waits for that, reading only (it never holds the journal, so never asks the bridge, whose status()
  // writes), rather than judge it in flight while its destination already shows the credit (L5 live: Hyperliquid showed
  // it ≈ 12 s before Iris reported it). One still in flight after the wait is judged as the venues show it (below).
  if (venue.supervisor) await awaitArrivals(venue.supervisor, venue, fromSeq, d.supervision, d.print);

  // The evidence, from the journal and the venues; the after-read at or past every withdrawal's mint.
  const toSeq = journalSeq(venue.journal);
  const trail = trailSince(venue.journal, fromSeq, toSeq);
  const minBlock = await arrivalsBlock(venue, transfersSince(venue.journal, fromSeq, toSeq));
  let after = before;
  try {
    after = await readClean(venue, () => d.base.ev.readRaw({ staged: NO_STAGED, ...(minBlock !== undefined && { minBlock }) }));
    if (downOf(after)) unjudged.push(`the stage's after-read${minBlock !== undefined ? ` (at block ${minBlock} or later, a withdrawal's mint)` : ""}: ${downOf(after)}`);
  } catch (err) {
    unjudged.push(`the stage's after-read: ${errorLine(err)}`);
  }
  // The stage's transfers as the journal has them now (an arrival journaled meanwhile included).
  const transfers = transfersSince(venue.journal, fromSeq, toSeq);
  const fp = finalPrices(trail);
  const ev: StageEvidence = { phases, episodes: episodesSince(venue.journal, fromSeq, toSeq), trail, transfers, swaps: d.swaps.slice(swapsFrom), before, after, ...(fp && { finalPrices: fp }) };
  let extras: VenueExtras;
  let partialExtras: VenueExtras | undefined;
  try {
    // Live wiring preserves partial evidence on a failed read by returning `unread`, rather than throwing. Retry
    // these reads too, without re-entering a child or repeating a stage action. An exhausted read stays unverified.
    extras = await retrying(venue, "the venues' transfer and executor reads", async () => {
      const read = await venue.extras(d.base, { at: startedAt, block: before.prices.block });
      const executor = read.executor ?? partialExtras?.executor;
      const holdings = read.holdings ?? partialExtras?.holdings;
      // Preserve available diagnostics if a later failed read is poorer. `unread` still fails R.extras; a complete
      // successful read returns below as-is, and never borrows these earlier holdings/history to pass verification.
      partialExtras = { ...read, ...(executor && { executor }), ...(holdings && { holdings }) };
      if (read.unread !== undefined) throw new Error(read.unread);
      return read;
    }, { print: d.print, tries: 3 });
  } catch (err) {
    extras = { ...(partialExtras ?? { transferChecks: transfers.map((t) => ({ transfer: t.transfer })) }), unread: errorLine(err) };
  }
  const estimateUsd = feeEstimate(trail, ev.transfers);
  const judged = unjudged.length === 0;
  // A transfer the after-read counts in flight whose credit its destination already shows (the journal's arrival lags
  // the venue's credit) is counted there only, and A5 says so: by the venues' own record of what it delivered (the
  // live extras: a deposit's credit in Hyperliquid's ledger), else by our journaled readings (creditedInFlight).
  const received = new Map(extras.transferChecks.flatMap((c) => (c.receivedUsd !== undefined ? [[c.transfer.id, c.receivedUsd] as const] : [])));
  const credited = creditedInFlight(venue.journal, after, received);
  for (const [id, how] of credited) d.print(`    transfer ${id} is in flight in the journal, its credit already on its destination (${how}): counted once, there`);
  const stageSpend = spendOf(costed(ev.episodes, ev.transfers), judged ? equityAt(venue.journal, before) - equityOf(after, { credited }) : 0);
  const cumulative = d.spendNow(judged ? after : undefined, credited);
  // A partial rewind's end (L7a) is judged under the defaults: its overlay is dropped once local completes.
  const endTargets = stage.endAt === "none" ? targets : (phaseTargets.at(-1) ?? targets);
  const market = configs.base.markets[configs.base.strategy.market]!;
  // A rehearsal on a fork is judged by the fork's time bounds (K9: anvil fetches remote state for every block), the
  // live venues and sim-world (live speed) by the plan's.
  const check: StageCheckInput = { timing: venue.timing ?? (venue.label === "rehearsal" ? "fork" : "live"), stage, ev, targets, engine: configs.base.engine, acceptance: configs.acceptance, maxNetDeltaRatio: configs.base.monitor.maxNetDeltaRatio, phaseTargets, cumulative, ...(extras.holdings && { holdings: extras.holdings }) };
  let assertions: AssertionResult[];
  if (!judged) {
    assertions = [result("R.reads", false, `could not be judged: ${unjudged.join("; ")}: no leg read from an earlier reading is judged; read the venues (npm run status), then judge this record by hand or rerun`)];
  } else {
    assertions = applyWaivers(
      assertStage({
        stage,
        ev,
        endTargets,
        endConfig,
        transferChecks: extras.transferChecks,
        transfersRead: extras.unread === undefined,
        credited,
        expectedTransfers: expectedTransfers(stage.phases, phases),
        swaps: { allowList: venue.swapRoutes.allowList, via: venue.swapRoutes.via, recorded: venue.swapRoutes.recorded, maxOracleDeviationBps: configs.base.execution.maxOracleDeviationBps, collateralDecimals: market.collateral.decimals, loanDecimals: market.loan.decimals, oracle: (ev.finalPrices ?? after.prices).oracle, ...(extras.executor && { executor: extras.executor }) },
        ...(extras.holdings && { holdings: extras.holdings }),
        spend: { stage: stageSpend, cumulative, estimateUsd },
        check,
      }),
      o.profile.waive,
    );
    if (extras.unread) assertions.push(result("R.extras", false, `the venues' transfer and executor reads failed (${extras.unread}): A5's arrivals and fees and A6's executor history are as journaled, not verified on the venues`));
  }
  o.onEvidence?.(stage, ev, extras, check);
  const acted = ev.episodes.length > 0 || ev.transfers.length > 0;
  const ok = !failure && !skipped && !capped && passed(assertions);
  const waived = assertions.filter((a) => a.status === "waived").map((a) => a.id);
  const failedIds = assertions.filter((a) => a.status === "fail").map((a) => a.id);
  const status: StageStatus = ok ? "pass" : skipped && !acted ? "skipped" : "fail";
  const why = failure ?? (skipped ? `${skipped}: nothing triggered it, so it proves nothing (rerun it with --from ${stage.id} once the state allows it, or with another --trigger)` : !judged ? `could not be judged: ${unjudged.join("; ")}` : failedIds.length ? `assertions failed: ${failedIds.join(", ")}` : undefined);
  const record = rec(status, {
    ...(why ? { reason: why } : waived.length ? { reason: `passed with waived assertion(s) ${waived.join(", ")} (the $${o.profile.name} profile's waivers: see each one's .room)` } : {}),
    phases: phases.map(phaseRecord),
    assertions,
    episodes: attempts(ev.episodes),
    latencies: latencies(trail),
    transfers: ev.transfers.map((t) => ({
      id: t.transfer.id,
      direction: t.transfer.direction,
      amountUsd: Number(formatUnits(t.transfer.amount, 6)),
      feeUsd: Number(formatUnits(t.transfer.fee, 6)),
      hlFeeUsd: t.sourceDebitUsd,
      status: t.transfer.status,
      ...(t.arrivedAt !== undefined && { seconds: (t.arrivedAt - t.startedAt) / 1000 }),
      ...(credited.has(t.transfer.id) && t.transfer.status !== "arrived" && { credited: `its destination shows the credit, the journal not final yet: ${credited.get(t.transfer.id)}` }),
    })),
    fees: { estimateUsd, stage: stageSpend, cumulative },
    prices: { ...(ev.finalPrices && { journaled: ev.finalPrices }), before: before.prices, after: after.prices, ...(ev.finalPrices && { deltaP: after.prices.mark / ev.finalPrices.mark - 1 }) },
    unhedged: stageWindows(ev, configs.base.monitor.maxNetDeltaRatio),
    swaps: ev.swaps.map((s) => ({ kind: s.kind, at: new Date(s.at).toISOString(), quotes: quotesOf(s).map((q) => ({ aggregator: q.aggregator, via: q.via, router: q.router, minAmountOut: String(q.minAmountOut) })) })),
    ...(capped && { capped }),
  });
  // A stage that stopped part-way after acting is recovered; one whose phases all ended as planned is where it meant
  // to be (an assertion failed, or it could not be judged): recovered only if unsafe or open. A stage the spend cap
  // stopped is flattened by runAcceptance; a skipped one did nothing.
  if (status === "fail" && !capped) record.recovery = await recover(venue, configs, children, d.print, record.reason ?? "failed", { partway: (failure !== undefined || skipped !== undefined) && acted, restarted: rebuild });
  return record;
}

/**
 * What goal run under the defaults would plan before the stage's own plan, settled first by children under the
 * defaults (preconditions.ts pendingSettle), outside the stage's evidence (its fromSeq and its before-read are taken
 * after it): its episodes and spend count for the run (the cap, the authorisation across runs), not for the stage.
 * - Before any stage from an open position: what an earlier stage left for goal run to plan first, an arrival of ours
 *   (arrivals.ts pendingArrival: its stage stopped after the tick its transfer arrived in, and the watcher acts on
 *   emergencies only) or a hand-over to local (an overlay's episode the watcher's `lfa run` aborted once its keys
 *   settled), when goal run plans exactly it: one child (goal run until that episode ends). The stage's plan check
 *   would otherwise see the engine plan it instead of the stage's own plan (A10).
 * - Before a stage that starts at rest (StageSpec.startsAtRest: L5, L6, L6b, L7a), anything goal run plans (a re-centre
 *   a failed earlier attempt left, as L5's aborted image did live): goal run until its episode ends, again until it
 *   plans nothing (P.rest), at most SETTLE_EPISODES children and within the stage deadline from the stage's start. Never
 *   an emergency or the hedge restore (the watcher's: P.state or P.rest then refuses the stage).
 * Only where the stage could start: every other precondition holds on the reading before it (the lock, nothing open,
 * the state, the run's spend under its limit, BTC's hour); and before each child the run's spend is under its limit on
 * the reading then, each child stopping at it (as a phase's does: the run then flattens). Returns its record, and the
 * reading after it when it took one.
 */
async function settlePending(d: StageDeps, read: () => Promise<EngineSnapshot>, first: EngineSnapshot, pre: readonly AssertionResult[], deadline: number): Promise<{ record: SettleRecord; after?: EngineSnapshot } | undefined> {
  const { venue, configs } = d;
  const deps = { config: configs.base, targets: d.base.ev.targets, journal: venue.journal };
  // Never before a read-only stage (L0), nor on a stage that starts from no position (goal start plans no arrival; a
  // hand-over left there shows in its plan check, which then stops it before it acts).
  if (downOf(first)) return undefined;
  const pending = pendingSettle(d.stage, first, deps);
  if (!pending) return undefined;
  const rest = d.stage.startsAtRest !== undefined;
  const record: SettleRecord = { why: pending.what, steps: [], spend: spendOf(0, 0) };
  const finish = (stopped?: string) => {
    if (stopped) record.stopped = stopped;
    d.print(`  settle first, under the defaults: ${record.why}${record.steps.length ? ` → ${record.steps.map((s) => `${s.plan} ${s.outcome}`).join(", ")}` : ""}${record.rest ? "; at rest" : ""}${record.stopped ? `; ${record.stopped}` : ""}`);
  };
  if (!pending.settles) {
    finish(`not settled: goal run plans ${planLine(pending.plan)} first (${pending.plan.reason}): ${rest ? "the watcher's to act on" : "left to the stage's plan check"}`);
    return { record };
  }
  const refusing = pre.filter((x) => x.status === "fail" && x.id !== "P.rest").map((x) => x.id);
  if (refusing.length > 0) {
    finish(`not settled: the stage's preconditions refuse it (${refusing.join(", ")})`);
    return { record };
  }
  const fromSeq = journalSeq(venue.journal);
  let snap = first;
  let p: typeof pending | undefined = pending;
  for (;;) {
    if (record.steps.length >= SETTLE_EPISODES) {
      record.stopped = `still not at rest after ${SETTLE_EPISODES} episodes: ${p.what}`;
      break;
    }
    if (venue.now() >= deadline) {
      record.stopped = `the stage deadline (${configs.acceptance.stageDeadlineSeconds} s from the stage's start) passed: ${p.what}`;
      break;
    }
    // The run's cap before each child, on the reading now: a settle never starts past the run's stop.
    const limit = d.limitAt(snap);
    const spent = d.spendNow(snap);
    if (spent.usd >= limit) {
      record.stopped = `not settled further: the run's spend ${spent.usd.toFixed(2)} USD reached its limit (${limit.toFixed(2)})`;
      break;
    }
    const call: ChildCall = { label: "settle", run: { goal: { kind: "run" }, until: "episode" }, fromSeq: journalSeq(venue.journal), deadline, spend: spendCall(d.anchor.startSeq, limit), configHash: configHash(configs.base) };
    const r = await d.children.run(call, { restarted: false }).catch((err: unknown): ChildResult => ({ exit: "done", outcome: "failed", error: errorLine(err), ticks: [], swaps: [] }));
    d.swaps.push(...r.swaps);
    record.steps.push({ plan: planLine(p.plan), outcome: r.exit === "killed" ? "killed" : (r.outcome ?? "failed"), reason: r.error ?? r.reason ?? "" });
    if (r.capped) {
      record.capped = r.capped;
      break;
    }
    if (r.exit === "killed" || r.outcome !== "idle") {
      record.stopped = `its child ${r.exit === "killed" ? "was killed" : `ended ${r.outcome}`}${r.error ? ` (${r.error})` : ""}`;
      break;
    }
    try {
      snap = await readClean(venue, read);
    } catch (err) {
      record.stopped = `the venues could not be read after it (${errorLine(err)})`;
      break;
    }
    if (downOf(snap)) {
      record.stopped = `a venue could not be read after it (${downOf(snap)})`;
      break;
    }
    p = pendingSettle(d.stage, snap, deps);
    if (!p) break;
    if (!rest) {
      record.stopped = `still pending: ${p.what}: the stage's plan check decides`;
      break;
    }
    if (!p.settles) {
      record.stopped = `goal run then plans ${planLine(p.plan)} (${p.plan.reason}): the watcher's to act on, not settled`;
      break;
    }
  }
  if (rest) record.rest = p === undefined;
  const after = snap === first || downOf(snap) ? undefined : snap;
  const window = { episodes: episodesSince(venue.journal, fromSeq), transfers: transfersSince(venue.journal, fromSeq) };
  record.spend = spendOf(costed(window.episodes, window.transfers), after ? equityAt(venue.journal, first) - equityAt(venue.journal, after) : 0);
  finish();
  return { record, ...(after && { after }) };
}

/** How long the supervisor waits for the journal to record the arrival of a transfer a stage's children left in flight (a transfer takes ≈ 20–35 s, Iris reports a CCTP forward ≈ 10 s after its credit, the watcher ticks every 12 s). */
const ARRIVAL_WAIT_MS = 90_000;

/**
 * Supervised: the stage's transfers still in flight in the journal (since `fromSeq`), waited for, reading only, until
 * the journal records them arrived or failed (the watcher follows them), at most ARRIVAL_WAIT_MS. Said in `notes`.
 */
async function awaitArrivals(sup: Supervisor, venue: Pick<AcceptanceVenue, "journal" | "now">, fromSeq: number, notes: string[], print: (line: string) => void): Promise<void> {
  const open = () => transfersSince(venue.journal, fromSeq).filter((t) => t.transfer.status !== "arrived" && t.transfer.status !== "failed");
  const left = open();
  if (left.length === 0) return;
  const ids = left.map((t) => `${t.transfer.id} (${t.transfer.status})`).join(", ");
  const since = venue.now();
  const final = await sup.waitJournal(() => open().length === 0, ARRIVAL_WAIT_MS);
  const s = ((venue.now() - since) / 1000).toFixed(0);
  const line = final
    ? `in flight when the stage's children ended: ${ids}; the watcher followed it to the journal's ${transfersSince(venue.journal, fromSeq).filter((t) => left.some((x) => x.transfer.id === t.transfer.id)).map((t) => t.transfer.status).join(", ")} in ${s} s, before the stage was judged`
    : `in flight when the stage's children ended: ${ids}; still so in the journal after ${s} s: judged as the venues show it (a credit its destination already shows counted once)`;
  notes.push(line);
  print(`  ${line}`);
}

/** The highest block of the stage's arrived withdrawals' mints (Base), where the venue can read it. */
async function arrivalsBlock(venue: Pick<AcceptanceVenue, "arrivalBlock">, transfers: readonly TransferRun[]): Promise<number | undefined> {
  if (!venue.arrivalBlock) return undefined;
  const blocks = await Promise.all(transfers.filter((t) => t.transfer.direction === "fromHyperCore" && t.transfer.status === "arrived").map((t) => venue.arrivalBlock!(t.transfer).catch(() => undefined)));
  const known = blocks.filter((b): b is number => b !== undefined);
  return known.length ? Math.max(...known) : undefined;
}

/** The transfers A5 expects of the phases that ran: a direction the plan check asserted, one each; none, none; either: not counted. */
function expectedTransfers(specs: readonly StagePhase[], runs: readonly PhaseRun[]): { count?: number; directions: string[] } {
  let count: number | undefined = 0;
  const directions: string[] = [];
  runs.forEach((r, i) => {
    if (r.outcome === "skipped" || r.outcome === "mismatch" || !r.check) return;
    const spec = specs[i];
    // A drill that refuses the bridge until recovery (L7a) keeps its transfer from going.
    if (spec?.drill && r.drill && /^reject@(?:before:)?bridge/.test(spec.drill.spec)) return;
    const e = r.check.transfer.expect;
    if (e === "either") count = undefined;
    else if (e !== "none") {
      if (count !== undefined) count++;
      directions.push(e);
    }
  });
  return { ...(count !== undefined && { count }), directions };
}

// ── The watcher around the children (W) ───────────────────────────────────────────────────────────────────────────

/** A supervisor's note for the record, printed when it is not the routine stop and start around a child. */
function note(notes: string[], print: (line: string) => void, line: string): void {
  notes.push(line);
  if (!/^(stopped the between-stage watcher|no between-stage watcher recorded|watching: |the watcher \(.*\) keeps watching)/.test(line)) print(`  ${line}`);
}

/**
 * Supervised (W): the watcher stopped just before a child takes the journal. Undefined when the journal is free for
 * it; else why no child may start (the watcher would not stop, or another writer holds the journal).
 */
async function beforeChild(sup: Supervisor, notes: string[], print: (line: string) => void): Promise<string | undefined> {
  const stopped = await sup.unwatch();
  note(notes, print, stopped);
  if (/^interrupted/.test(stopped)) return stopped;
  const lock = sup.lock();
  // After unwatch() no watcher is recorded: a lock that passes is free (a watcher recorded meanwhile, an orphaned
  // child's or an interrupt's, holds it otherwise, and is stopped first).
  if (lock.status === "pass" && /is free/.test(lock.detail)) return undefined;
  if (lock.status === "pass") {
    note(notes, print, await sup.unwatch());
    const again = sup.lock();
    if (again.status === "pass" && /is free/.test(again.detail)) return undefined;
    return again.detail;
  }
  return lock.detail;
}

/** Supervised (W): the watcher started again just after a child ended (not waited for: the next child stops it at once). */
async function afterChild(sup: Supervisor, notes: string[], print: (line: string) => void): Promise<void> {
  note(notes, print, await sup.watch({ wait: false, by: "the supervisor, between a stage's children" }).catch((err: unknown) => `THE POSITION IS NOT WATCHED: \`lfa run --emergency-only\` could not be started (${errorLine(err)}): start it by hand`));
}

/**
 * Supervised (W): `sup`'s children, each one-shot child (the settle, a setup, recovery's and the flatten's) with the
 * watcher stopped just before it and started again just after it; a child that may not start (the watcher would not
 * stop, another writer) is not started: refused, its reason the result's error.
 */
export function watchedChildren(sup: Supervisor, notes: string[], print: (line: string) => void): Children {
  return {
    async run(call, o) {
      const refused = await beforeChild(sup, notes, print);
      if (refused) {
        await afterChild(sup, notes, print);
        return { exit: "done", outcome: "failed", error: `not started: ${refused}`, started: false, refused: true, ticks: [], swaps: [] };
      }
      try {
        return await sup.children.run(call, o);
      } finally {
        await afterChild(sup, notes, print);
      }
    },
  };
}

/** How long recovery and the flatten may drive a goal: at least the stage deadline, and a command's own limit. */
const recoveryMs = (venue: AcceptanceVenue, configs: RunConfigs) => Math.max(configs.acceptance.stageDeadlineSeconds * 1000, driveDefaults(venue.live).timeoutMs);

/** The supervisor's reading engine under the defaults (recovery, the flatten), its build retried. It never acts. */
const defaultsEngine = (venue: AcceptanceVenue, configs: RunConfigs, what: string, print: (line: string) => void) =>
  retrying(venue, what, () => venue.engine(configs.base, NO_FAULTS, { restarted: false, swaps: [] }), { print });

/**
 * Whether the position is safe with nothing open, on a reading of both venues (a venue that stays down is a reason:
 * `safe` false). `legsSafe`: safe on the legs as last read, whatever could not be read now; a read outage alone is
 * never a reason to act (recovery drives nothing, and never flattens, on it).
 */
async function verdictOf(venue: AcceptanceVenue, configs: RunConfigs, se: StageEngine) {
  const log = new EpisodeLog(venue.journal);
  const episodesOpen = log.openIds().length;
  let s: EngineSnapshot;
  try {
    s = await readClean(venue, () => se.ev.readRaw({ staged: NO_STAGED }));
  } catch (err) {
    return { safe: false, legsSafe: false, unseen: [`the venues: ${errorLine(err)}`], reasons: [`the venues could not be read: ${errorLine(err)}`], episodesOpen, flat: false };
  }
  const open = log.openIds().flatMap((id) => log.load(id).open);
  const unseen = [...(s.down.base ? [`Base: ${s.down.base}`] : []), ...(s.down.hl ? [`Hyperliquid: ${s.down.hl}`] : [])];
  const ratio = configs.base.monitor.maxNetDeltaRatio;
  const v = isSafe(s.policy, se.ev.targets, ratio, open, unseen);
  return { ...v, legsSafe: isSafe(s.policy, se.ev.targets, ratio, open, []).safe, unseen, episodesOpen, flat: !unseen.length && !isOpen(s) };
}

/** A child under the defaults (no overlay, no drill) driving `goal` (`flatten`: flat from any state), as a recovery step. */
async function driveStep(venue: AcceptanceVenue, configs: RunConfigs, children: Children, goal: Goal, o: { label: string; flatten?: boolean; restarted?: boolean }): Promise<RecoveryRecord["steps"][number]> {
  const call: ChildCall = { label: o.label, run: { goal, ...(o.flatten && { flatten: true }) }, fromSeq: journalSeq(venue.journal), deadline: venue.now() + recoveryMs(venue, configs), configHash: configHash(configs.base) };
  let r: ChildResult;
  try {
    r = await children.run(call, { restarted: o.restarted ?? false });
  } catch (err) {
    return { goal: goal.kind, outcome: "failed", reason: errorLine(err) };
  }
  if (r.exit === "killed") return { goal: goal.kind, outcome: "failed", reason: `the child was killed (${r.error ?? "no drill is armed here"})` };
  const ok = r.outcome === "idle";
  if (o.flatten) return ok ? { goal: goal.kind, outcome: "idle", reason: "flattened" } : { goal: goal.kind, outcome: "failed", reason: r.error ?? `ended ${r.outcome}` };
  return { goal: goal.kind, outcome: r.outcome ?? "failed", reason: r.reason ?? r.error ?? "" };
}

/**
 * What the operator does when recovery or the flatten did not reach a safe state: the watcher (if one runs) acts on
 * emergencies and the hedge alone, and holds the journal, which `lfa flatten --execute` needs.
 */
const unwatched = (venue: Pick<AcceptanceVenue, "logsDir">) =>
  `THE POSITION MAY BE UNHEDGED: if a watcher runs (${join(venue.logsDir, "acceptance-watcher.json")} names it), it acts on emergencies and the hedge restore only; to exit, stop it first (\`kill -TERM -<its pid>\`: lfa flatten refuses while it holds the journal), then run \`lfa flatten --execute\` (from source: \`npm run flatten -- --execute\`), or restore the hedge by hand`;

/**
 * After a failed stage (SERVICE-PLAN P8a1, "A failed stage"): under the defaults, the engine's invariants (an
 * emergency, the hedge restore: L2) and goal local (L3: staged USDC repaid, each venue toward its target on its own
 * cash; an episode of the stage's overlay is aborted to local once its keys settle); if that leaves the position unsafe,
 * flat (L4), and when even flat fails, the hedge restore alone (goal emergency-only). Each a child. `partway`: a phase
 * ended other than planned after the stage acted (a mismatch after an image, a halt, a timeout, a venue failure). Not
 * needed otherwise when the position is safe with nothing open (the stage did nothing, or its phases all ended as
 * planned and an assertion failed): then the run only stops. `restarted`: a drilled kill's child was never restarted
 * (in-process, the first child rebuilds everything). Never throws: what it could not do is its record.
 */
export async function recover(venue: AcceptanceVenue, configs: RunConfigs, children: Children, print: (line: string) => void, why: string, o: { partway: boolean; restarted?: boolean }): Promise<RecoveryRecord> {
  const steps: RecoveryRecord["steps"] = [];
  let se: StageEngine;
  try {
    se = await defaultsEngine(venue, configs, "the recovery's engine", print);
  } catch (err) {
    print(`  RECOVERY FAILED: ${errorLine(err)}. ${unwatched(venue)}`);
    return { why, steps: [{ goal: "local", outcome: "failed", reason: `no engine: ${errorLine(err)}` }], safe: false, reasons: [`no engine to recover with (${errorLine(err)}): ${unwatched(venue)}`] };
  }
  let v = await verdictOf(venue, configs, se);
  if (!o.partway && v.episodesOpen === 0 && v.legsSafe) {
    if (v.safe) return { why, steps, safe: true, reasons: ["safe with nothing open, and the stage did not stop part-way: no recovery needed"] };
    print(`  recovery: NOT VERIFIED: ${v.unseen.join("; ")}; the legs last read are safe with nothing open, and nothing is driven on a venue that cannot be read: check them (npm run status)`);
    return { why, steps, safe: false, reasons: [...v.reasons, "the legs last read are safe with nothing open: no recovery driven on a venue that cannot be read"] };
  }
  print(`  recovery: ${v.reasons.join("; ") || (v.episodesOpen ? `${v.episodesOpen} episode(s) open` : "the stage stopped part-way")}: goal local under the defaults`);
  steps.push(await driveStep(venue, configs, children, { kind: "local" }, { label: "recovery: local", restarted: o.restarted ?? false }));
  v = await verdictOf(venue, configs, se);
  // Flat only for what the legs show (or an episode left open), never for a read outage alone.
  if (!v.legsSafe || v.episodesOpen > 0) {
    print(`  recovery: still unsafe (${v.reasons.join("; ") || `${v.episodesOpen} episode(s) open`}): flat`);
    steps.push(await driveStep(venue, configs, children, { kind: "flat" }, { label: "recovery: flat", flatten: true }));
    v = await verdictOf(venue, configs, se);
    // Before giving up: the hedge restore (the engine's invariants alone).
    if (!v.legsSafe) {
      steps.push(await driveStep(venue, configs, children, { kind: "emergency-only" }, { label: "recovery: the hedge restore" }));
      v = await verdictOf(venue, configs, se);
    }
  }
  if (!v.safe) print(`  RECOVERY DID NOT REACH A VERIFIED SAFE STATE (${v.reasons.join("; ")}). ${unwatched(venue)}`);
  return { why, steps, safe: v.safe && v.episodesOpen === 0, reasons: v.reasons };
}

/**
 * The spend cap's flatten: flat from any state (runFlat's flatten: an open episode of another goal handed over to flat
 * by the operator), in a child; when flat fails, the hedge restore before giving up. Never throws.
 */
export async function flatten(venue: AcceptanceVenue, configs: RunConfigs, children: Children, print: (line: string) => void, why: string): Promise<RecoveryRecord> {
  print(`Flattening: ${why}`);
  const steps: RecoveryRecord["steps"] = [];
  let se: StageEngine;
  try {
    se = await defaultsEngine(venue, configs, "the flatten's engine", print);
  } catch (err) {
    print(`  FLATTEN FAILED: no engine. ${unwatched(venue)}`);
    return { why, steps: [{ goal: "flat", outcome: "failed", reason: `no engine: ${errorLine(err)}` }], safe: false, reasons: [`not flattened: no engine. ${unwatched(venue)}`] };
  }
  const flat = await driveStep(venue, configs, children, { kind: "flat" }, { label: "the spend cap's flatten", flatten: true });
  steps.push(flat);
  if (flat.outcome !== "idle") steps.push(await driveStep(venue, configs, children, { kind: "emergency-only" }, { label: "the spend cap: the hedge restore" }));
  const v = await verdictOf(venue, configs, se);
  const safe = v.safe && v.flat;
  if (!safe) print(`  FLATTEN DID NOT REACH FLAT (${v.reasons.join("; ") || "a leg is still open"}). ${unwatched(venue)}`);
  return { why, steps, safe, reasons: [...v.reasons, ...(v.flat ? ["flat"] : ["a leg is still open"])] };
}

// ── Runs and records ──────────────────────────────────────────────────────────────────────────────────────────────

/** The latest live run directory under `logsDir` with its anchor, if any. */
export function latestRun(logsDir: string): { dir: string; anchor: RunAnchor } | undefined {
  if (!existsSync(logsDir)) return undefined;
  const last = readdirSync(logsDir)
    .filter((n) => /^acceptance-\d{8}T\d{6}Z$/.test(n))
    .sort()
    .at(-1);
  const path = last && join(logsDir, last, "run.json");
  if (!path || !existsSync(path)) return undefined;
  return { dir: join(logsDir, last), anchor: JSON.parse(readFileSync(path, "utf8")) as RunAnchor };
}

/** Every live run directory under `logsDir` with a run.json, oldest first (a rehearsal's and sim-world's are not live). */
function liveRuns(logsDir: string): { dir: string; anchor: RunAnchor }[] {
  if (!existsSync(logsDir)) return [];
  return readdirSync(logsDir)
    .filter((n) => /^acceptance-\d{8}T\d{6}Z$/.test(n) && existsSync(join(logsDir, n, "run.json")))
    .sort()
    .map((n) => ({ dir: join(logsDir, n), anchor: JSON.parse(readFileSync(join(logsDir, n, "run.json"), "utf8")) as RunAnchor }));
}

/**
 * What the live runs under `logsDir` spent (N4: the authorisation across runs counts every one), each by its record:
 * the larger of its own last `spent` and what the run that followed it with --new-run measured it at then; `before`:
 * only the runs older than that directory; `now`: a run's spend measured now (the latest, when a new run follows it).
 */
export function runsUsd(logsDir: string, o: { before?: string; now?: { dir: string; usd: number } } = {}): number {
  const runs = liveRuns(logsDir);
  // Runs are matched by their directory's name (acceptance-<UTC time>): a record names its run by the path the data
  // directory was reached by then (LFA_DATA_DIR, --data-dir, a symlink), which another invocation may spell otherwise.
  const name = (dir: string) => basename(dir);
  return runs
    .filter((r) => o.before === undefined || name(r.dir) < name(o.before))
    .reduce((sum, r) => {
      const followed = Math.max(0, ...runs.filter((x) => x.anchor.previous !== undefined && name(x.anchor.previous.dir) === name(r.dir)).map((x) => x.anchor.previous!.spentUsd));
      const measured = o.now !== undefined && name(o.now.dir) === name(r.dir) ? o.now.usd : 0;
      return sum + Math.max(r.anchor.spent?.usd ?? 0, followed, measured);
    }, 0);
}

/** What the live runs before `dir` spent, for a run whose anchor predates `priorUsd`. */
export const olderRunsUsd = (logsDir: string, dir: string) => runsUsd(logsDir, { before: dir });

/**
 * Why no stage may start under the authorisation across runs (N4), if none may: what the live runs spent (`spentUsd`,
 * default as their records say), with the flatten reserve kept (`reserveUsd`: the run's, spend.ts flattenReserve on the
 * position and the run's full one; default flattenReserveUsd), reaches maxTotalSpendUsd: the run's limit would be
 * none. A further run needs a new authorisation: maxTotalSpendUsd raised in the acceptance config.
 */
export function totalRefusal(a: AcceptanceConfig, spentUsd: number, reserveUsd: number = a.flattenReserveUsd): string | undefined {
  const reserve = Math.max(reserveUsd, a.flattenReserveUsd);
  if (spentUsd + reserve < a.maxTotalSpendUsd) return undefined;
  return `the acceptance runs so far spent ${spentUsd.toFixed(2)} USD of the ${a.maxTotalSpendUsd} authorised across runs (acceptance.maxTotalSpendUsd), and ${reserve.toFixed(2)} is kept for a flatten: no stage can start. A further run needs a new authorisation (raise maxTotalSpendUsd)`;
}

/**
 * Why a live invocation may not run on (or after) the latest run, if it may not: a run not complete is continued, so
 * that the spend cap counts all of it, unless it was capped or is another profile's; a new run (--new-run) needs
 * `acknowledgeSpendUsd` at least what the latest one spent (`spentUsd`, else its anchor's last figure). Undefined: go on.
 */
export function runRefusal(latest: { dir: string; anchor: RunAnchor } | undefined, o: Pick<RunOptions, "newRun" | "acknowledgeSpendUsd"> & { profile: Pick<CapitalProfile, "name"> }, spentUsd?: number): string | undefined {
  if (!latest || latest.anchor.complete) return undefined;
  const a = latest.anchor;
  const spent = spentUsd ?? a.spent?.usd ?? 0;
  const ack = `--new-run --acknowledge-spend ${spent.toFixed(2)}`;
  if (o.newRun) {
    if (o.acknowledgeSpendUsd === undefined || o.acknowledgeSpendUsd + 0.005 < spent) return `the latest run ${latest.dir} is not complete${a.capped ? " (capped)" : ""} and has spent ${spent.toFixed(2)} USD: a new run starts its own cap, so acknowledge that spend: ${ack}`;
    return undefined;
  }
  if (a.capped) return `the latest run ${latest.dir} was stopped by the spend cap (${a.capped}); it has spent ${spent.toFixed(2)} USD: no stage starts on it. A new run under a new authorisation: ${ack}`;
  if (a.profile !== o.profile.name) return `the latest run ${latest.dir} is the $${a.profile} profile's (spent ${spent.toFixed(2)} USD), not $${o.profile.name}'s: --capital ${a.profile} continues it; a new run: ${ack}`;
  return undefined;
}

/** What a run anchored at `anchor` has spent by the reading `snap` (costed from the journal, the equity loss). */
const spentSince = (journal: Journal, anchor: RunAnchor, snap: EngineSnapshot): Spend =>
  spendOf(costed(episodesSince(journal, anchor.startSeq), transfersSince(journal, anchor.startSeq)), anchor.equityUsd - equityAt(journal, snap));

/**
 * The equity of `snap` (spend.ts equityOf) with each transfer it counts in flight whose credit its destination already
 * shows counted there only: `credited`, default as our journaled readings show it (evidence.ts creditedInFlight).
 */
const equityAt = (journal: Journal, snap: EngineSnapshot, credited?: ReadonlyMap<string, string>) => equityOf(snap, { credited: credited ?? creditedInFlight(journal, snap) });

/**
 * Continue the latest live run (see runRefusal), else start one at `seq` and the equity of `snap`, with what the live
 * runs before it spent (`priorUsd`, N4; refused when that leaves no stage room under maxTotalSpendUsd). Throws a refusal.
 */
function openRun(venue: AcceptanceVenue, o: RunOptions, seq: number, snap: EngineSnapshot, acceptance: AcceptanceConfig, reserveUsd: number): { dir: string; anchor: RunAnchor; continued: boolean } {
  let previous: RunAnchor["previous"];
  let priorUsd: number | undefined;
  if (venue.label === "live") {
    const latest = latestRun(venue.logsDir);
    const spent = latest && !latest.anchor.complete ? spentSince(venue.journal, latest.anchor, snap).usd : undefined;
    const refusal = runRefusal(latest, o, spent);
    if (refusal) throw new Error(`acceptance refused: ${refusal}`);
    if (latest && !latest.anchor.complete) {
      if (!o.newRun) return { ...latest, continued: true };
      previous = { dir: latest.dir, spentUsd: spent!, acknowledgedUsd: o.acknowledgeSpendUsd!, ...(latest.anchor.capped && { capped: latest.anchor.capped }) };
    }
    priorUsd = runsUsd(venue.logsDir, latest && spent !== undefined ? { now: { dir: latest.dir, usd: spent } } : {});
    const total = totalRefusal(acceptance, priorUsd, reserveUsd);
    if (total) throw new Error(`acceptance refused: ${total}`);
  }
  const at = venue.now();
  const dir = recordDir(venue.logsDir, at, venue.label === "live" ? undefined : venue.label);
  const anchor: RunAnchor = { startedAt: at, startSeq: seq, equityUsd: equityAt(venue.journal, snap), venue: venue.label, profile: o.profile.name, method: o.method, stages: [], ...(priorUsd !== undefined && { priorUsd }), ...(previous && { previous }) };
  writeRecord(dir, "run", anchor);
  return { dir, anchor, continued: false };
}

function emptyRecord(stage: StageSpec, o: Pick<RunOptions, "method" | "profile">, venue: Pick<AcceptanceVenue, "label" | "now">, startedAt: number, before?: EngineSnapshot["prices"]): StageRecord {
  return {
    stage: stage.id,
    title: stage.title,
    proves: stage.proves,
    status: "skipped",
    method: o.method,
    profile: o.profile.name,
    venue: venue.label,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(startedAt).toISOString(),
    seconds: 0,
    preconditions: [],
    phases: [],
    assertions: [],
    episodes: [],
    latencies: [],
    transfers: [],
    fees: { estimateUsd: 0, stage: spendOf(0, 0), cumulative: spendOf(0, 0) },
    prices: { ...(before && { before }) },
    unhedged: [],
    swaps: [],
  };
}

function phaseRecord(p: PhaseRun) {
  return {
    name: p.name,
    goal: p.goal,
    trigger: p.trigger,
    ...(p.overlay && { overlay: p.overlay }),
    configHash: p.configHash,
    ...(p.move !== undefined && { move: p.move }),
    ...(p.setup && { setup: p.setup }),
    ...(p.setupTransfer && { setupTransfer: p.setupTransfer }),
    ...(p.drill && { drill: p.drill }),
    ...(p.undrilled && { undrilled: p.undrilled }),
    ...(p.unrecorded && { unrecorded: p.unrecorded }),
    ...(p.predicted && { predicted: { kind: p.predicted.kind, cause: p.predicted.cause, steps: p.predicted.steps, reason: p.predicted.reason } }),
    ...(p.check && { check: { ok: p.check.ok, problems: p.check.problems, transfer: p.check.transfer } }),
    outcome: p.outcome,
    ...(p.error && { error: p.error }),
    restarts: p.restarts,
    ticks: p.ticks.length,
    episodes: p.episodes,
    seconds: (p.endedAt - p.startedAt) / 1000,
  };
}
