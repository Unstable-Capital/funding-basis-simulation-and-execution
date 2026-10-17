/**
 * A stage's child (SERVICE-PLAN P8a1/P8a2 step 5): the one that holds the journal's writer lock and acts, while the
 * supervisor (harness.ts) only reads. One call runs either
 * - a phase's journaled setup (the operator's transfer, `lfa bridge`), or
 * - a goal to its end under the stage's overlay (quiescent; or, where the phase says `until: "episode"`, the end of its
 *   first episode, so that the stage drops its overlay at once), with the phase's drill armed; or
 * - one of the supervisor's own errands under the defaults with no drill: recovery's goals (local, flat, the hedge
 *   restore) and the spend cap's flatten.
 *
 * The same function runs in the supervisor's own process (the rehearsal on a fork, sim-world in the unit tests: a
 * drilled kill is a SimulatedKill, `restarted` rebuilds everything in-process) and in `lfa acceptance --child` (a
 * drilled kill is a SIGKILL of that process; the supervisor starts a new child with the same overlay, so the config
 * hash matches and the engine resumes its episode by its keys).
 *
 * The drill is armed as production arms it (loadFaults: LFA_FAULTS and --drill), its journaled firings and recoveries
 * replayed only after LFA_FAULTS_SINCE, the journal's last seq when the stage began (the interface shared with
 * exec/faults.ts): an earlier stage's firings never consume, nor its recoveries disarm, a later stage's drill (L7a's L3
 * recovery would otherwise disarm L7b's `reject until`). The stage deadline expires its `reject until` faults.
 *
 * What it ran is in its result: the outcome, the ticks (for "hedged after every group") and the resizes' quotes (A6), the
 * setup's transfer. A child process appends its ticks and swaps to files as they come (a SIGKILL loses none) and writes
 * the result at its end: childFiles, readChildResult.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { TransferRequest } from "../bridge/command.ts";
import type { Transfer } from "../bridge/types.ts";
import { errorLine } from "../chain/rpc.ts";
import { runFlat, runStart } from "../cli/engine-command.ts";
import { driveGoal, episodeEntries } from "../cli/engine-venue.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { configHash, type EngineSnapshot, type Faults, type Goal, type TickResult } from "../engine/types.ts";
import { isKill } from "../exec/drill.ts";
import { loadFaults } from "../exec/faults.ts";
import type { Journal } from "../state/journal.ts";
import type { RunConfigs } from "./config.ts";
import { costed, spendLimit } from "./spend.ts";
import { episodesSince, tickSample, transfersSince, type SwapRecord, type TickSample } from "./evidence.ts";
import type { AcceptanceVenue, StageEngine } from "./harness.ts";

/** The shared interface with exec/faults.ts loadFaults: replay only the journal's episode entries after this seq. */
export const FAULTS_SINCE = "LFA_FAULTS_SINCE";

/** A venue call the harness makes itself (an engine build, a reading, the venue's extras): tried this many times. */
export const ENGINE_TRIES = 5;
/** …backing off 2, 4, 8, 16 s between tries, on the venue's clock (Hyperliquid's info API can take over 10 s). */
const BACKOFF_MS = 2_000;

/** The spend cap was reached during a stage: the stage stops, and the run flattens. */
export class SpendCapReached extends Error {}

