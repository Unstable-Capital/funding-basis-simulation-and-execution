/**
 * The acceptance harness (SERVICE-PLAN "P8a1 Acceptance harness"): `lfa acceptance` as a supervisor of stages L0–L8.
 * In P8a1 it drives the engine in-process, through P6b's wiring (cli/engine-venue.ts engineVenue, driveGoal, and the
 * commands' runStart and runFlat); P8a2 moves each stage into a child process (`lfa acceptance --child --stage Lk
 * --overlay <file>`), with the same stage data, plan check, assertions and records. For each stage:
 *
 * 1. Preconditions (preconditions.ts): the journal's lock held by this run, no key open, the expected state from the
 *    venue reads and the data directory, spend under maxSpendUsd − flattenReserveUsd, BTC moved < 1.5% in the hour.
 * 2. Each phase: its trigger (stages.ts: an overlay, an image, a fork price move, or the defaults) and its journaled
 *    setup (the operator's `lfa bridge`); then the plan check before acting (expect.ts: kind, cause, step kinds, and the
 *    transfer's direction only when |excess| > minTransferUsd + fees). A mismatch stops the stage before it acts
 *    (`--from Lk` reruns it), recovering whatever an earlier phase left. A trigger that finds nothing to act on skips
 *    an optional phase (the "then the defaults" relevers); any other phase skipped ends the stage "skipped", never
 *    "pass": a stage that did nothing proves nothing.
 * 3. The phase's goal driven to its end ("the child"): its drill armed only with --drill (loadFaults, the only
 *    production constructor, over LFA_FAULTS set to the phase's spec and this phase's journaled entries, so a restart
 *    re-arms nothing that fired); a drilled kill stops the in-process child, which is rebuilt with the same overlay
 *    (the same config hash: its episode resumes); the stage deadline disarms its `reject until` faults and ends it.
 * 4. Assertions A1–A11 and the stage's own checks, from venue reads at the journaled prices (assertions.ts). Only
 *    readings that saw both venues are judged (createReadFresh hands back a venue's last reading when it cannot read
 *    it, flagged in `down`): retried, else the stage "could not be judged". The after-read is taken at or past the
 *    block of every withdrawal's mint (Circle's forwarded mint raises no read-your-writes floor of ours).
 * 5. The record, logs/acceptance-<ts>/Lk.json (record.ts).
 *
 * Every failure after the preconditions lands in the stage's record and its recovery, never in an exception: the
 * engine builds, the setup, the plan check's reading, a drilled kill's rebuild and the venue reads are each retried
 * (ENGINE_TRIES, backing off on the venue's clock) and then recorded as the phase's failure; anything else runStage
 * throws is recovered on the defaults by runAcceptance and recorded. A failed stage runs recovery (recover(): goal
 * local under the defaults, with the engine's invariants, an emergency and the hedge restore, first; flat when still
 * unsafe; the hedge restore alone when even flat fails), then the run stops; `--from` resumes.
 *
 * Spend is capped: at maxSpendUsd − flattenReserveUsd (checked after every tick and after every stage, whatever its
 * status) the run stops and flattens, which the reserve pays for; the run is then "capped" and no stage starts on it
 * again. A run spans invocations: `--only Lk` continues the latest live run that is not complete (its run.json keeps
 * the run's starting equity and journal position, and what it has spent), so the cap counts every stage of it, reruns
 * included; a capped run, or one under another capital profile, is refused, and a new run needs `--new-run
 * --acknowledge-spend <usd>` with at least what the previous one spent. Live, a run that leaves a position open is
 * watched until Ctrl-C (watchPosition: the engine's invariants under the defaults), as `lfa run --emergency-only` does
 * between stages once P7b and P8a2 land.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatUnits } from "viem";
import type { TransferRequest } from "../bridge/command.ts";
import type { Direction, Transfer } from "../bridge/types.ts";
import type { TransferCheck, ExecutorCheck } from "../check/position.ts";
import { errorLine } from "../chain/rpc.ts";
import { runFlat, runStart, type CommandVenue } from "../cli/engine-command.ts";
import type { Context } from "../cli/context.ts";
import { driveDefaults, driveGoal, episodeEntries } from "../cli/engine-venue.ts";
import { deepMerge, parseConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { isSafe, startRebalances } from "../engine/safe.ts";
import { configHash, NO_FAULTS, type EngineSnapshot, type Faults, type Goal, type ReadFresh, type TickResult } from "../engine/types.ts";
import { isKill } from "../exec/drill.ts";
import { loadFaults } from "../exec/faults.ts";
import { rebalancePolicy } from "../rebalance/policy.ts";
import type { Journal } from "../state/journal.ts";
import type { Targets } from "../strategy/targets.ts";
import { applyWaivers, assertStage, passed, result, type AssertionResult, type StageCheckInput } from "./assertions.ts";
import type { RunConfigs } from "./config.ts";
import {
  attempts,
  episodesSince,
  finalPrices,
  journalSeq,
  latencies,
  quotesOf,
  tickSample,
  trailSince,
  transfersSince,
  unhedgedWindows,
  type PhaseRun,
  type StageEvidence,
  type SwapRecord,
  type TransferRun,
} from "./evidence.ts";
import { checkPlan, expectTransfer, predictPlan } from "./expect.ts";
import { preconditions, preflightChecks, quoteFee } from "./preconditions.ts";
import type { CapitalProfile } from "./profiles.ts";
import { recordDir, writeRecord } from "./record.ts";
import { costed, equityOf, feeEstimate, spendLimit, spendOf, type Spend } from "./spend.ts";
import type { PhaseContext, StagePhase, StageSpec, TriggerMethod } from "./stages.ts";

/** The engine on the venue under one config ("a child"), with what the commands print through. */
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

