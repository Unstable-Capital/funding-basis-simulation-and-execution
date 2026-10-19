/**
 * A supervised acceptance run's processes (SERVICE-PLAN P8a2): the supervisor (harness.ts, `lfa acceptance`) never
 * takes the journal's writer lock nor acts on a venue; these do, each its own process:
 *
 * - **Children**, `lfa acceptance --child --stage <label> [--overlay <file>] --capital <n> [--drill]` (the contract's
 *   flags), the rest of what to run in the spec file LFA_ACCEPTANCE_CHILD names (child-process.ts ChildSpec: the call,
 *   its result file), LFA_FAULTS and LFA_FAULTS_SINCE set for a drilled phase (child.ts runChild in that process): it
 *   takes the lock and ticks the engine until quiescent (or its first episode's end), appending its ticks and swaps to
 *   files as they come, and writes its result at its end. Its overlay file carries the phase's plan-checked config hash
 *   in its name and is written by the phase's first child (a restart reads the very file); the call names that hash
 *   too, and a child given any other config refuses before it builds anything that acts. A drilled kill is a SIGKILL:
 *   the supervisor starts a new one with the same overlay file, so the config hash matches and the episode resumes by
 *   its keys. A child that exits without a result and journaled nothing (Hyperliquid's info timing out at its start,
 *   say) is started again, a bounded number of times with backoff, restarts and recovery's children included.
 * - **The daemon** of a `daemon` phase (L5's re-centre at the default triggers): `lfa run`, LFA_FAULTS, LFA_FAULTS_SINCE
 *   and LFA_OVERLAY stripped from its environment and no --drill (lfa run refuses them), until the journal shows it
 *   quiescent (an episode begun since the phase, all ended, nothing in flight, no arrival of ours waiting for goal run
 *   to plan it within EXECUTION.creditWaitMs: arrivals.ts arrivalPending, for two daemon intervals), or the run's
 *   spend cap is reached (checked on the journal at every look, as a child checks it after every tick), then SIGTERM;
 *   the supervisor acts on nothing before it has exited.
 * - **The watcher**, `lfa run --emergency-only` (the engine's invariants: an emergency, the hedge restore), detached in
 *   its own session with its output to a log, and restarted on failure (every exit but a clean stop, 0, and a refusal
 *   the operator must fix, 78: lfa run's exit codes) after 30 s, as systemd restarts lfa.service, so that it outlives
 *   the invocation (a reviewer reads each stage's record before the next `--only`) and a transient start-up failure or
 *   a later crash does not leave the position unwatched. It holds the journal whenever no child does (W): between
 *   stages, and within a stage through the supervisor's own reads (preconditions, plan checks, evidence, recovery's
 *   verdicts), stopped just before each child (or `lfa run`) starts and started again just after it ends (harness.ts),
 *   so a supervisor that dies while no child runs leaves the position watched. Its process group and that group
 *   leader's start time are kept in logs/acceptance-watcher.json; unwatch() stops it (SIGTERM to the group, then waits
 *   for every process of it to exit) when that pid is still the process recorded (its start time the same), whether or
 *   not it holds the journal's lock yet; a reused pid is left alone, and a pid that cannot be identified fails P.lock.
 *
 * Every process is started in its own session (`detached`): a terminal's hangup or Ctrl-C reaches the supervisor only,
 * which stops the process in progress after its tick (SIGTERM) and starts the watcher before it exits (interrupt()).
 * A child whose supervisor dies (SIGKILL, a crash) stops after its tick and starts the watcher itself
 * (child-process.ts stopWiring, cli/acceptance.ts): the open overlay episode is then the watcher's `lfa run`'s, which
 * aborts it to local once its keys settle and acts on emergencies meanwhile.
 *
 * On a fork (the scripted twin) `lfa run` refuses the mode, so the daemon and the watcher are a child running the
 * same daemon loop (daemon/daemon.ts) on the same wiring: `lfa acceptance --child`, its spec's `daemon` run or
 * emergency-only.
 *
 * How another `lfa` command is run: the binary runs itself (`lfa <command> …`; `lfa acceptance` needs the dispatcher's
 * entry, a cross-phase request to cli/lfa.ts); from source, this Node with tsx on src/cli/<command>.ts.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BRIDGE_KIND } from "../bridge/types.ts";
import { ROOT } from "../config/data-dir.ts";
import { journalHolder } from "../daemon/lock.ts";
import { ACCEPTANCE_WATCHER } from "../daemon/startup.ts";
import { arrivalPending } from "../engine/arrivals.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { EPISODE_KIND } from "../engine/types.ts";
import type { Journal } from "../state/journal.ts";
import { result } from "./assertions.ts";
import { CHILD_SPEC, type ChildSpec } from "./child-process.ts";
import { checkSpend, childFiles, encodeJson, FAULTS_SINCE, latestEpisode, readChildResult, SpendCapReached, writeAtomic, type ChildCall, type ChildResult } from "./child.ts";
import { episodeSeq, journalSeq } from "./evidence.ts";
import type { Children, Supervisor } from "./harness.ts";

/** A process to start: its executable, arguments and full environment (nothing inherited beyond it). */
export interface Command {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface Proc {
  readonly pid: number;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  kill(signal: NodeJS.Signals): void;
}

/** How the supervisor starts and signals processes (node's child_process; a test's in-process stand-in). */
export interface Spawner {
  /**
   * A process the supervisor waits for, its output relayed through `print` (each line after `prefix`) and kept in
   * `log`; in a session of its own (terminal signals reach the supervisor only, which forwards what it means).
   */
  spawn(cmd: Command, o: { log: string; print: (line: string) => void; prefix: string }): Proc;
  /**
   * A process that outlives the supervisor (the watcher): its own session and process group (its pid the group's),
   * its output to `log` only; with `restart`, run again `delaySeconds` after every exit but 0 (stopped) and 78
   * (refused until the operator changes something).
   */
  detach(cmd: Command, o: { log: string; restart?: { delaySeconds: number } }): Proc;
  /** Whether `pid` lives (`group`: whether any process of the group `pid` leads lives). */
  alive(pid: number, o?: { group?: boolean }): boolean;
  /** Signal a process this one did not start (an earlier invocation's watcher); `group`: every process of its group. */
  signal(pid: number, signal: NodeJS.Signals, o?: { group?: boolean }): void;
  /** When `pid` started (Linux: /proc/<pid>/stat's starttime), to tell it from a later process given the same pid; undefined when gone or unknown. */
  startTime(pid: number): string | undefined;
  /** The process group of `pid`, where it can be read. */
  group(pid: number): number | undefined;
}

/**
 * Variables a supervisor never passes on: a drill is armed per phase (LFA_FAULTS, LFA_FAULTS_SINCE), an overlay and a
 * spec are a child's own files, and only the watcher is the watcher (ACCEPTANCE_WATCHER).
 */
const STRIPPED = ["LFA_FAULTS", FAULTS_SINCE, "LFA_OVERLAY", CHILD_SPEC, ACCEPTANCE_WATCHER];

/**
 * The environment of a process the supervisor starts: its own without STRIPPED, the data directory and the config
 * override made absolute (a source child runs in the implementation directory), and a drilled phase's LFA_FAULTS and
 * LFA_FAULTS_SINCE (the stage's start: the interface shared with exec/faults.ts).
 */
export function processEnv(env: NodeJS.ProcessEnv, o: { dataDir: string; drill?: { spec: string; since: number }; spec?: string }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !STRIPPED.includes(k)));
  out.LFA_DATA_DIR = resolve(o.dataDir);
  if (env.LFA_CONFIG) out.LFA_CONFIG = resolve(env.LFA_CONFIG);
  if (o.spec) out[CHILD_SPEC] = resolve(o.spec);
  if (o.drill) {
    out.LFA_FAULTS = o.drill.spec;
    out[FAULTS_SINCE] = String(o.drill.since);
  }
  return out;
}