/** `f`, tried up to `tries` times, backing off on the venue's clock; no retry once `deadline` passed (one try at least). */
export async function retrying<T>(venue: Pick<AcceptanceVenue, "now" | "sleep">, what: string, f: () => Promise<T>, o: { deadline?: number; print?: (line: string) => void; tries?: number } = {}): Promise<T> {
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

/** Both venues' read failures of a reading (createReadFresh's `down`), or undefined when both were read. */
export const downOf = (s: EngineSnapshot): string | undefined => [s.down.base && `Base: ${s.down.base}`, s.down.hl && `Hyperliquid: ${s.down.hl}`].filter(Boolean).join("; ") || undefined;

/**
 * A reading that saw both venues (no leg handed back from an earlier reading): retried while a venue is down; the last
 * reading, `down` set, when they stay so; the error when none came at all.
 */
export async function readClean(venue: Pick<AcceptanceVenue, "now" | "sleep">, read: () => Promise<EngineSnapshot>): Promise<EngineSnapshot> {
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

/**
 * A drill's faults as production arms them (see the module comment): loadFaults over LFA_FAULTS with --drill, the
 * journal's episode entries replayed after LFA_FAULTS_SINCE. loadFaults filters on LFA_FAULTS_SINCE itself once
 * exec/faults.ts carries the shared interface; the filter here keeps it so on any build.
 */
export function drillFaults(env: NodeJS.ProcessEnv, argv: readonly string[], journal: Journal): Faults {
  const raw = env[FAULTS_SINCE];
  const since = raw === undefined || raw === "" ? undefined : Number(raw);
  if (since !== undefined && !(Number.isInteger(since) && since >= 0)) throw new Error(`${FAULTS_SINCE} must be a journal seq (a whole number), not "${raw}"`);
  return loadFaults(env, argv, episodeEntries(journal).filter((e) => since === undefined || e.seq > since));
}

/** What a child runs (see the module comment). */
export interface ChildCall {
  /** For the record and the child's log: "L3 phase 1", "recovery", "the spend cap's flatten". */
  label: string;
  /** The stage's overlay (raw config merged over the run's base): the defaults when absent. */
  overlay?: object;
  run: { setup: TransferRequest } | { goal: Goal; flatten?: boolean; until?: "episode" };
  /** LFA_FAULTS of the phase and LFA_FAULTS_SINCE (the stage's start), when the run is drilled. */
  drill?: { spec: string; since: number };
  /** The journal seq the phase began after: its episodes, the outcome of a command that throws. */
  fromSeq: number;
  /** When it stops, on the venue's clock (ms): the stage deadline (its `reject until` faults expire then). */
  deadline: number;
  /** The spend cap, costed from the journal: stop once the spend since `fromSeq` reaches `limitUsd`. */
  spend?: { fromSeq: number; limitUsd: number };
  /**
   * The config hash the supervisor plan-checked for this call (the phase's; the defaults' for its own errands): a child
   * whose config (the base with its overlay) hashes otherwise refuses before it builds anything that acts (a stale
   * overlay file, say).
   */
  configHash?: string;
}

export interface ChildResult {
  /** done: it ran to its end (`outcome`) · killed: a drill's kill stopped it (a new child resumes with the same overlay). */
  exit: "done" | "killed";
  /** idle: the goal reached · aborted: a rewind took over · halted: L5 · timeout · failed: an error (`error`). */
  outcome?: "idle" | "aborted" | "halted" | "timeout" | "failed";
  error?: string;
  /** The last tick's reason. */
  reason?: string;
  /** The spend cap stopped it (why). */
  capped?: string;
  /** The config hash it ran under (the same for the same overlay: a restarted child resumes the episode). */
  configHash?: string;
  /** false: it never got going (its engine could not be built, or the process failed before running): nothing acted. */
  started?: false;
  /** It refused to start (its config was not the plan-checked one, or the supervisor is stopping): starting it again would not help. */
  refused?: true;
  /** The setup's transfer. */
  transfer?: { id: string; transfer?: Transfer };
  ticks: TickSample[];
  swaps: SwapRecord[];
}

/** What a child needs of its venue: the AcceptanceVenue's engine and transfer, its clock and the commands' context. */
export type ChildHost = Pick<AcceptanceVenue, "engine" | "transfer" | "command" | "journal" | "now" | "sleep" | "pollMs">;

/** Where a child puts its ticks and swaps as they come (in-process: arrays; a child process: files too). */
export interface ChildSink {
  ticks: TickSample[];
  swaps: SwapRecord[];
}

/** The child stopped on purpose: the phase's first episode ended (`until: "episode"`). */
class EpisodeEnded extends Error {}
/** The child was asked to stop (SIGTERM, Ctrl-C): after the tick in progress. */
class Stopped extends Error {}

/**
 * Run `call` (see the module comment) on `host` with `faults`, its ticks and swaps into `sink`. `restarted`: a new child
 * after a drilled kill (in-process, everything is rebuilt first). A drilled kill throws (SimulatedKill) or kills the
 * process; the spend cap ends it "failed" with `capped`; any other failure ends it "failed" (or as the journal ended
 * its episode). Never throws but a kill.
 */
export async function runChild(host: ChildHost, configs: RunConfigs, call: ChildCall, o: { faults: Faults; restarted: boolean; sink: ChildSink; print?: (line: string) => void; stop?: AbortSignal }): Promise<ChildResult> {
  const config = configs.with(call.overlay);
  const hash = configHash(config);
  const done = (r: Omit<ChildResult, "exit" | "ticks" | "swaps" | "configHash">): ChildResult => ({ exit: "done", configHash: hash, ...r, ticks: o.sink.ticks, swaps: o.sink.swaps });
  // Only under the config the supervisor plan-checked: checked before anything is built.
  if (call.configHash !== undefined && hash !== call.configHash) {
    return done({ outcome: "failed", started: false, refused: true, error: `refused: this child's config (the base with its overlay) hashes to ${hash.slice(0, 12)}, not the ${call.configHash.slice(0, 12)} its supervisor plan-checked (a stale overlay file?): nothing built, nothing acted` });
  }
  let se: StageEngine;
  try {
    se = await retrying(host, o.restarted ? "the restarted child" : "the child's engine", () => host.engine(config, o.faults, { restarted: o.restarted, swaps: o.sink.swaps }), { deadline: call.deadline, ...(o.print && { print: o.print }) });
  } catch (err) {
    if (isKill(err)) throw err;
    return done({ outcome: "failed", error: errorLine(err), started: false });
  }
  if ("setup" in call.run) {
    try {
      // A write: never retried (the journaled bridge command is what a rerun follows).
      const t = await host.transfer(se, call.run.setup);
      return done({ outcome: "idle", transfer: t });
    } catch (err) {
      if (isKill(err)) throw err;
      return done({ outcome: "failed", error: errorLine(err) });
    }
  }
  const { goal, until } = call.run;
  const flatten = call.run.flatten ?? false;
  const opts = { pollMs: host.pollMs, timeoutMs: Math.max(0, call.deadline - host.now()), now: () => host.now(), sleep: (ms: number) => host.sleep(ms) };
  let expired = false;
  let last: TickResult | undefined;
  const afterTick = async (t: TickResult) => {
    last = t;
    o.sink.ticks.push(tickSample(t, host.now()));
    if (!expired && host.now() >= call.deadline) {
      // The stage deadline disarms its `reject until` faults (decision 5, Fault drills).
      o.faults.expire();
      expired = true;
    }
    await se.report.afterTick(t);
    if (call.spend) checkSpend(host.journal, call.spend);
    if (until === "episode" && t.status === "ended" && t.end === "completed") throw new EpisodeEnded();
    if (o.stop?.aborted) throw new Stopped();
  };
  const report = { ...se.report, afterTick };
  const failed = (err: unknown): ChildResult => {
    if (isKill(err)) throw err;
    if (err instanceof SpendCapReached) return done({ outcome: "failed", error: err.message, capped: err.message, ...(last && { reason: last.reason }) });
    if (err instanceof EpisodeEnded) return done({ outcome: "idle", reason: last!.reason });
    if (err instanceof Stopped) return done({ outcome: "failed", error: "stopped (SIGTERM or Ctrl-C) after the tick in progress", ...(last && { reason: last.reason }) });
    const end = latestEpisode(host.journal, call.fromSeq);
    const outcome = end?.end === "aborted" || end?.end === "aborted:drill" ? "aborted" : end?.halted && !end.end ? "halted" : "failed";
    return done({ outcome, error: errorLine(err), ...(last && { reason: last.reason }) });
  };
  try {
    if (goal.kind === "start") {
      await runStart(host.command, se.ev, report, opts);
      return done({ outcome: "idle", ...(last && { reason: last.reason }) });
    }
    if (goal.kind === "flat") {
      await runFlat(host.command, se.ev, report, { ...opts, ...(goal.consolidate && { consolidate: true }), ...(flatten && { flatten: true }) });
      return done({ outcome: "idle", ...(last && { reason: last.reason }) });
    }
    const r = await driveGoal(se.ev, goal, { ...opts, onTick: afterTick });
    return done({ outcome: r.outcome, reason: r.last.reason, ...(r.outcome !== "idle" && { error: r.last.reason }) });
  } catch (err) {
    return failed(err);
  }
}

/** Stop the child when the costed spend since `fromSeq` reached `limitUsd` (from the journal: no read per tick). */
export function checkSpend(journal: Journal, s: { fromSeq: number; limitUsd: number }): void {
  const usd = costed(episodesSince(journal, s.fromSeq), transfersSince(journal, s.fromSeq));
  if (usd >= s.limitUsd) throw new SpendCapReached(`${usd.toFixed(2)} USD costed since the run started, at maxSpendUsd − flattenReserveUsd (${s.limitUsd.toFixed(2)})`);
}

/** The run's spend cap as a child checks it. */
export const spendCall = (configs: RunConfigs, fromSeq: number) => ({ fromSeq, limitUsd: spendLimit(configs.acceptance) });

/** The latest episode begun after `fromSeq`, folded. */
export function latestEpisode(journal: Journal, fromSeq: number) {
  const a = journal.actions("episode").filter((x) => x.steps[0]!.seq > fromSeq).at(-1);
  return a ? new EpisodeLog(journal).load(a.id) : undefined;
}

// ── A child process's files ──────────────────────────────────────────────────────────────────────────────────────

/** A child process's files, beside each other: its spec (its call), its result, and its ticks and swaps as they came (its overlay is the phase's file). */
export interface ChildFiles {
  spec: string;
  result: string;
  ticks: string;
  swaps: string;
  log: string;
}

export const childFiles = (stem: string): ChildFiles => ({ spec: `${stem}.child.json`, result: `${stem}.result.json`, ticks: `${stem}.ticks.ndjson`, swaps: `${stem}.swaps.ndjson`, log: `${stem}.log` });

/** JSON with bigints kept (a resize's quote carries them): `{"$bigint": "…"}`. */
export const encodeJson = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? { $bigint: String(x) } : x));
export const decodeJson = <T>(text: string): T =>
  JSON.parse(text, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) && typeof (x as { $bigint?: unknown }).$bigint === "string" && Object.keys(x).length === 1 ? BigInt((x as { $bigint: string }).$bigint) : x)) as T;

