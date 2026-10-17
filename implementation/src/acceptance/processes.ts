/**
 * A supervised acceptance run's processes (SERVICE-PLAN P8a2): the supervisor (harness.ts, `lfa acceptance`) never
 * takes the journal's writer lock nor acts on a venue; these do, each its own process:
 *
 * - **Children**, `lfa acceptance --child --stage <label> [--overlay <file>] --capital <n> [--drill]` (the contract's
 *   flags), the rest of what to run in the spec file LFA_ACCEPTANCE_CHILD names (child-process.ts ChildSpec: the call,
 *   its result file), LFA_FAULTS and LFA_FAULTS_SINCE set for a drilled phase (child.ts runChild in that process): it
 *   takes the lock and ticks the engine until quiescent (or its first episode's end), appending its ticks and swaps to
 *   files as they come, and writes its result at its end. A drilled kill is a SIGKILL: the supervisor starts a new one
 *   with the same overlay file, so the config hash matches and the episode resumes by its keys.
 * - **The daemon** of a `daemon` phase (L5's re-centre at the default triggers): `lfa run`, LFA_FAULTS, LFA_FAULTS_SINCE
 *   and LFA_OVERLAY stripped from its environment and no --drill (lfa run refuses them), until the journal shows it
 *   quiescent (an episode begun since the phase, all ended, nothing in flight, for two daemon intervals), then SIGTERM;
 *   the supervisor acts on nothing before it has exited.
 * - **The watcher** between stages, `lfa run --emergency-only` (the engine's invariants: an emergency, the hedge
 *   restore), detached in its own process group with its output to a log, so that it outlives the invocation: a reviewer
 *   reads each stage's record before the next `--only`. Its pid is kept in logs/acceptance-watcher.json; the next stage
 *   stops it (SIGTERM, then waits for it to exit) only when that pid is the one holding the journal's lock (a reused pid
 *   is left alone).
 *
 * On a fork (the scripted twin) `lfa run` refuses the mode, so the daemon and the watcher are a child running the
 * same daemon loop (daemon/daemon.ts) on the same wiring: `lfa acceptance --child`, its spec's `daemon` run or
 * emergency-only.
 *
 * How another `lfa` command is run: the binary runs itself (`lfa <command> …`; `lfa acceptance` needs the dispatcher's
 * entry, a cross-phase request to cli/lfa.ts); from source, this Node with tsx on src/cli/<command>.ts.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BRIDGE_KIND } from "../bridge/types.ts";
import { ROOT } from "../config/data-dir.ts";
import { journalHolder } from "../daemon/lock.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { EPISODE_KIND } from "../engine/types.ts";
import type { Journal } from "../state/journal.ts";
import { result } from "./assertions.ts";
import { CHILD_SPEC, type ChildSpec } from "./child-process.ts";
import { childFiles, encodeJson, FAULTS_SINCE, latestEpisode, readChildResult, writeAtomic, type ChildCall } from "./child.ts";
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
  /** A process the supervisor waits for, its output relayed through `print` (each line after `prefix`) and kept in `log`. */
  spawn(cmd: Command, o: { log: string; print: (line: string) => void; prefix: string }): Proc;
  /** A process that outlives the supervisor (the watcher): its own process group, its output to `log` only. */
  detach(cmd: Command, o: { log: string }): Proc;
  alive(pid: number): boolean;
  /** Signal a process this one did not start (an earlier invocation's watcher). */
  signal(pid: number, signal: NodeJS.Signals): void;
}

/** Variables a supervisor never passes on: a drill is armed per phase (LFA_FAULTS, LFA_FAULTS_SINCE), an overlay and a spec are a child's own files. */
const STRIPPED = ["LFA_FAULTS", FAULTS_SINCE, "LFA_OVERLAY", CHILD_SPEC];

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
 * node's child_process (see Spawner). Every process writes straight to its log file (its stdout and stderr the file's
 * descriptor), never to a pipe of this one: a child, `lfa run` or the watcher outlives a supervisor that dies (or, the
 * watcher, one that is done) without a broken pipe ending it at its next line of output. An attached process's lines
 * are relayed from the file as they come.
 */