/** `lfa <command> <args>` as this build runs it (see the module comment). */
export function lfaCommand(command: "acceptance" | "run", args: string[], env: NodeJS.ProcessEnv, root = ROOT): Command {
  if (!root) return { file: process.execPath, args: [command, ...args], env };
  return { file: process.execPath, args: ["--import", "tsx", join(root, "src/cli", `${command}.ts`), ...args], env, cwd: root };
}

/**
 * The restart loop around a detached process (Spawner.detach's `restart`), POSIX sh: `$1` the delay, the rest the
 * command. A clean stop (0) and a refusal (78) end it; any other exit, a signal included, runs it again after the
 * delay. SIGTERM to the group ends the loop and the process together (the shell has no trap: it dies at once).
 */
export const RESTART_LOOP = [
  'PATH="${PATH:-/usr/bin:/bin}"',
  'd="$1"; shift; n=0',
  "while :; do",
  '  "$@"; c=$?',
  '  case "$c" in 0|78) exit "$c" ;; esac',
  "  n=$((n + 1))",
  '  echo "[acceptance watcher] $(date -u +%Y-%m-%dT%H:%M:%SZ): exited $c: started again in $d s (restart $n)"',
  '  sleep "$d"',
  "done",
].join("\n");

/** /proc/<pid>/stat's fields after the command name (which may hold spaces): [state, ppid, pgrp, …]. */
const statFields = (pid: number): string[] | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return undefined;
  }
};

/**
 * node's child_process (see Spawner). Every process writes straight to its log file (its stdout and stderr the file's
 * descriptor), never to a pipe of this one: a child, `lfa run` or the watcher outlives a supervisor that dies (or, the
 * watcher, one that is done) without a broken pipe ending it at its next line of output. An attached process's lines
 * are relayed from the file as they come. Every process is started detached (setsid): a terminal's SIGHUP or SIGINT
 * reaches only the supervisor.
 */