/** Write `value` to `path` atomically (a temp file renamed): a reader never sees half of it. */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** A sink whose ticks and swaps are also appended to the child's files as they come (a SIGKILL loses none). */
export function fileSink(f: Pick<ChildFiles, "ticks" | "swaps">): ChildSink {
  const sink: ChildSink = { ticks: [], swaps: [] };
  const appending = <T>(arr: T[], path: string) => {
    arr.push = (...items: T[]) => {
      for (const x of items) appendFileSync(path, `${encodeJson(x)}\n`);
      return Array.prototype.push.apply(arr, items);
    };
  };
  appending(sink.ticks, f.ticks);
  appending(sink.swaps, f.swaps);
  return sink;
}

const lines = <T>(path: string): T[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .flatMap((l) => {
          try {
            return [decodeJson<T>(l)];
          } catch {
            return []; // a line torn by a SIGKILL mid-write
          }
        })
    : [];

/** What a child process left: its result (undefined when it wrote none: killed, or failed before its end), ticks and swaps. */
export function readChildResult(f: ChildFiles): { result?: Omit<ChildResult, "ticks" | "swaps">; ticks: TickSample[]; swaps: SwapRecord[] } {
  const result = existsSync(f.result) ? decodeJson<Omit<ChildResult, "ticks" | "swaps">>(readFileSync(f.result, "utf8")) : undefined;
  return { ...(result && { result }), ticks: lines<TickSample>(f.ticks), swaps: lines<SwapRecord>(f.swaps) };
}