export const nodeSpawner: Spawner = {
  spawn(cmd, o) {
    mkdirSync(dirname(o.log), { recursive: true });
    const fd = openSync(o.log, "a");
    let offset = fstatSync(fd).size;
    const p = spawn(cmd.file, cmd.args, { env: cmd.env, ...(cmd.cwd && { cwd: cmd.cwd }), stdio: ["ignore", fd, fd] });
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
    const p = spawn(cmd.file, cmd.args, { env: cmd.env, ...(cmd.cwd && { cwd: cmd.cwd }), detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => p.once("exit", (code, signal) => r({ code, signal })));
    p.unref();
    return { pid: p.pid ?? -1, exited, kill: (s) => void p.kill(s) };
  },
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  signal(pid, s) {
    process.kill(pid, s);
  },
};

/** The watcher's record: logs/acceptance-watcher.json. */
interface WatcherRecord {
  pid: number;
  startedAt: string;
  command: string;
  log: string;
}

export interface SupervisorOptions {
  spawner: Spawner;
  /** The supervisor's view of the journal (journal-view.ts): what the children write, read as they write it. */
  journal: Journal;
  dataDir: string;
  /** The data directory's logs: the children's files (acceptance-children/) and the watcher's record go under it. */
  logsDir: string;
  /** The run's capital profile (the children build the same configs). */
  capital: string;
  /** The supervisor's environment (what the processes start from: see processEnv). */
  env: NodeJS.ProcessEnv;
  /** "lfa-run" live; "stand-in" on a fork, where lfa run refuses the mode (a child runs its daemon loop). */
  daemon: "lfa-run" | "stand-in";
  /** The scripted fork twin's venue descriptor (fork.ts), for every child's spec; live: none. */
  fork?: string;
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
  /** `lfa <command>` as this build runs it (default lfaCommand). */
  command?: typeof lfaCommand;
  /** The pid holding the journal's writer lock, other than this process (default daemon/lock.ts journalHolder). */
  holder?: () => number | undefined;
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const tail = (path: string, n = 6) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").slice(-n).join(" | ") : "(no output)");

/** The supervisor of a supervised run (see the module comment). */
export function processSupervisor(o: SupervisorOptions): Supervisor {
  const childDir = join(o.logsDir, "acceptance-children");
  const watcherFile = join(o.logsDir, "acceptance-watcher.json");
  const holder = o.holder ?? (() => journalHolder(o.journal.path));
  const command = o.command ?? lfaCommand;
  const stopWaitMs = o.stopWaitMs ?? 6 * 60_000;
  let n = 0;
  /** A child spec file (child-process.ts ChildSpec) under the children's directory. */
  const specFile = (stem: string, spec: ChildSpec) => {
    mkdirSync(childDir, { recursive: true });
    const path = `${stem}.child.json`;
    writeAtomic(path, encodeJson({ ...spec, ...(o.fork && { fork: o.fork }) }));
    return path;
  };
  const daemonCmd = (goal: "run" | "emergency-only", stem: string) =>
    o.daemon === "lfa-run"
      ? command("run", goal === "emergency-only" ? ["--emergency-only"] : [], processEnv(o.env, { dataDir: o.dataDir }))
      : command("acceptance", ["--child", "--stage", `daemon ${goal}`, "--capital", o.capital], processEnv(o.env, { dataDir: o.dataDir, spec: specFile(stem, { daemon: goal }) }));
  const describe = (goal: "run" | "emergency-only") => (o.daemon === "lfa-run" ? `lfa run${goal === "emergency-only" ? " --emergency-only" : ""}` : `the fork's stand-in for lfa run${goal === "emergency-only" ? " --emergency-only" : ""} (lfa run refuses mode fork)`);
  /** Wait (polling, real time) until `pid` is gone, up to `ms`: whether it went. */
  const gone = async (pid: number, ms: number) => {
    const until = Date.now() + ms;
    while (o.spawner.alive(pid)) {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 200));
    }
    return true;
  };
  const readWatcher = (): WatcherRecord | undefined => (existsSync(watcherFile) ? (JSON.parse(readFileSync(watcherFile, "utf8")) as WatcherRecord) : undefined);

  const children: Children = {
    async run(call: ChildCall, x) {
      mkdirSync(childDir, { recursive: true });
      const stem = join(childDir, `${stamp(o.now())}-${slug(call.label)}-${++n}`);
      const f = childFiles(stem);
      // The drill goes in the environment only (LFA_FAULTS with --drill: how production arms it), never in the spec.
      const { drill, overlay, ...rest } = call;
      const spec = specFile(stem, { call: rest, result: f.result });
      // One overlay file per phase (its journal window), the same for every child of it: a restart reads the very file.
      const overlayFile = join(childDir, `${slug(call.label)}-after-${call.fromSeq}.overlay.json`);
      if (overlay && !existsSync(overlayFile)) writeAtomic(overlayFile, JSON.stringify(overlay));
      const args = ["--child", "--stage", call.label, ...(overlay ? ["--overlay", overlayFile] : []), "--capital", o.capital, ...(drill ? ["--drill"] : [])];
      const p = o.spawner.spawn(command("acceptance", args, processEnv(o.env, { dataDir: o.dataDir, spec, ...(drill && { drill }) })), { log: f.log, print: o.print, prefix: `    [${call.label}${x.restarted ? ", restarted" : ""}] ` });
      const { code, signal } = await p.exited;
      const left = readChildResult(f);
      if (signal === "SIGKILL") {
        // A drill's kill journals its firing before the SIGKILL: name it.
        const fired = latestEpisode(o.journal, call.fromSeq);
        const point = fired?.steps.flatMap((s) => s.faults).filter((x) => x.kind === "kill").at(-1)?.point;
        return { exit: "killed", error: point ? `drill: killed at ${point} (SIGKILL)` : "SIGKILL", ticks: left.ticks, swaps: left.swaps };
      }
      if (left.result) return { ...left.result, ticks: left.ticks, swaps: left.swaps };
      return { exit: "done", outcome: "failed", error: `the child exited ${signal ?? `with code ${code}`} without a result: ${tail(f.log)}`, started: false, ticks: left.ticks, swaps: left.swaps };
    },
  };

  return {
    children,

    lock() {
      const pid = holder();
      return pid === undefined
        ? result("P.lock", true, "the journal's writer lock is free (no `lfa run`, child or other writer): the stage's children take it")
        : result("P.lock", false, `the journal is held by process ${pid} (lfa run, lfa.service, or another writer): stop it first; the supervisor never takes the lock, its children do`);
    },

    async unwatch() {
      const w = readWatcher();
      if (!w) return "no between-stage watcher recorded";
      if (!o.spawner.alive(w.pid)) {
        rmSync(watcherFile, { force: true });
        return `the between-stage watcher (pid ${w.pid}) had already exited: ${tail(w.log, 3)}`;
      }
      if (holder() !== w.pid) {
        rmSync(watcherFile, { force: true });
        return `the recorded watcher pid ${w.pid} is alive but does not hold the journal's lock: not the watcher (a reused pid), left alone`;
      }
      o.spawner.signal(w.pid, "SIGTERM");
      if (!(await gone(w.pid, stopWaitMs))) return `the between-stage watcher (pid ${w.pid}) did not exit within ${stopWaitMs / 1000} s of SIGTERM: it still holds the journal (P.lock fails)`;
      rmSync(watcherFile, { force: true });
      return `stopped the between-stage watcher (${w.command}, pid ${w.pid}) with SIGTERM`;
    },

    async watch() {
      mkdirSync(o.logsDir, { recursive: true });
      const stem = join(o.logsDir, `acceptance-watcher-${stamp(o.now())}`);
      const log = `${stem}.log`;
      const p = o.spawner.detach(daemonCmd("emergency-only", join(childDir, `${stamp(o.now())}-watcher-${++n}`)), { log });
      const what = describe("emergency-only");
      writeAtomic(watcherFile, `${JSON.stringify({ pid: p.pid, startedAt: new Date(o.now()).toISOString(), command: what, log } satisfies WatcherRecord, null, 2)}\n`);
      let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      void p.exited.then((e) => (exit = e));
      const until = Date.now() + (o.startWaitMs ?? 120_000);
      for (;;) {
        if (exit) {
          rmSync(watcherFile, { force: true });
          return `THE POSITION IS NOT WATCHED: ${what} exited at start (${exit.signal ?? `code ${exit.code}`}): ${tail(log, 3)}`;
        }
        if (holder() === p.pid) return `the position watched until the next stage: ${what} (pid ${p.pid}, log ${log})`;
        if (Date.now() >= until) return `${what} (pid ${p.pid}) started but has not taken the journal's lock yet: check ${log}`;
        await new Promise((r) => setTimeout(r, 250));
      }
    },

    async daemon(d) {
      mkdirSync(childDir, { recursive: true });
      const stem = join(childDir, `${stamp(o.now())}-daemon-${++n}`);
      const log = `${stem}.log`;
      const p = o.spawner.spawn(daemonCmd("run", stem), { log, print: o.print, prefix: "    [lfa run] " });
      let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      void p.exited.then((e) => (exit = e));
      const started = o.now();
      const idleLimit = o.idleLimitMs ?? 5 * o.intervalMs;
      const startLimit = o.startWaitMs ?? 120_000;
      /** When it took the journal (its start-up done: the signer, the executor, the clock). */
      let heldAt: number | undefined;
      let quietSince: number | undefined;
      let why: "quiescent" | "deadline" | "idle" | "exited" = "deadline";
      for (;;) {
        if (exit) {
          why = "exited";
          break;
        }
        if (heldAt === undefined && holder() === p.pid) heldAt = o.now();
        const began = o.journal.actions(EPISODE_KIND).filter((a) => a.steps[0]!.seq > d.fromSeq);
        const quiet = began.length > 0 && new EpisodeLog(o.journal).openIds().length === 0 && o.journal.open(BRIDGE_KIND).length === 0;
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
      // Stopped before the supervisor does anything itself: SIGTERM lets the tick in progress finish.
      if (!exit) p.kill("SIGTERM");
      const end = await Promise.race([p.exited, new Promise<undefined>((r) => setTimeout(() => r(undefined), stopWaitMs))]);
      const ep = latestEpisode(o.journal, d.fromSeq);
      const stopped = end ? (end.signal ? `signal ${end.signal}` : `exit ${end.code}`) : `still running ${stopWaitMs / 1000} s after SIGTERM`;
      const base = { exit: "done" as const, ticks: [], swaps: [], ...(ep && { reason: `${ep.id}: ${ep.planKind}${ep.plan.cause ? `/${ep.plan.cause}` : ""} ${ep.end ?? "open"}` }) };
      if (why === "exited") return { ...base, outcome: "failed", error: `lfa run exited (${stopped}) before it was stopped: ${tail(log, 3)}`, ...(ep === undefined && { started: false as const }) };
      if (!end || end.code !== 0) return { ...base, outcome: "failed", error: `lfa run did not stop cleanly on SIGTERM (${stopped}): ${tail(log, 3)}` };
      if (why === "idle") return { ...base, outcome: "failed", error: `lfa run planned nothing within ${idleLimit / 1000} s of its start-up${heldAt === undefined ? " (it never took the journal)" : ""}` };
      if (why === "deadline") return { ...base, outcome: ep?.halted && !ep.end ? "halted" : "timeout", error: `lfa run had not settled by the stage deadline (${base.reason ?? "no episode"})` };
      return { ...base, outcome: ep?.end === "aborted" || ep?.end === "aborted:drill" ? "aborted" : "idle" };
    },
  };
}