export const nodeSpawner: Spawner = {
  spawn(cmd, o) {
    mkdirSync(dirname(o.log), { recursive: true });
    const fd = openSync(o.log, "a");
    let offset = fstatSync(fd).size;
    const p = spawn(cmd.file, cmd.args, { env: cmd.env, ...(cmd.cwd && { cwd: cmd.cwd }), detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    let partial = "";
    const relay = () => {
      let size: number;
      try {
        size = statSync(o.log).size;
      } catch {
        return;
      }
      if (size <= offset) return;
      const buf = Buffer.alloc(size - offset);
      const r = openSync(o.log, "r");
      try {
        readSync(r, buf, 0, buf.length, offset);
      } finally {
        closeSync(r);
      }
      offset = size;
      const lines = (partial + buf.toString()).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) o.print(`${o.prefix}${line}`);
    };
    const timer = setInterval(relay, 250);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      p.once("exit", (code, signal) => {
        clearInterval(timer);
        relay();
        if (partial) o.print(`${o.prefix}${partial}`);
        r({ code, signal });
      }),
    );
    return { pid: p.pid ?? -1, exited, kill: (s) => void p.kill(s) };
  },
  detach(cmd, o) {
    mkdirSync(dirname(o.log), { recursive: true });
    const fd = openSync(o.log, "a");
    const [file, args] = o.restart ? ["/bin/sh", ["-c", RESTART_LOOP, "lfa-acceptance-watcher", String(o.restart.delaySeconds), cmd.file, ...cmd.args]] : [cmd.file, cmd.args];
    const p = spawn(file, args, { env: cmd.env, ...(cmd.cwd && { cwd: cmd.cwd }), detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => p.once("exit", (code, signal) => r({ code, signal })));
    p.unref();
    return { pid: p.pid ?? -1, exited, kill: (s) => void p.kill(s) };
  },
  alive(pid, o) {
    try {
      process.kill(o?.group ? -pid : pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  signal(pid, s, o) {
    process.kill(o?.group ? -pid : pid, s);
  },
  startTime(pid) {
    return statFields(pid)?.[19];
  },
  group(pid) {
    const g = Number(statFields(pid)?.[2]);
    return Number.isInteger(g) && g > 0 ? g : undefined;
  },
};

/** The watcher's record: logs/acceptance-watcher.json. */
export interface WatcherRecord {
  /** The watcher's process group (its restart loop's pid, or the watcher's own). */
  pid: number;
  /** That pid's start time (Spawner.startTime), when it could be read: a pid with another is not the watcher. */
  startTime?: string;
  startedAt: string;
  command: string;
  log: string;
  /** Who started it: the supervisor after a stage, its interrupt, or a child whose supervisor died. */
  by: string;
}

/** What starting the between-stage watcher takes (the supervisor's options, or an orphaned child's). */
export interface WatcherSpec {
  spawner: Spawner;
  /** The data directory's logs: the watcher's record and log, and the children's files (acceptance-children/). */
  logsDir: string;
  dataDir: string;
  /** The environment the watcher starts from (processEnv strips a drill's variables and a child's spec). */
  env: NodeJS.ProcessEnv;
  /** "lfa-run" live; "stand-in" on a fork, where lfa run refuses the mode (a child runs its daemon loop). */
  daemon: "lfa-run" | "stand-in";
  /** The scripted fork twin's venue descriptor (fork.ts), for a stand-in's spec; live: none. */
  fork?: string;
  /** The run's capital profile (a stand-in builds the run's configs). */
  capital: string;
  now(): number;
  /** `lfa <command>` as this build runs it (default lfaCommand). */
  command?: typeof lfaCommand;
  /** Between a failed watcher's exit and its restart (default 30 s, as lfa.service's RestartSec). */
  restartDelaySeconds?: number;
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const tail = (path: string, n = 6) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").slice(-n).join(" | ") : "(no output)");
const childDirOf = (logsDir: string) => join(logsDir, "acceptance-children");
export const watcherFileOf = (logsDir: string) => join(logsDir, "acceptance-watcher.json");
let serial = 0;

/** A child spec file (child-process.ts ChildSpec) at `<stem>.child.json`, the fork twin's descriptor added. */
function specFile(o: Pick<WatcherSpec, "fork">, stem: string, spec: ChildSpec): string {
  mkdirSync(dirname(stem), { recursive: true });
  const path = `${stem}.child.json`;
  writeAtomic(path, encodeJson({ ...spec, ...(o.fork && { fork: o.fork }) }));
  return path;
}

/**
 * `lfa run [--emergency-only]`, or on a fork its stand-in (a child whose spec names the daemon goal). The watcher
 * (emergency-only), started and stopped around every child, sends its start and stop notices to its log only
 * (daemon/startup.ts ACCEPTANCE_WATCHER).
 */
export function daemonCommand(o: WatcherSpec, goal: "run" | "emergency-only", stem: string): Command {
  const command = o.command ?? lfaCommand;
  return o.daemon === "lfa-run"
    ? command("run", goal === "emergency-only" ? ["--emergency-only"] : [], { ...processEnv(o.env, { dataDir: o.dataDir }), ...(goal === "emergency-only" && { [ACCEPTANCE_WATCHER]: "1" }) })
    : command("acceptance", ["--child", "--stage", `daemon ${goal}`, "--capital", o.capital], processEnv(o.env, { dataDir: o.dataDir, spec: specFile(o, stem, { daemon: goal }) }));
}

const describeDaemon = (daemon: WatcherSpec["daemon"], goal: "run" | "emergency-only") =>
  daemon === "lfa-run" ? `lfa run${goal === "emergency-only" ? " --emergency-only" : ""}` : `the fork's stand-in for lfa run${goal === "emergency-only" ? " --emergency-only" : ""} (lfa run refuses mode fork)`;

export const readWatcherRecord = (logsDir: string): WatcherRecord | undefined => {
  const file = watcherFileOf(logsDir);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as WatcherRecord;
  } catch {
    return undefined;
  }
};

/**
 * Whether the recorded watcher is the process recorded: alive (its group), and its start time the recorded one; where
 * a start time cannot be compared, only its holding the journal's lock (`holder` in its group) shows it. undefined: it
 * lives but cannot be identified.
 */
export function watcherIdentity(s: Spawner, w: WatcherRecord, holder: number | undefined): "gone" | "ours" | "reused" | undefined {
  if (!s.alive(w.pid, { group: true })) return "gone";
  const now = s.startTime(w.pid);
  if (w.startTime !== undefined && now !== undefined) return now === w.startTime ? "ours" : "reused";
  if (holder !== undefined && (holder === w.pid || s.group(holder) === w.pid)) return "ours";
  return undefined;
}

/**
 * Start `lfa run --emergency-only` (on a fork its stand-in) detached, restarted on failure, and record it in
 * logs/acceptance-watcher.json (see the module comment). `by`: who started it, for the record. It does not wait for
 * the watcher to take the journal (the supervisor's watch() does).
 */
export function startWatcher(o: WatcherSpec, by: string): { proc: Proc; what: string; log: string } {
  mkdirSync(o.logsDir, { recursive: true });
  const at = stamp(o.now());
  const log = join(o.logsDir, `acceptance-watcher-${at}.log`);
  const proc = o.spawner.detach(daemonCommand(o, "emergency-only", join(childDirOf(o.logsDir), `${at}-watcher-${++serial}`)), { log, restart: { delaySeconds: o.restartDelaySeconds ?? 30 } });
  const what = describeDaemon(o.daemon, "emergency-only");
  const startTime = o.spawner.startTime(proc.pid);
  const record: WatcherRecord = { pid: proc.pid, ...(startTime !== undefined && { startTime }), startedAt: new Date(o.now()).toISOString(), command: what, log, by };
  writeAtomic(watcherFileOf(o.logsDir), `${JSON.stringify(record, null, 2)}\n`);
  return { proc, what, log };
}

/**
 * A child whose supervisor died (child-process.ts stopWiring's `orphaned`), once it has released the journal: the
 * watcher started (`by` says who), unless the one recorded is running; what it did, or undefined when not orphaned.
 */
export function watchIfOrphaned(orphaned: boolean, o: WatcherSpec, by: string): string | undefined {
  if (!orphaned) return undefined;
  const w = readWatcherRecord(o.logsDir);
  if (w && watcherIdentity(o.spawner, w, undefined) === "ours") return `its supervisor died: the watcher recorded (pid ${w.pid}) is running`;
  const { proc, what, log } = startWatcher(o, by);
  return `its supervisor died: started the between-stage watcher, ${what} (pid ${proc.pid}, log ${log}), which aborts the episode left open to local once its keys settle`;
}

/**
 * Why `lfa acceptance --execute` may not start, if it may not (checked before its rehearsal, the watcher still
 * watching): a process other than the run's recorded watcher holds the journal (lfa.service, another writer); or the
 * executor lacks a router, which rehearseThenExecute would allow from the wallet with nothing holding the journal (a
 * nonce another writer may be signing at): `lfa deploy --execute` allows it, with nothing else writing. The supervisor
 * never signs.
 */
export function executeRefusal(o: { foreignWriter?: number; missing: readonly string[]; executor: string; watcherFile: string }): string | undefined {
  if (o.foreignWriter !== undefined) return `the journal is held by process ${o.foreignWriter} (lfa run, lfa.service, or another writer), not this run's between-stage watcher: stop it first`;
  if (o.missing.length > 0) {
    return `the executor ${o.executor} needs ${o.missing.join("; ")}: allow it first with \`lfa deploy --execute\` with nothing else writing (lfa.service stopped, and this run's watcher, if ${o.watcherFile} names one, stopped with \`kill -TERM -<its pid>\`), then rerun; the supervisor never signs`;
  }
  return undefined;
}

export interface SupervisorOptions extends Omit<WatcherSpec, "now"> {
  /** The supervisor's view of the journal (journal-view.ts): what the children write, read as they write it. */
  journal: Journal;
  /** The daemon's tick interval (monitor.intervalSeconds), ms: quiescence holds two of them. */
  intervalMs: number;
  /** Between looks at the journal while the daemon runs, and at a process that should exit. */
  pollMs: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  print(line: string): void;
  /** How long a process asked to stop (SIGTERM) may take before the supervisor gives up waiting (default 6 min: lfa run's TimeoutStopSec is 5). */
  stopWaitMs?: number;
  /** How long the watcher may take to take the journal's lock (default 2 min: lfa run reads both venues and the clock first). */
  startWaitMs?: number;
  /** How long the daemon may run, once it holds the journal, before it acts at all (default 5 intervals). */
  idleLimitMs?: number;
  /** The pid holding the journal's writer lock, other than this process (default daemon/lock.ts journalHolder). */
  holder?: () => number | undefined;
  /** Starts of a child that exits without a result and journals nothing, at most (default CHILD_STARTS). */
  childStarts?: number;
}

/** A child that exits without a result and journaled nothing is started this many times at most… */
export const CHILD_STARTS = 4;
/** …backing off 5, 10, 20 s between starts (Hyperliquid's info calls sometimes take over 10 s here for minutes). */
const CHILD_BACKOFF_MS = 5_000;

/** The supervisor of a live run, with what `lfa acceptance --execute` needs of it beyond the harness's Supervisor. */
export interface ProcessSupervisor extends Supervisor {
  /** The pid holding the journal's writer lock when that is not this run's recorded watcher (lfa.service, another writer); undefined otherwise. */
  foreignWriter(): number | undefined;
  /**
   * The operator's interrupt (SIGINT, SIGTERM or SIGHUP to the supervisor): no process is started from now on; the one
   * in progress is asked to stop after its tick (SIGTERM) and waited for; then the watcher is started, unless one is
   * running. What it did, to print before the supervisor exits.
   */
  interrupt(): Promise<string>;
}

/** The supervisor of a supervised run (see the module comment). */
export function processSupervisor(o: SupervisorOptions): ProcessSupervisor {
  const childDir = childDirOf(o.logsDir);
  const watcherFile = watcherFileOf(o.logsDir);
  const holder = o.holder ?? (() => journalHolder(o.journal.path));
  const command = o.command ?? lfaCommand;
  const stopWaitMs = o.stopWaitMs ?? 6 * 60_000;
  const childStarts = o.childStarts ?? CHILD_STARTS;
  const watcherSpec: WatcherSpec = { ...o };
  /** The processes the supervisor waits for now (a child, `lfa run`), each with its one SIGTERM: what an interrupt stops. */
  const running = new Set<{ proc: Proc; stop(): void }>();
  /** The live part began (a stage stopped the watcher, or a child started): an interrupt then leaves a watcher behind. */
  let engaged = false;
  /** Interrupted: nothing is started any more. */
  let stopping = false;
  /** A recorded watcher that could not be identified, or did not stop: P.lock fails while it stands. */
  let doubt: string | undefined;
  /**
   * The unwatch() in progress (SIGTERM sent, waiting for the old watcher to exit): an interrupt waits for it before it
   * decides whether a watcher runs (otherwise it would see the stopping watcher as watching, or start one whose record
   * the unwatch then removed).
   */
  let unwatching: Promise<string> | undefined;
  /**
   * The recorded watcher an unwatch() sent SIGTERM to that had not exited within stopWaitMs (its tick still running): it
   * stops once that tick ends (its restart loop is gone at once), so it is not watching, whatever its record says.
   */
  let signalled: { pid: number; startTime?: string } | undefined;
  const interrupted = (what: string): ChildResult => ({ exit: "done", outcome: "failed", error: `interrupted: ${what} not started (the supervisor is stopping)`, started: false, refused: true, ticks: [], swaps: [] });

  /** `p`, or false after `ms` (real time), its timer cleared either way (a dangling one would hold the process open). */
  const within = async <T>(p: Promise<T>, ms: number): Promise<T | false> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([p, new Promise<false>((r) => (timer = setTimeout(() => r(false), ms)))]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** Wait (polling, real time) until no process of the group `pid` leads is left, up to `ms`: whether they went. */
  const gone = async (pid: number, ms: number) => {
    const until = Date.now() + ms;
    while (o.spawner.alive(pid, { group: true })) {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 200));
    }
    return true;
  };
  const readWatcher = () => readWatcherRecord(o.logsDir);
  const holdsJournal = (pid: number) => {
    const h = holder();
    return h !== undefined && (h === pid || o.spawner.group(h) === pid);
  };
  /**
   * `p` as one the supervisor waits for (an interrupt stops it): its `stop` sends SIGTERM once only (a second one ends
   * lfa run, or a child, at once, mid-tick).
   */
  const attach = (p: Proc) => {
    let sent = false;
    const entry = {
      proc: p,
      stop() {
        if (sent) return;
        sent = true;
        p.kill("SIGTERM");
      },
    };
    running.add(entry);
    return { stop: entry.stop, detach: () => running.delete(entry) };
  };

  /** One child process for `call`: its result, or what its exit says. */
  const once = async (call: ChildCall, x: { restarted: boolean }, overlayFile: string | undefined): Promise<ChildResult> => {
    const stem = join(childDir, `${stamp(o.now())}-${slug(call.label)}-${++serial}`);
    const f = childFiles(stem);
    // The drill goes in the environment only (LFA_FAULTS with --drill: how production arms it), never in the spec.
    const { drill, overlay: _overlay, ...rest } = call;
    const spec = specFile(o, stem, { call: rest, result: f.result });
    const args = ["--child", "--stage", call.label, ...(overlayFile ? ["--overlay", overlayFile] : []), "--capital", o.capital, ...(drill ? ["--drill"] : [])];
    const p = o.spawner.spawn(command("acceptance", args, processEnv(o.env, { dataDir: o.dataDir, spec, ...(drill && { drill }) })), { log: f.log, print: o.print, prefix: `    [${call.label}${x.restarted ? ", restarted" : ""}] ` });
    const a = attach(p);
    const { code, signal } = await p.exited.finally(a.detach);
    const left = readChildResult(f);
    if (signal === "SIGKILL") {
      // A drill's kill journals its firing before the SIGKILL: name it.
      const fired = latestEpisode(o.journal, call.fromSeq);
      const point = fired?.steps.flatMap((s) => s.faults).filter((k) => k.kind === "kill").at(-1)?.point;
      return { exit: "killed", error: point ? `drill: killed at ${point} (SIGKILL)` : "SIGKILL", ticks: left.ticks, swaps: left.swaps };
    }
    if (left.result) return { ...left.result, ticks: left.ticks, swaps: left.swaps };
    return { exit: "done", outcome: "failed", error: `the child exited ${signal ?? `with code ${code}`} without a result: ${tail(f.log)}`, started: false, ticks: left.ticks, swaps: left.swaps };
  };

  const children: Children = {
    async run(call: ChildCall, x) {
      if (stopping) return interrupted(`the child "${call.label}"`);
      engaged = true;
      mkdirSync(childDir, { recursive: true });
      // One overlay file per phase run, named by the config the supervisor plan-checked (its hash) and written by the
      // phase's first child: a rerun at the same journal seq under another overlay never reads an earlier attempt's
      // file; a restart reads the very file.
      let overlayFile: string | undefined;
      if (call.overlay) {
        const hash = call.configHash ?? createHash("sha256").update(JSON.stringify(call.overlay)).digest("hex");
        overlayFile = join(childDir, `${slug(call.label)}-after-${call.fromSeq}-${hash.slice(0, 12)}.overlay.json`);
        if (!x.restarted || !existsSync(overlayFile)) writeAtomic(overlayFile, JSON.stringify(call.overlay));
      }
      for (let start = 1; ; start++) {
        if (stopping) return interrupted(`the child "${call.label}"`);
        const seq = journalSeq(o.journal);
        const r = await once(call, { restarted: x.restarted || start > 1 }, overlayFile);
        // Nothing acted (no result, or none got going) and nothing journaled: started again, while there is time.
        const nothing = r.exit === "done" && r.started === false && !r.refused && journalSeq(o.journal) === seq;
        if (!nothing || start >= childStarts || stopping || o.now() >= call.deadline) return start > 1 && r.error ? { ...r, error: `${r.error} (started ${start} times)` } : r;
        const wait = CHILD_BACKOFF_MS * 2 ** (start - 1);
        o.print(`    [${call.label}] the child exited without acting and journaled nothing (${r.error}): started again in ${wait / 1000} s`);
        // The watcher meanwhile (W), unless this is a drilled kill's restart: there the watcher would abort the episode
        // the restart resumes (its overlay's config hash is not the defaults').
        const watched = !x.restarted;
        if (watched) await watchNow("the supervisor, while a child that could not start waits to start again", { wait: false });
        await o.sleep(wait);
        // Interrupted meanwhile: the watcher stays (no child starts any more).
        if (stopping) return interrupted(`the child "${call.label}"`);
        if (watched) {
          await stopRecorded();
          if (stopping) return interrupted(`the child "${call.label}"`);
          const pid = holder();
          if (doubt || pid !== undefined) return { ...r, error: `${r.error}; not started again: ${doubt ?? `the journal is held by process ${pid}`}`, refused: true };
          // A phase's child acts on the plan its supervisor checked: not once the watcher acted meanwhile (W).
          const now = episodeSeq(o.journal);
          if (x.planCheckedAt !== undefined && now !== x.planCheckedAt) {
            return { ...r, error: `${r.error}; not started again: an episode was journaled while the watcher ran meanwhile (seq ${x.planCheckedAt} → ${now}: the watcher acted), so the plan check no longer holds`, refused: true };
          }
        }
      }
    },
  };

  /** unwatch()'s work: stop the recorded watcher (SIGTERM to its group) and wait for it to exit; what it did. */
  const stopRecorded = async (): Promise<string> => {
    engaged = true;
    doubt = undefined;
    const w = readWatcher();
    if (!w) return "no between-stage watcher recorded";
    /** The record removed only while it still names this watcher (another may have been recorded meanwhile: an interrupt's, an orphaned child's). */
    const forget = () => {
      const now = readWatcher();
      if (now && now.pid === w.pid && now.startTime === w.startTime && now.startedAt === w.startedAt) rmSync(watcherFile, { force: true });
    };
    const id = watcherIdentity(o.spawner, w, holder());
    if (id === "gone") {
      forget();
      return `the between-stage watcher (pid ${w.pid}) had already exited: ${tail(w.log, 3)}`;
    }
    if (id === "reused") {
      forget();
      return `the recorded watcher pid ${w.pid} is another process now (its start time is not the watcher's: a reused pid): left alone, forgotten`;
    }
    if (id === undefined) {
      doubt = `the recorded watcher pid ${w.pid} lives but cannot be identified (no start time to compare, and it does not hold the journal's lock): stop it by hand (\`kill -TERM -${w.pid}\`), or remove ${watcherFile} once it is known not to be the watcher; no stage starts meanwhile`;
      return doubt;
    }
    // Ours, whether or not it holds the lock yet (one still starting would take it between two of the stage's children).
    o.spawner.signal(w.pid, "SIGTERM", { group: true });
    if (!(await gone(w.pid, stopWaitMs))) {
      signalled = { pid: w.pid, ...(w.startTime !== undefined && { startTime: w.startTime }) };
      doubt = `the between-stage watcher (pid ${w.pid}) did not exit within ${stopWaitMs / 1000} s of SIGTERM: no stage starts beside it`;
      return doubt;
    }
    forget();
    return `stopped the between-stage watcher (${w.command}, pid ${w.pid}) with SIGTERM`;
  };

  /**
   * Start the watcher and (`wait`, the default) wait up to startWaitMs until it holds the journal; without `wait` it is
   * started and recorded only (between a stage's children: the next child stops it at once, and the stage's end waits).
   */
  const watchNow = async (by: string, x: { wait?: boolean } = {}): Promise<string> => {
    const { proc, what, log } = startWatcher(watcherSpec, by);
    const seen: { exit?: { code: number | null; signal: NodeJS.Signals | null } } = {};
    watchers.set(proc.pid, seen);
    void proc.exited.then((e) => (seen.exit = e));
    if (x.wait === false) return `watching: ${what} started (pid ${proc.pid}, log ${log})`;
    const until = Date.now() + (o.startWaitMs ?? 120_000);
    for (;;) {
      const exit = seen.exit;
      if (exit) {
        rmSync(watcherFile, { force: true });
        return notWatched(what, exit, log);
      }
      if (holdsJournal(proc.pid)) return `the position watched until the next stage: ${what} (pid ${proc.pid}, log ${log})`;
      if (Date.now() >= until) return `${what} (pid ${proc.pid}) started but has not taken the journal's lock yet (it is started again on failure every ${o.restartDelaySeconds ?? 30} s, and stays recorded: the next stage stops it): check ${log}`;
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  /** Each watcher this supervisor started, by pid, and its exit once it came (watchNow). */
  const watchers = new Map<number, { exit?: { code: number | null; signal: NodeJS.Signals | null } }>();
  const notWatched = (what: string, exit: { code: number | null; signal: NodeJS.Signals | null }, log: string) =>
    `THE POSITION IS NOT WATCHED: ${what} exited at start (${exit.signal ?? `code ${exit.code}`}${exit.code === 78 ? ": refused until the operator changes something" : ""}): ${tail(log, 3)}`;
  /** The recorded watcher when it is ours and running (not one an unwatch() told to stop). */
  const runningWatcher = (): WatcherRecord | undefined => {
    const w = readWatcher();
    if (!w || watcherIdentity(o.spawner, w, holder()) !== "ours") return undefined;
    return signalled && signalled.pid === w.pid && signalled.startTime === w.startTime ? undefined : w;
  };
  /** Wait (real time, up to startWaitMs) until the running watcher `w` holds the journal: what it found. */
  const held = async (w: WatcherRecord): Promise<string> => {
    const until = Date.now() + (o.startWaitMs ?? 120_000);
    for (;;) {
      const exit = watchers.get(w.pid)?.exit;
      if (exit || !o.spawner.alive(w.pid, { group: true })) {
        rmSync(watcherFile, { force: true });
        return exit ? notWatched(w.command, exit, w.log) : `THE POSITION IS NOT WATCHED: ${w.command} (pid ${w.pid}) exited: ${tail(w.log, 3)}`;
      }
      if (holdsJournal(w.pid)) return `the position watched until the next stage: ${w.command} (pid ${w.pid}, log ${w.log})`;
      if (Date.now() >= until) return `${w.command} (pid ${w.pid}) runs but has not taken the journal's lock yet (it is started again on failure every ${o.restartDelaySeconds ?? 30} s, and stays recorded: the next stage stops it): check ${w.log}`;
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  return {
    children,

    lock() {
      if (doubt) return result("P.lock", false, doubt);
      const pid = holder();
      if (pid === undefined) return result("P.lock", true, "the journal's writer lock is free (no `lfa run`, child or other writer): the stage's children take it");
      const w = runningWatcher();
      if (w && (pid === w.pid || o.spawner.group(pid) === w.pid)) return result("P.lock", true, `the journal is held by this run's watcher (${w.command}, pid ${w.pid}), which is stopped just before each child takes it`);
      return result("P.lock", false, `the journal is held by process ${pid} (lfa run, lfa.service, or another writer): stop it first; the supervisor never takes the lock, its children do`);
    },

    foreignWriter() {
      const h = holder();
      if (h === undefined) return undefined;
      const w = readWatcher();
      return w && watcherIdentity(o.spawner, w, h) === "ours" && (h === w.pid || o.spawner.group(h) === w.pid) ? undefined : h;
    },

    async unwatch() {
      // Interrupted: no child starts any more, and the watcher (the interrupt's, or the one running) stays.
      if (stopping) return "interrupted: the watcher is left watching (no child starts any more)";
      const p = (unwatching = stopRecorded());
      try {
        return await p;
      } finally {
        if (unwatching === p) unwatching = undefined;
      }
    },

    async watch(x = {}) {
      if (stopping) return "interrupted: the supervisor's interrupt starts the watcher";
      const w = runningWatcher();
      if (w) return x.wait === false ? `the watcher (${w.command}, pid ${w.pid}) keeps watching` : held(w);
      return watchNow(x.by ?? "the supervisor, after the stage", { wait: x.wait !== false });
    },

    async waitJournal(until, ms) {
      const end = o.now() + ms;
      for (;;) {
        if (until()) return true;
        if (stopping || o.now() >= end) return false;
        await o.sleep(o.pollMs);
      }
    },

    async interrupt() {
      if (stopping) return "already stopping";
      stopping = true;
      if (!engaged) return "the live run had not started: nothing to stop (a watcher already running keeps watching)";
      const procs = [...running];
      for (const p of procs) p.stop();
      const ended = await within(Promise.all(procs.map((p) => p.proc.exited)).then(() => true), stopWaitMs);
      const what = procs.length ? `the process in progress (pid ${procs.map((p) => p.proc.pid).join(", ")}) stopped after its tick` : "no process was in progress";
      if (!ended) return `${procs.length} process(es) still running ${stopWaitMs / 1000} s after SIGTERM: each, once it sees this supervisor gone, stops after its tick and starts the watcher itself`;
      // A stage's unwatch() in progress (the old watcher asked to stop, not yet gone) decides first: the watcher it is
      // stopping is not watching. It waits at most stopWaitMs itself.
      if (unwatching) await unwatching.catch(() => undefined);
      const w = readWatcher();
      if (w && watcherIdentity(o.spawner, w, holder()) === "ours") {
        // One an unwatch() told to stop is not watching: it exits once its tick ends (its restart loop already went).
        if (!(signalled && signalled.pid === w.pid && signalled.startTime === w.startTime)) return `${what}; the watcher (pid ${w.pid}) keeps watching`;
        if (!(await gone(w.pid, stopWaitMs))) {
          return `${what}; THE POSITION IS NOT WATCHED once its tick ends: the watcher (pid ${w.pid}) was told to stop (SIGTERM) and has not exited within ${(2 * stopWaitMs) / 1000} s; it exits when its tick ends, and nothing watches after it: start \`lfa run --emergency-only\` (or lfa.service) by hand once it is gone`;
        }
      }
      return `${what}; ${await watchNow("the supervisor's interrupt")}`;
    },

    async daemon(d) {
      if (stopping) return interrupted("lfa run");
      engaged = true;
      mkdirSync(childDir, { recursive: true });
      const stem = join(childDir, `${stamp(o.now())}-daemon-${++serial}`);
      const log = `${stem}.log`;
      const p = o.spawner.spawn(daemonCommand(watcherSpec, "run", stem), { log, print: o.print, prefix: "    [lfa run] " });
      const attached = attach(p);
      try {
        let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        void p.exited.then((e) => (exit = e));
        const started = o.now();
        const idleLimit = o.idleLimitMs ?? 5 * o.intervalMs;
        const startLimit = o.startWaitMs ?? 120_000;
        /** When it took the journal (its start-up done: the signer, the executor, the clock). */
        let heldAt: number | undefined;
        let quietSince: number | undefined;
        let capped: string | undefined;
        let why: "quiescent" | "deadline" | "idle" | "exited" | "capped" | "interrupted" = "deadline";
        for (;;) {
          // Interrupted first: lfa run may already have exited on the interrupt's SIGTERM.
          if (stopping) {
            why = "interrupted";
            break;
          }
          if (exit) {
            why = "exited";
            break;
          }
          // The run's spend cap, as a child checks it after every tick: from the journal, at every look.
          if (d.spend) {
            try {
              checkSpend(o.journal, d.spend);
            } catch (err) {
              if (!(err instanceof SpendCapReached)) throw err;
              capped = err.message;
              why = "capped";
              break;
            }
          }
          if (heldAt === undefined && holder() === p.pid) heldAt = o.now();
          const began = o.journal.actions(EPISODE_KIND).filter((a) => a.steps[0]!.seq > d.fromSeq);
          // Not quiet while a transfer of ours that arrived waits for goal run's arrival (K4: the ticks that wait for its
          // credit journal nothing, up to EXECUTION.creditWaitMs after it arrived): stopping lfa run then would leave
          // the arrival unplanned.
          const quiet = began.length > 0 && new EpisodeLog(o.journal).openIds().length === 0 && o.journal.open(BRIDGE_KIND).length === 0 && !arrivalPending(o.journal, o.now());
          if (quiet) quietSince ??= o.now();
          else quietSince = undefined;
          if (quietSince !== undefined && o.now() - quietSince >= 2 * o.intervalMs) {
            why = "quiescent";
            break;
          }
          // Nothing planned within idleLimit of its start-up (or no start-up at all within startLimit): it has nothing to do.
          if (began.length === 0 && (heldAt !== undefined ? o.now() - heldAt >= idleLimit : o.now() - started >= startLimit + idleLimit)) {
            why = "idle";
            break;
          }
          if (o.now() >= d.deadline) break;
          await o.sleep(o.pollMs);
          // A turn of the event loop between looks (the daemon is another process; in a test, an in-process stand-in).
          await new Promise((r) => setImmediate(r));
        }
        // Stopped before the supervisor does anything itself: SIGTERM lets the tick in progress finish (once: an
        // interrupt may have sent it already).
        if (!exit) attached.stop();
        const end = (await within(p.exited, stopWaitMs)) || undefined;
        const ep = latestEpisode(o.journal, d.fromSeq);
        const stopped = end ? (end.signal ? `signal ${end.signal}` : `exit ${end.code}`) : `still running ${stopWaitMs / 1000} s after SIGTERM`;
        const base = { exit: "done" as const, ticks: [], swaps: [], ...(ep && { reason: `${ep.id}: ${ep.planKind}${ep.plan.cause ? `/${ep.plan.cause}` : ""} ${ep.end ?? "open"}` }) };
        if (why === "exited") return { ...base, outcome: "failed", error: `lfa run exited (${stopped}) before it was stopped: ${tail(log, 3)}`, ...(ep === undefined && { started: false as const }) };
        // The cap stopped it: the run flattens (runAcceptance), whatever its exit.
        if (why === "capped") return { ...base, outcome: "failed", error: `the spend cap: ${capped}; lfa run stopped (${stopped})`, capped: capped! };
        if (why === "interrupted") return { ...base, outcome: "failed", error: `interrupted: lfa run stopped (${stopped})` };
        if (!end || end.code !== 0) return { ...base, outcome: "failed", error: `lfa run did not stop cleanly on SIGTERM (${stopped}): ${tail(log, 3)}` };
        if (why === "idle") return { ...base, outcome: "failed", error: `lfa run planned nothing within ${idleLimit / 1000} s of its start-up${heldAt === undefined ? " (it never took the journal)" : ""}` };
        if (why === "deadline") return { ...base, outcome: ep?.halted && !ep.end ? "halted" : "timeout", error: `lfa run had not settled by the stage deadline (${base.reason ?? "no episode"})` };
        return { ...base, outcome: ep?.end === "aborted" || ep?.end === "aborted:drill" ? "aborted" : "idle" };
      } finally {
        attached.detach();
      }
    },
  };
}