/** Where a run acts: the live venues, a fork rehearsal of them, or (tests) sim-world. */
export interface AcceptanceVenue {
  readonly label: "live" | "rehearsal" | "sim";
  readonly live: boolean;
  /** The data directory's journal (a rehearsal's own): this process its one writer. */
  readonly journal: Journal;
  /** What runStart and runFlat take of the CLI's context. */
  readonly command: Pick<Context, "market" | "key" | "log" | "store" | "env" | "perp">;
  /** The hedge coin's maximum leverage on Hyperliquid (a candidate config's targets are derived with it). */
  readonly maxLeverage: number;
  /** The engine under `config` with `faults` ("a child"); `restarted` after a drilled kill: everything in-process rebuilt. Its resizes are recorded in `swaps`. */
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
  /** The chain's block of an arrived withdrawal's mint (its destinationTx's receipt), where it can be read: the after-read waits for it. */
  arrivalBlock?(t: Transfer): Promise<number | undefined>;
  /** What A6 allows: the routers a resize may swap through, and how its quotes may be made (`via`); `recorded`: every resize's quote is recorded. */
  readonly swapRoutes: { allowList: string[]; via: string[]; recorded: boolean };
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
  /**
   * Live: once the run ends with a position open, tick the engine's invariants (goal emergency-only, the defaults) until
   * the signal `start()` returns is aborted (the CLI's Ctrl-C), as `lfa run --emergency-only` will between stages.
   */
  watch?: { start(): AbortSignal; intervalMs?: number; onTick?(t: TickResult, n: number): void | Promise<void> };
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
  phases: ReturnType<typeof phaseRecord>[];
  assertions: AssertionResult[];
  episodes: ReturnType<typeof attempts>;
  latencies: ReturnType<typeof latencies>;
  transfers: { id: string; direction: Direction; amountUsd: number; feeUsd: number; hlFeeUsd: number; status: string; seconds?: number }[];
  fees: { estimateUsd: number; stage: Spend; cumulative: Spend };
  prices: { journaled?: EngineSnapshot["prices"]; before?: EngineSnapshot["prices"]; after?: EngineSnapshot["prices"]; deltaP?: number };
  unhedged: ReturnType<typeof unhedgedWindows>;
  swaps: { kind: string; at: string; quotes: { aggregator: string; via: string; router: string; minAmountOut: string }[] }[];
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
  /** L8 passed: the run is complete (the next invocation starts another). */
  complete?: string;
  /** The spend cap stopped it (why): no stage starts on it again, and a new run needs --new-run --acknowledge-spend. */
  capped?: string;
  /** The run this one followed under --new-run, and what the operator acknowledged it spent. */
  previous?: { dir: string; spentUsd: number; acknowledgedUsd: number; capped?: string };
}

/** In-process restarts after drilled kills, at most (each a new child in P8a2). */
const MAX_RESTARTS = 5;
/** A venue call the harness makes itself (an engine build, a reading, the venue's extras): tried this many times. */
const ENGINE_TRIES = 5;
/** …backing off 2, 4, 8, 16 s between tries, on the venue's clock (Hyperliquid's info API can take over 10 s). */
const BACKOFF_MS = 2_000;

/** Drills, stages and methods the run refuses before anything is read (see RunOptions). */
export function refusals(o: Pick<RunOptions, "stages" | "drill" | "method" | "env">, venue: Pick<AcceptanceVenue, "movePrice" | "label">): string[] {
  const out: string[] = [];
  if (o.env.LFA_FAULTS) out.push("LFA_FAULTS is set: the harness arms each stage's own drill (with --drill); unset it");
  if (!o.drill) {
    const need = o.stages.filter((s) => s.phases.some((p) => p.drill?.required)).map((s) => s.id);
    if (need.length > 0) out.push(`${need.join(", ")} ${need.length === 1 ? "is a drill" : "are drills"} (a fault armed until recovery): run with --drill`);
  }
  if (o.method === "price" && !venue.movePrice) out.push(`--trigger price moves the price kit: a fork only (mode fork with the scripted price kit), not the ${venue.label} venue`);
  return out;
}

/** Both venues' read failures of a reading (createReadFresh's `down`), or undefined when both were read. */
export const downOf = (s: EngineSnapshot): string | undefined => [s.down.base && `Base: ${s.down.base}`, s.down.hl && `Hyperliquid: ${s.down.hl}`].filter(Boolean).join("; ") || undefined;
const isOpen = (s: EngineSnapshot) => s.policy.collateral > 0 || s.policy.short > 0;

