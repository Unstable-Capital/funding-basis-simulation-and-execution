/**
 * The body of `lfa acceptance --child --stage <label> [--overlay <file>] [--drill] --capital <n>` (SERVICE-PLAN P8a2,
 * processes.ts), given its venue. Its flags are the contract's (engine/types.ts LFA_COMMANDS.acceptance); what else the
 * supervisor hands it is in the child spec, a JSON file named by LFA_ACCEPTANCE_CHILD (ChildSpec), with LFA_FAULTS and
 * LFA_FAULTS_SINCE beside it for a drilled phase:
 *
 * - a call (`call`, `result`): child.ts runChild on the venue, holding the journal's writer lock, its drill armed as
 *   production arms it (drillFaults: loadFaults over LFA_FAULTS with --drill, replayed after LFA_FAULTS_SINCE), its
 *   ticks and swaps appended to files as they come, its result written at its end (atomically); a drilled kill
 *   SIGKILLs the process before that;
 * - the daemon's stand-in on a fork (`daemon: run | emergency-only`; `lfa run` refuses mode fork): daemon/daemon.ts's
 *   loop on the same wiring, under the defaults with no drill, until SIGTERM.
 * `fork`: the scripted fork twin's venue descriptor (fork.ts), mode fork only; live without it.
 *
 * The CLI builds the venue (cli/acceptance.ts: live, or the fork twin's); the unit tests hand sim-world's.
 */
import { readFileSync } from "node:fs";
import type { Journal } from "../state/journal.ts";
import { NO_FAULTS, type Faults, type Goal } from "../engine/types.ts";
import { Daemon, type DaemonVenue } from "../daemon/daemon.ts";
import type { Logger } from "../log/logger.ts";
import type { Alerter } from "../monitor/alerts.ts";
import { childFiles, decodeJson, drillFaults, encodeJson, fileSink, runChild, writeAtomic, type ChildCall, type ChildHost } from "./child.ts";
import type { RunConfigs } from "./config.ts";

/** The environment variable naming a child's spec file (the supervisor writes it). */
export const CHILD_SPEC = "LFA_ACCEPTANCE_CHILD";

/** What the supervisor hands a child beyond its flags (the file LFA_ACCEPTANCE_CHILD names). */
export interface ChildSpec {
  /** A call: what to run (its overlay is --overlay's file, its drill LFA_FAULTS with --drill), and where its result goes. */
  call?: Omit<ChildCall, "overlay" | "drill">;
  result?: string;
  /** Or the fork's stand-in for `lfa run` (`run`) or `lfa run --emergency-only`. */
  daemon?: "run" | "emergency-only";
  /** The scripted fork twin's venue descriptor (fork.ts ForkVenueFile), mode fork only. */
  fork?: string;
}

export interface ChildArgs {
  /** For the log: the stage and phase, or the errand. */
  stage: string;
  overlay?: string;
  call?: ChildCall;
  result?: string;
  drill: boolean;
  daemon?: "run" | "emergency-only";
  fork?: string;
}

/** The child's arguments: its flags (parseArgs' values, cli/acceptance.ts) and the spec LFA_ACCEPTANCE_CHILD names. */
export function childArgs(v: { stage?: string; overlay?: string; drill?: boolean }, env: NodeJS.ProcessEnv): ChildArgs {
  const path = env[CHILD_SPEC];
  if (!path) throw new Error(`--child runs what its supervisor wrote: ${CHILD_SPEC} names that file (lfa acceptance starts its children itself)`);
  const spec = decodeJson<ChildSpec>(readFileSync(path, "utf8"));
  const fork = spec.fork !== undefined ? { fork: spec.fork } : {};
  if (spec.daemon !== undefined) {
    if (spec.daemon !== "run" && spec.daemon !== "emergency-only") throw new Error(`the child spec's daemon is run or emergency-only, not ${String(spec.daemon)}`);
    if (v.drill || v.overlay || spec.call) throw new Error("the daemon's stand-in takes no drill, overlay or call: it runs the defaults, as lfa run does");
    return { stage: v.stage ?? `daemon ${spec.daemon}`, drill: false, daemon: spec.daemon, ...fork };
  }
  if (!spec.call || !spec.result) throw new Error(`the child spec ${path} has neither a call with its result file nor a daemon`);
  return { stage: v.stage ?? spec.call.label, ...(v.overlay && { overlay: v.overlay }), call: spec.call as ChildCall, result: spec.result, drill: v.drill ?? false, ...fork };
}

/** What a child process acts with: the venue's harness (its engines, the operator's transfer), the run's configs, its journal (held). */
export interface ChildVenue {
  host: ChildHost;
  configs: RunConfigs;
  /** The data directory's journal, this process its writer. */
  journal: Journal;
  /** The daemon's stand-in: the engine on the venue under the defaults, no faults (engineVenue's result). */
  daemon?(): Promise<DaemonVenue>;
  log: Logger;
  alerter: Alerter;
}

/**
 * Run the child (see the module comment). `argv` and `env` are what production arms a drill from (process.argv and
 * process.env; a test's own). `stop` (SIGTERM, Ctrl-C) ends a call after the tick in progress and the daemon's loop
 * likewise. `restarted`: sim-world only (an in-process "process" after a kill rebuilds everything first).
 */
export async function childProcess(a: ChildArgs, v: ChildVenue, o: { env: NodeJS.ProcessEnv; argv: readonly string[]; stop?: AbortSignal; print?: (line: string) => void; restarted?: boolean; intervalMs?: number }): Promise<void> {
  if (a.daemon) {
    if (!v.daemon) throw new Error("this venue has no daemon stand-in: live, the supervisor runs `lfa run` itself");
    const ev = await v.daemon();
    const goal: Goal = { kind: a.daemon };
    const daemon = new Daemon({ goal, build: async () => ev, config: ev.config, alerter: v.alerter, log: v.log, ...(o.intervalMs !== undefined && { intervalMs: o.intervalMs }) });
    o.stop?.addEventListener("abort", () => daemon.stop("SIGTERM"), { once: true });
    if (o.stop?.aborted) daemon.stop("SIGTERM");
    await daemon.run();
    return;
  }
  const call: ChildCall = { ...a.call! };
  if (a.overlay) call.overlay = JSON.parse(readFileSync(a.overlay, "utf8")) as object;
  const files = childFiles(a.result!.replace(/\.result\.json$/, ""));
  // Armed as production arms it: LFA_FAULTS with --drill (loadFaults), whatever the call says.
  const faults: Faults = drillFaults(o.env, o.argv, v.journal);
  const r = await runChild(v.host, v.configs, call, { faults, restarted: o.restarted ?? false, sink: fileSink(files), ...(o.print && { print: o.print }), ...(o.stop && { stop: o.stop }) });
  const { ticks: _t, swaps: _s, ...result } = r;
  writeAtomic(a.result!, encodeJson(result));
}