/** `f`, tried up to `tries` times, backing off on the venue's clock; no retry once `deadline` passed (one try at least). */
async function retrying<T>(venue: Pick<AcceptanceVenue, "now" | "sleep">, what: string, f: () => Promise<T>, o: { deadline?: number; print?: (line: string) => void; tries?: number } = {}): Promise<T> {
  const tries = o.tries ?? ENGINE_TRIES;
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (err) {
      if (isKill(err) || err instanceof SpendCapReached) throw err;
      if (i + 1 >= tries || (o.deadline !== undefined && venue.now() >= o.deadline)) throw new Error(`${what}: ${errorLine(err)} (${i + 1} tr${i ? "ies" : "y"})`);
      o.print?.(`    ${what} failed (${errorLine(err)}): again in ${(BACKOFF_MS * 2 ** i) / 1000} s`);
      await venue.sleep(BACKOFF_MS * 2 ** i);
    }
  }
}

/**
 * A reading that saw both venues (no leg handed back from an earlier reading): retried while a venue is down; the last
 * reading, `down` set, when they stay so; the error when none came at all.
 */
async function readClean(venue: Pick<AcceptanceVenue, "now" | "sleep">, read: () => Promise<EngineSnapshot>): Promise<EngineSnapshot> {
  let last: EngineSnapshot | undefined;
  let error: unknown;
  for (let i = 0; i < ENGINE_TRIES; i++) {
    try {
      last = await read();
      if (!downOf(last)) return last;
    } catch (err) {
      if (isKill(err)) throw err;
      error = err;
    }
    if (i + 1 < ENGINE_TRIES) await venue.sleep(BACKOFF_MS * 2 ** i);
  }
  if (last) return last;
  throw error;
}

/** Run the selected stages on `venue` (see the module comment). */
export async function runAcceptance(venue: AcceptanceVenue, configs: RunConfigs, o: RunOptions): Promise<RunResult> {
  const print = o.print ?? ((line: string) => console.log(line));
  const refused = refusals(o, venue);
  // The profile's overrides are part of the run's configs (cli/acceptance.ts merges them into the base): refused otherwise.
  if (configHash(parseConfig(deepMerge(configs.raw, o.profile.config))) !== configHash(configs.base)) refused.push(`the run's configs were not built with the $${o.profile.name} profile's overrides`);
  if (refused.length > 0) throw new Error(`acceptance refused: ${refused.join("; ")}`);
  const swaps: SwapRecord[] = [];
  // Nothing has acted yet: a failure to build or read here only stops the run.
  const base = await retrying(venue, "the engine under the defaults", () => venue.engine(configs.base, NO_FAULTS, { restarted: false, swaps }), { print });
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
  const opened = openRun(venue, o, journalSeq(venue.journal), last);
  const { dir, anchor } = opened;
  print(`Acceptance ${opened.continued ? "run continued" : "run"}: ${dir} (${venue.label}, method ${o.method}, capital profile $${o.profile.name}; spend cap ${configs.acceptance.maxSpendUsd} USD, flatten reserve ${configs.acceptance.flattenReserveUsd})`);
  if (anchor.previous) print(`  (after ${anchor.previous.dir}, which spent ${anchor.previous.spentUsd.toFixed(2)} USD: acknowledged ${anchor.previous.acknowledgedUsd.toFixed(2)})`);
  const records: StageRecord[] = [];
  const limit = spendLimit(configs.acceptance);
  // Costed from the journal; the equity loss only on a reading of both venues.
  const spendNow = (snap?: EngineSnapshot): Spend => spendOf(costed(episodesSince(venue.journal, anchor.startSeq), transfersSince(venue.journal, anchor.startSeq)), snap ? anchor.equityUsd - equityOf(snap) : 0);
  const saveAnchor = () => writeRecord(dir, "run", anchor);

  let status: RunResult["status"] = "pass";
  let reason: string | undefined;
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
    let r: StageRecord;
    try {
      r = await runStage({ venue, configs, o, stage, base, swaps, anchor, spendNow, print });
    } catch (err) {
      // runStage records every failure after its preconditions; anything else lands here: recovered on the defaults
      // as if the stage stopped part-way, recorded, and the run stops.
      print(`  the harness failed in ${stage.id}: ${errorLine(err)}`);
      const why = `the harness failed in ${stage.id}: ${errorLine(err)}`;
      r = { ...emptyRecord(stage, o, venue, startedAt, last.prices), status: "fail", reason: why, endedAt: new Date(venue.now()).toISOString(), recovery: await recover(venue, configs, swaps, print, why, { partway: true }) };
    }
    records.push(r);
    anchor.stages.push({ stage: stage.id, status: r.status, at: r.endedAt });
    for (const a of [...r.preconditions, ...r.assertions]) if (a.status === "fail" || a.status === "waived") print(`  ${a.status === "fail" ? "✗" : "~"} ${a.id}: ${a.detail}`);
    print(`${stage.id} ${r.status.toUpperCase()}${r.reason ? `: ${r.reason}` : ""}`);

    // The spend cap after every stage, whatever its status (a stage refused by P.spend included): stop and flatten.
    const snap = await tryRead();
    const spend = spendNow(snap);
    anchor.spent = spend;
    if (r.capped || spend.usd >= limit) {
      const why = r.capped ?? `spend ${spend.usd.toFixed(2)} USD (costed ${spend.costedUsd.toFixed(2)}, loss ${spend.lossUsd.toFixed(2)}) reached maxSpendUsd − flattenReserveUsd (${limit.toFixed(2)})`;
      const open = snap === undefined || isOpen(snap);
      if (open) r.flatten = await flatten(venue, configs, swaps, print, `the spend cap: ${why}`);
      r.capped = why;
      status = "stopped";
      reason = `spend cap reached in ${stage.id}: ${why}; ${r.flatten ? `flattened (${r.flatten.safe ? "safe" : "NOT safe: see the record"})` : "nothing open to flatten"}. The run is capped: no stage starts on it again (a new run needs --new-run --acknowledge-spend)`;
      anchor.capped = reason;
      anchor.spent = spendNow(await tryRead());
    }
    r.record = writeRecord(dir, stage.id, r);
    print(`  record: ${r.record}`);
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
  const end = await tryRead();
  if (o.watch && (end === undefined || isOpen(end))) await watchPosition(venue, configs, { ...o.watch, print, dir, swaps });
  return { dir, status, ...(reason && { reason }), records, spend: spendNow(end) };
}

interface StageDeps {
  venue: AcceptanceVenue;
  configs: RunConfigs;
  o: RunOptions;
  stage: StageSpec;
  base: StageEngine;
  swaps: SwapRecord[];
  anchor: RunAnchor;
  spendNow(snap?: EngineSnapshot): Spend;
  print(line: string): void;
}

async function runStage(d: StageDeps): Promise<StageRecord> {
  const { venue, configs, o, stage } = d;
  const startedAt = venue.now();
  const fromSeq = journalSeq(venue.journal);
  const swapsFrom = d.swaps.length;
  const readBase = () => d.base.ev.readRaw({ staged: NO_STAGED });
  const done = (r: StageRecord): StageRecord => ({ ...r, endedAt: new Date(venue.now()).toISOString(), seconds: (venue.now() - startedAt) / 1000 });
  let before: EngineSnapshot;
  try {
    before = await readClean(venue, readBase);
  } catch (err) {
    return done({ ...emptyRecord(stage, o, venue, startedAt), status: "refused", reason: `the venues could not be read (${errorLine(err)}): nothing done` });
  }
  const targets = d.base.ev.targets;
  const pre = preconditions({
    stage,
    journal: venue.journal,
    snap: before,
    targets,
    config: configs.base,
    acceptance: configs.acceptance,
    spend: d.spendNow(downOf(before) ? undefined : before),
    btcMove1h: await venue.btcMove1h().catch(() => Number.NaN),
    ...(venue.live && { state: venue.command.store.load() }),
  });
  const rec = (status: StageStatus, extra: Partial<StageRecord> = {}): StageRecord => done({ ...emptyRecord(stage, o, venue, startedAt, before.prices), status, preconditions: pre, ...extra });
  if (!passed(pre)) return rec("refused", { reason: `preconditions: ${pre.filter((x) => x.status === "fail").map((x) => x.id).join(", ")}` });

  if (stage.readOnly) {
    const probes = await venue.probes().catch((err: unknown) => [result("L0.probes", false, `the venue's probes failed: ${errorLine(err)}`)]);
    const checks = [...(await preflightChecks({ snap: before, profile: o.profile, config: configs.base, quote: (usd, dir) => quoteFee(d.base.ev.bridge, usd, dir), signer: () => d.base.ev.hl.checkSigner() })), ...probes];
    return rec(passed(checks) ? "pass" : "fail", { assertions: checks, ...(passed(checks) ? {} : { reason: `preflight: ${checks.filter((x) => x.status === "fail").map((x) => x.id).join(", ")}` }) });
  }

  const deadline = startedAt + configs.acceptance.stageDeadlineSeconds * 1000;
  const phases: PhaseRun[] = [];
  const phaseTargets: Targets[] = [];
  let endConfig = configs.base;
  const overlaid = (c: Config) => (stage.endAt === "none" ? configs.base : c);
  /** A phase that ended other than planned (the stage stops; recovered if it acted). */
  let failure: string | undefined;
  /** A non-optional phase nothing triggered: the stage proves nothing. */
  let skipped: string | undefined;
  /** The spend cap stopped a tick (runAcceptance flattens). */
  let capped: string | undefined;
  /** A drilled kill's child was never rebuilt: recovery rebuilds everything in-process first. */
  let rebuild = false;
  /** Readings that never saw both venues: the stage is not judged on cached legs. */
  const unjudged: string[] = [];
  for (const phase of stage.phases) {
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
    let faults = phaseFaults(venue.journal, drill, o.drill, run.fromSeq);
    const finish = () => {
      run.toSeq = journalSeq(venue.journal);
      run.endedAt = venue.now();
      run.episodes = venue.journal.actions("episode").filter((a) => a.steps[0]!.seq > run.fromSeq && a.steps[0]!.seq <= run.toSeq).map((a) => a.id);
    };
    // The child built, the journaled setup, the price move (forks), then the plan check before anything acts.
    let se: StageEngine;
    try {
      se = await retrying(venue, "the phase's engine", () => venue.engine(config, faults, { restarted: false, swaps: d.swaps }), { deadline, print: d.print });
      phaseTargets.push(se.ev.targets);
      endConfig = overlaid(config);
      d.print(`  ${phase.name} — ${trigger.note}${drill ? ` · drill ${drill}` : ""}`);
      if (phase.setup) {
        const { bridge } = phase.setup(c);
        // A write: never retried (the journaled bridge command is what a rerun would follow).
        const t = await venue.transfer(se, { to: bridge.to, usd: bridge.usd });
        run.setup = `lfa bridge --to ${bridge.to} --usd ${bridge.usd}: ${t.transfer ? `transfer ${t.transfer.id} ${t.transfer.status}` : "nothing sent"}`;
        if (t.transfer) run.setupTransfer = t.transfer.id;
      }
      if (trigger.move !== undefined) await venue.movePrice!(trigger.move);
      const fresh = await readClean(venue, () => se.readFresh({ staged: NO_STAGED, goal }));
      if (downOf(fresh)) throw new Error(`a venue could not be read for the plan check (${downOf(fresh)}): no plan is checked on a cached leg`);
      const policy = rebalancePolicy(config, se.ev.targets);
      run.predicted = predictPlan(goal, fresh, { config, targets: se.ev.targets, policy, journal: venue.journal });
      const expected = phase.expect(c);
      const transfer = expectTransfer(expected.transfer, fresh, { config, targets: se.ev.targets, policy, rebalance: startRebalances(new EpisodeLog(venue.journal).newestFirst()) });
      run.check = checkPlan(expected, run.predicted, transfer);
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
    // The child: the goal driven to its end, restarted with the same overlay after a drilled kill.
    for (let restarts = 0; ; restarts++) {
      try {
        run.outcome = await runGoal({ venue, se, goal, run, deadline, faults, checkSpend: () => checkSpend(d, configs), journal: venue.journal });
        break;
      } catch (err) {
        if (err instanceof SpendCapReached) {
          run.outcome = "failed";
          run.error = err.message;
          capped = err.message;
          break;
        }
        if (!isKill(err)) {
          run.outcome = "failed";
          run.error = errorLine(err);
          break;
        }
        if (restarts >= MAX_RESTARTS) {
          run.outcome = "failed";
          run.error = `killed ${restarts + 1} times`;
          rebuild = true;
          break;
        }
        run.restarts.push({ at: venue.now(), reason: errorLine(err), configHash: configHash(config) });
        d.print(`    child killed (${errorLine(err)}): restarted with the same overlay (config ${configHash(config).slice(0, 12)})`);
        faults = phaseFaults(venue.journal, drill, o.drill, run.fromSeq);
        try {
          se = await retrying(venue, "the restarted child", () => venue.engine(config, faults, { restarted: true, swaps: d.swaps }), { deadline, print: d.print });
        } catch (rebuilt) {
          run.outcome = "failed";
          run.error = `killed (${errorLine(err)}), and the child could not be rebuilt: ${errorLine(rebuilt)}`;
          rebuild = true;
          break;
        }
      }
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

  // The evidence, from the journal and the venues; the after-read at or past every withdrawal's mint.
  const toSeq = journalSeq(venue.journal);
  const trail = trailSince(venue.journal, fromSeq, toSeq);
  const transfers = transfersSince(venue.journal, fromSeq, toSeq);
  const minBlock = await arrivalsBlock(venue, transfers);
  let after = before;
  try {
    after = await readClean(venue, () => d.base.ev.readRaw({ staged: NO_STAGED, ...(minBlock !== undefined && { minBlock }) }));
    if (downOf(after)) unjudged.push(`the stage's after-read${minBlock !== undefined ? ` (at block ${minBlock} or later, a withdrawal's mint)` : ""}: ${downOf(after)}`);
  } catch (err) {
    unjudged.push(`the stage's after-read: ${errorLine(err)}`);
  }
  const ev: StageEvidence = { phases, episodes: episodesSince(venue.journal, fromSeq, toSeq), trail, transfers, swaps: d.swaps.slice(swapsFrom), before, after, ...(finalPrices(trail) && { finalPrices: finalPrices(trail)! }) };
  let extras: VenueExtras;
  try {
    extras = await retrying(venue, "the venues' transfer and executor reads", () => venue.extras(d.base, { at: startedAt, block: before.prices.block }), { print: d.print, tries: 3 });
  } catch (err) {
    extras = { transferChecks: transfers.map((t) => ({ transfer: t.transfer })), unread: errorLine(err) };
  }
  const estimateUsd = feeEstimate(trail, ev.transfers);
  const judged = unjudged.length === 0;
  const stageSpend = spendOf(costed(ev.episodes, ev.transfers), judged ? equityOf(before) - equityOf(after) : 0);
  const cumulative = d.spendNow(judged ? after : undefined);
  // A partial rewind's end (L7a) is judged under the defaults: its overlay is dropped once local completes.
  const endTargets = stage.endAt === "none" ? targets : (phaseTargets.at(-1) ?? targets);
  const market = configs.base.markets[configs.base.strategy.market]!;
  const check: StageCheckInput = { stage, ev, targets, engine: configs.base.engine, acceptance: configs.acceptance, maxNetDeltaRatio: configs.base.monitor.maxNetDeltaRatio, phaseTargets, cumulative, ...(extras.holdings && { holdings: extras.holdings }) };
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
    ...(why ? { reason: why } : waived.length ? { reason: `passed with waived assertion(s) ${waived.join(", ")} (the $${o.profile.name} profile's waivers, pending the plan's amendment: see each one's .room)` } : {}),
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
    })),
    fees: { estimateUsd, stage: stageSpend, cumulative },
    prices: { ...(ev.finalPrices && { journaled: ev.finalPrices }), before: before.prices, after: after.prices, ...(ev.finalPrices && { deltaP: after.prices.mark / ev.finalPrices.mark - 1 }) },
    unhedged: unhedgedWindows(trail, { ratio: before.policy.ratio, lot: before.lot, maxNetDeltaRatio: configs.base.monitor.maxNetDeltaRatio, mark: before.policy.mark }),
    swaps: ev.swaps.map((s) => ({ kind: s.kind, at: new Date(s.at).toISOString(), quotes: quotesOf(s).map((q) => ({ aggregator: q.aggregator, via: q.via, router: q.router, minAmountOut: String(q.minAmountOut) })) })),
    ...(capped && { capped }),
  });
  // A stage that stopped part-way after acting is recovered; one whose phases all ended as planned is where it meant
  // to be (an assertion failed, or it could not be judged): recovered only if unsafe or open. A stage the spend cap
  // stopped is flattened by runAcceptance; a skipped one did nothing.
  if (status === "fail" && !capped) record.recovery = await recover(venue, configs, d.swaps, d.print, record.reason ?? "failed", { partway: (failure !== undefined || skipped !== undefined) && acted, restarted: rebuild });
  return record;
}

/** The highest block of the stage's arrived withdrawals' mints (Base), where the venue can read it. */
async function arrivalsBlock(venue: Pick<AcceptanceVenue, "arrivalBlock">, transfers: readonly TransferRun[]): Promise<number | undefined> {
  if (!venue.arrivalBlock) return undefined;
  const blocks = await Promise.all(transfers.filter((t) => t.transfer.direction === "fromHyperCore" && t.transfer.status === "arrived").map((t) => venue.arrivalBlock!(t.transfer).catch(() => undefined)));
  const known = blocks.filter((b): b is number => b !== undefined);
  return known.length ? Math.max(...known) : undefined;
}

/** The faults of one phase: loadFaults over LFA_FAULTS = its drill and --drill, replaying the phase's journaled firings and recoveries. */
function phaseFaults(journal: Journal, spec: string | undefined, drill: boolean, fromSeq: number): Faults {
  if (!spec) return NO_FAULTS;
  return loadFaults({ LFA_FAULTS: spec }, drill ? ["--drill"] : [], episodeEntries(journal).filter((e) => e.seq > fromSeq));
}

/** The spend cap was reached during a stage: the stage stops, and the run flattens. */
export class SpendCapReached extends Error {}

/** Stop the stage when spend reached the cap's limit (costed, from the journal: no read per tick). */
function checkSpend(d: StageDeps, configs: RunConfigs): void {
  const usd = costed(episodesSince(d.venue.journal, d.anchor.startSeq), transfersSince(d.venue.journal, d.anchor.startSeq));
  if (usd >= spendLimit(configs.acceptance)) throw new SpendCapReached(`${usd.toFixed(2)} USD costed since the run started, at maxSpendUsd − flattenReserveUsd (${spendLimit(configs.acceptance).toFixed(2)})`);
}

/** Drive `goal` once on `se` (the in-process child): start and flat through the commands, the rest through driveGoal. */
async function runGoal(x: { venue: AcceptanceVenue; se: StageEngine; goal: Goal; run: PhaseRun; deadline: number; faults: Faults; checkSpend(): void; journal: Journal }): Promise<PhaseRun["outcome"]> {
  const { venue, se, goal, run } = x;
  const opts = { pollMs: venue.pollMs, timeoutMs: Math.max(0, x.deadline - venue.now()), now: () => venue.now(), sleep: (ms: number) => venue.sleep(ms) };
  let expired = false;
  const afterTick = async (t: TickResult) => {
    run.ticks.push(tickSample(t, venue.now()));
    if (!expired && venue.now() >= x.deadline) {
      // The stage deadline disarms its `reject until` faults (decision 5, Fault drills).
      x.faults.expire();
      expired = true;
    }
    await se.report.afterTick(t);
    x.checkSpend();
  };
  const report = { ...se.report, afterTick };
  const failedOutcome = (err: unknown): PhaseRun["outcome"] => {
    if (isKill(err) || err instanceof SpendCapReached) throw err;
    run.error = errorLine(err);
    const last = journalLast(x.journal, run.fromSeq);
    if (last?.end === "aborted" || last?.end === "aborted:drill") return "aborted";
    if (last?.halted && !last.end) return "halted";
    return "failed";
  };
  if (goal.kind === "start") {
    try {
      await runStart(venue.command, se.ev, report, opts);
      return "idle";
    } catch (err) {
      return failedOutcome(err);
    }
  }
  if (goal.kind === "flat") {
    try {
      await runFlat(venue.command, se.ev, report, { ...opts, ...(goal.consolidate && { consolidate: true }) });
      return "idle";
    } catch (err) {
      return failedOutcome(err);
    }
  }
  const r = await driveGoal(se.ev, goal, { ...opts, onTick: afterTick });
  if (r.outcome !== "idle") run.error = r.last.reason;
  return r.outcome;
}

/** The latest episode begun after `fromSeq`, folded. */
function journalLast(journal: Journal, fromSeq: number) {
  const a = journal.actions("episode").filter((x) => x.steps[0]!.seq > fromSeq).at(-1);
  return a ? new EpisodeLog(journal).load(a.id) : undefined;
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

/** How long recovery and the flatten may drive a goal: at least the stage deadline, and a command's own limit. */
const recoveryOptions = (venue: AcceptanceVenue, configs: RunConfigs) => ({
  pollMs: venue.pollMs,
  timeoutMs: Math.max(configs.acceptance.stageDeadlineSeconds * 1000, driveDefaults(venue.live).timeoutMs),
  now: () => venue.now(),
  sleep: (ms: number) => venue.sleep(ms),
});

/** The engine under the defaults with no faults (recovery, the flatten, the watch), its build retried. */
const defaultsEngine = (venue: AcceptanceVenue, configs: RunConfigs, swaps: SwapRecord[], what: string, print: (line: string) => void, restarted = false) =>
  retrying(venue, what, () => venue.engine(configs.base, NO_FAULTS, { restarted, swaps }), { print });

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

/** Drive `goal` on `se`, its outcome a recovery step (a throw recorded as "failed"). */
async function driveStep(venue: AcceptanceVenue, configs: RunConfigs, se: StageEngine, goal: Goal): Promise<RecoveryRecord["steps"][number]> {
  try {
    const r = await driveGoal(se.ev, goal, recoveryOptions(venue, configs));
    return { goal: goal.kind, outcome: r.outcome, reason: r.last.reason };
  } catch (err) {
    return { goal: goal.kind, outcome: "failed", reason: errorLine(err) };
  }
}

const UNWATCHED = "THE POSITION MAY BE UNHEDGED AND NOTHING WATCHES IT: run `npm run flatten -- --execute`, or restore the hedge by hand";

/**
 * After a failed stage (SERVICE-PLAN P8a1, "A failed stage"): under the defaults, the engine's invariants (an
 * emergency, the hedge restore: L2) and goal local (L3: staged USDC repaid, each venue toward its target on its own
 * cash; an episode of the stage's overlay is aborted to local once its keys settle); if that leaves the position unsafe,
 * flat (L4), and when even flat fails, the hedge restore alone (goal emergency-only). `partway`: a phase ended other
 * than planned after the stage acted (a mismatch after an image, a halt, a timeout, a venue failure). Not needed
 * otherwise when the position is safe with nothing open (the stage did nothing, or its phases all ended as planned and
 * an assertion failed): then the run only stops. `restarted`: a drilled kill's child was never rebuilt (everything
 * in-process is rebuilt first). Never throws: what it could not do is its record.
 */
async function recover(venue: AcceptanceVenue, configs: RunConfigs, swaps: SwapRecord[], print: (line: string) => void, why: string, o: { partway: boolean; restarted?: boolean }): Promise<RecoveryRecord> {
  const steps: RecoveryRecord["steps"] = [];
  let se: StageEngine;
  try {
    se = await defaultsEngine(venue, configs, swaps, "the recovery's engine", print, o.restarted ?? false);
  } catch (err) {
    print(`  RECOVERY FAILED: ${errorLine(err)}. ${UNWATCHED}`);
    return { why, steps: [{ goal: "local", outcome: "failed", reason: `no engine: ${errorLine(err)}` }], safe: false, reasons: [`no engine to recover with (${errorLine(err)}): ${UNWATCHED}`] };
  }
  let v = await verdictOf(venue, configs, se);
  if (!o.partway && v.episodesOpen === 0 && v.legsSafe) {
    if (v.safe) return { why, steps, safe: true, reasons: ["safe with nothing open, and the stage did not stop part-way: no recovery needed"] };
    print(`  recovery: NOT VERIFIED: ${v.unseen.join("; ")}; the legs last read are safe with nothing open, and nothing is driven on a venue that cannot be read: check them (npm run status)`);
    return { why, steps, safe: false, reasons: [...v.reasons, "the legs last read are safe with nothing open: no recovery driven on a venue that cannot be read"] };
  }
  print(`  recovery: ${v.reasons.join("; ") || (v.episodesOpen ? `${v.episodesOpen} episode(s) open` : "the stage stopped part-way")}: goal local under the defaults`);
  steps.push(await driveStep(venue, configs, se, { kind: "local" }));
  v = await verdictOf(venue, configs, se);
  // Flat only for what the legs show (or an episode left open), never for a read outage alone.
  if (!v.legsSafe || v.episodesOpen > 0) {
    print(`  recovery: still unsafe (${v.reasons.join("; ") || `${v.episodesOpen} episode(s) open`}): flat`);
    try {
      await runFlat(venue.command, se.ev, se.report, { ...recoveryOptions(venue, configs), flatten: true });
      steps.push({ goal: "flat", outcome: "idle", reason: "flattened" });
    } catch (err) {
      steps.push({ goal: "flat", outcome: "failed", reason: errorLine(err) });
    }
    v = await verdictOf(venue, configs, se);
    // Before giving up: the hedge restore (the engine's invariants alone).
    if (!v.legsSafe) {
      steps.push(await driveStep(venue, configs, se, { kind: "emergency-only" }));
      v = await verdictOf(venue, configs, se);
    }
  }
  if (!v.safe) print(`  RECOVERY DID NOT REACH A VERIFIED SAFE STATE (${v.reasons.join("; ")}). ${UNWATCHED}`);
  return { why, steps, safe: v.safe && v.episodesOpen === 0, reasons: v.reasons };
}

/**
 * The spend cap's flatten: flat from any state (runFlat's flatten: an open episode of another goal handed over to flat
 * by the operator), its engine build retried; when flat fails, the hedge restore before giving up. Never throws.
 */
async function flatten(venue: AcceptanceVenue, configs: RunConfigs, swaps: SwapRecord[], print: (line: string) => void, why: string): Promise<RecoveryRecord> {
  print(`Flattening: ${why}`);
  const steps: RecoveryRecord["steps"] = [];
  let se: StageEngine | undefined;
  try {
    se = await defaultsEngine(venue, configs, swaps, "the flatten's engine", print);
    await runFlat(venue.command, se.ev, se.report, { ...recoveryOptions(venue, configs), flatten: true });
    steps.push({ goal: "flat", outcome: "idle", reason: "flattened" });
  } catch (err) {
    steps.push({ goal: "flat", outcome: "failed", reason: errorLine(err) });
    if (se) steps.push(await driveStep(venue, configs, se, { kind: "emergency-only" }));
  }
  if (!se) {
    print(`  FLATTEN FAILED: no engine. ${UNWATCHED}`);
    return { why, steps, safe: false, reasons: [`not flattened: no engine. ${UNWATCHED}`] };
  }
  const v = await verdictOf(venue, configs, se);
  const safe = v.safe && v.flat;
  if (!safe) print(`  FLATTEN DID NOT REACH FLAT (${v.reasons.join("; ") || "a leg is still open"}). ${UNWATCHED}`);
  return { why, steps, safe, reasons: [...v.reasons, ...(v.flat ? ["flat"] : ["a leg is still open"])] };
}

/**
 * Between invocations (live): the engine's invariants, goal emergency-only under the defaults (an emergency, the hedge
 * restore), ticked every monitor.intervalSeconds until the signal from `start()` is aborted: the position is never left
 * unwatched while a reviewer reads the records. P8a2 and P7b replace it with `lfa run --emergency-only`.
 */
export async function watchPosition(
  venue: AcceptanceVenue,
  configs: RunConfigs,
  o: NonNullable<RunOptions["watch"]> & { print: (line: string) => void; dir: string; swaps: SwapRecord[] },
): Promise<void> {
  const intervalMs = o.intervalMs ?? configs.base.monitor.intervalSeconds * 1000;
  let se: StageEngine;
  try {
    se = await defaultsEngine(venue, configs, o.swaps, "the watch's engine", o.print);
  } catch (err) {
    o.print(`\nTHE POSITION IS OPEN AND NOT WATCHED: the watch's engine could not be built (${errorLine(err)}). Start \`lfa run --emergency-only\` (P7b) or watch it by hand.`);
    return;
  }
  const signal = o.start();
  o.print(`\nThe position is open: watched here (the engine's invariants under the defaults: an emergency, the hedge restore; every ${intervalMs / 1000} s) until Ctrl-C. The records can be read meanwhile: ${o.dir}`);
  let said = "";
  for (let n = 1; !signal.aborted; n++) {
    let acted = false;
    try {
      const t = await se.ev.engine.tick({ kind: "emergency-only" });
      await se.report.afterTick(t);
      await o.onTick?.(t, n);
      acted = t.status === "ran" || t.status === "ended";
      const line = `${t.status}: ${t.reason}`;
      if (t.status !== "idle" && line !== said) o.print(`  watch: ${line}`);
      said = line;
    } catch (err) {
      o.print(`  watch: the tick failed (${errorLine(err)}): again in ${intervalMs / 1000} s`);
    }
    if (!acted && !signal.aborted) await Promise.race([venue.sleep(intervalMs), new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
  }
  o.print("\nTHE POSITION IS NOW UNWATCHED: nothing acts on an emergency until the next stage runs or `lfa run --emergency-only` (P7b) is started.");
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
  spendOf(costed(episodesSince(journal, anchor.startSeq), transfersSince(journal, anchor.startSeq)), anchor.equityUsd - equityOf(snap));

/** Continue the latest live run (see runRefusal), else start one at `seq` and the equity of `snap`. Throws a refusal. */
function openRun(venue: AcceptanceVenue, o: RunOptions, seq: number, snap: EngineSnapshot): { dir: string; anchor: RunAnchor; continued: boolean } {
  let previous: RunAnchor["previous"];
  if (venue.label === "live") {
    const latest = latestRun(venue.logsDir);
    const spent = latest && !latest.anchor.complete ? spentSince(venue.journal, latest.anchor, snap).usd : undefined;
    const refusal = runRefusal(latest, o, spent);
    if (refusal) throw new Error(`acceptance refused: ${refusal}`);
    if (latest && !latest.anchor.complete) {
      if (!o.newRun) return { ...latest, continued: true };
      previous = { dir: latest.dir, spentUsd: spent!, acknowledgedUsd: o.acknowledgeSpendUsd!, ...(latest.anchor.capped && { capped: latest.anchor.capped }) };
    }
  }
  const at = venue.now();
  const dir = recordDir(venue.logsDir, at, venue.label === "live" ? undefined : venue.label);
  const anchor: RunAnchor = { startedAt: at, startSeq: seq, equityUsd: equityOf(snap), venue: venue.label, profile: o.profile.name, method: o.method, stages: [], ...(previous && { previous }) };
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
    ...(p.drill && { drill: p.drill }),
    ...(p.undrilled && { undrilled: p.undrilled }),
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
