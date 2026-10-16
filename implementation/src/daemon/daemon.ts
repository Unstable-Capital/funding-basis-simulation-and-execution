/**
 * The daemon's loop (SERVICE-PLAN P7b, `lfa run`): one engine, ticked with goal `run` (or `emergency-only`) every
 * monitor interval, as the process's single writer of the journal. What it adds to the engine:
 *
 * - **Alerts** through monitor/alerts.ts (Telegram when configured, else the log and stdout): the engine's own on
 *   every plan, recovery, halt and abort (its alerter is the daemon's); under goal emergency-only, a critical one for
 *   any action at all (an emergency or a hedge restore planned: an operator watching the position must know it moved);
 *   a tick that throws; the clock.
 * - **SIGHUP** (requestReload) reloads the config only between episodes: while an episode is open, or a transfer is in
 *   flight, it waits (the open episode would otherwise run under another config hash, which the engine aborts to
 *   `local`). A config that does not parse, or that changes the mode, the market or the paths, is refused with an
 *   alert, and the running one kept. A reload builds the engine anew on the venue (`build`), on the same journal.
 * - **The clock** against Hyperliquid's (clock.ts): measured before the first tick (refused to start when off) and
 *   every clockCheckMs (alerted while off, and once when back).
 * - **Stopping** (stop(): SIGTERM, SIGINT): the tick under way finishes, then the loop returns. Nothing is left half
 *   done that the journal does not hold: a SIGKILL instead is resumed by the next start, by its keys.
 *
 * After a tick that ran a group or ended an episode, the next tick follows after busyMs (the next group may be ready:
 * an arrival, the rest of a plan); otherwise after intervalMs. The loop never takes a goal from outside: image goals,
 * overlays and drills are refused before it starts (refuse.ts).
 */
import { errorLine } from "../chain/rpc.ts";
import type { Bridge } from "../bridge/types.ts";
import type { Config } from "../config/schema.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { isKill } from "../exec/drill.ts";
import { configHash, EPISODE_KIND, type Engine, type EpisodePlan, type Goal, type TickResult } from "../engine/types.ts";
import type { Logger } from "../log/logger.ts";
import type { Alerter } from "../monitor/alerts.ts";
import type { KeyedHyperliquid } from "../perp/keyed.ts";
import type { Journal } from "../state/journal.ts";
import { CLOCK_CHECK_MS, checkSkew } from "./clock.ts";
import { daemonGoal, EX_TEMPFAIL, Refusal } from "./refuse.ts";

/** What the daemon ticks: engineVenue's result (cli/engine-venue.ts), or a test's composition of the same parts. */
export interface DaemonVenue {
  engine: Engine;
  journal: Journal;
  bridge: Pick<Bridge, "inFlight">;
  hl: Pick<KeyedHyperliquid, "clockSkew">;
  config: Config;
  configHash: string;
}

export interface DaemonOptions<V extends DaemonVenue> {
  /** run, or emergency-only (daemonGoal refuses anything else). */
  goal: Goal;
  /** The engine on the venue for a config: at start-up, and on each reload (on the same journal). */
  build: (config: Config) => Promise<V>;
  /** The start-up config. */
  config: Config;
  /** SIGHUP: the config as the data directory has it now; throws when it does not load. Without it a reload is refused. */
  reload?: () => Config;
  alerter: Alerter;
  log: Logger;
  /** Between ticks when nothing ran (default the config's monitor.intervalSeconds). */
  intervalMs?: number;
  /** After a tick that ran a group or ended an episode (default 1 s). */
  busyMs?: number;
  /** Between clock measurements (default CLOCK_CHECK_MS). */
  clockCheckMs?: number;
  /** Measurements per check (default clock.ts SKEW_SAMPLES). */
  clockSamples?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Each tick's result, with the venue it ran on (lfa run prints the progress from the journal here). */
  onTick?: (r: TickResult, v: V) => void | Promise<void>;
  /** Stop once this holds after a tick (lfa demo's phases, tests). */
  until?: (r: TickResult, v: V) => boolean;
  /** Stop after this many ticks (tests). */
  maxTicks?: number;
  /** Once the engine is built and the clock passed, before the first tick (lfa run's "started" alert). */
  onStart?: (v: V) => void | Promise<void>;
}

export interface DaemonResult {
  ticks: number;
  last?: TickResult;
  stopped: "signal" | "until" | "maxTicks";
  /** Reloads applied (a new engine built on a new config). */
  reloads: number;
}

const short = (hash: string) => hash.slice(0, 12);
/** What a reload must not change: the process trades one market, in one mode, from one data directory's files. */
const FIXED = ["mode", "strategy", "paths"] as const;

export class Daemon<V extends DaemonVenue> {
  private v?: V;
  private readonly goal: Goal;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private reloadWanted = false;
  private reloadWaiting?: string;
  private stopping?: string;
  private wake?: () => void;
  private lastClock = -Infinity;
  private clockOff?: string;
  private lastSeq = 0;
  private tickError?: string;

  constructor(private readonly o: DaemonOptions<V>) {
    this.goal = daemonGoal(o.goal);
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /** The venue the engine runs on now (after start-up; a reload replaces it). */
  get venue(): V | undefined {
    return this.v;
  }

  /** SIGHUP: reload the config at the next tick that finds no episode open and no transfer in flight. */
  requestReload(): void {
    this.reloadWanted = true;
  }

  /** SIGTERM, SIGINT: finish the tick under way, then return. */
  stop(why = "signal"): void {
    this.stopping ??= why;
    this.wake?.();
  }

  get stopped(): string | undefined {
    return this.stopping;
  }

  /**
   * Build the engine, check the clock (a Refusal when it is off: nothing ticked), then tick until stopped (or `until`,
   * or maxTicks).
   */
  async run(): Promise<DaemonResult> {
    const o = this.o;
    this.v = await o.build(o.config);
    const first = await checkSkew(this.v.hl, o.clockSamples);
    if (!first.ok) throw new Refusal(`refusing to start: ${first.reason}`, EX_TEMPFAIL);
    this.lastClock = this.now();
    this.lastSeq = lastSeq(this.v.journal);
    o.log.info("daemon.start", { goal: this.goal.kind, configHash: this.v.configHash, skewMs: first.skewMs });
    await o.onStart?.(this.v);
    let ticks = 0;
    let reloads = 0;
    let last: TickResult | undefined;
    for (;;) {
      if (this.stopping) return { ticks, last, stopped: "signal", reloads };
      if (await this.maybeReload()) reloads++;
      await this.maybeCheckClock();
      const v = this.v;
      const r = await this.tick(v);
      ticks++;
      if (r) {
        last = r;
        await this.watch(r, v);
        await o.onTick?.(r, v);
        if (o.until?.(r, v)) return { ticks, last, stopped: "until", reloads };
      }
      if (o.maxTicks !== undefined && ticks >= o.maxTicks) return { ticks, last, stopped: "maxTicks", reloads };
      const busy = r !== undefined && (r.status === "ran" || r.status === "ended");
      await this.pause(busy ? (o.busyMs ?? 1_000) : (o.intervalMs ?? v.config.monitor.intervalSeconds * 1_000));
    }
  }

  /** One engine tick; a throw is alerted (once per distinct error) and the loop goes on: the invariants need it. */
  private async tick(v: V): Promise<TickResult | undefined> {
    try {
      const r = await v.engine.tick(this.goal);
      if (this.tickError) {
        this.tickError = undefined;
        await this.alert("info", "the engine ticks again");
      }
      return r;
    } catch (err) {
      // A drill's simulated kill (tests only: the daemon runs with no faults) is the process dying, not a failed tick.
      if (isKill(err)) throw err;
      const line = errorLine(err);
      this.o.log.error("daemon.tick", { error: line });
      if (line !== this.tickError) await this.alert("warn", `a tick failed: ${line}`);
      this.tickError = line;
      return undefined;
    }
  }

  /** Under goal emergency-only, any action is an alert: every plan the engine journaled during the tick. */
  private async watch(r: TickResult, v: V): Promise<void> {
    const fresh = v.journal.actions(EPISODE_KIND).flatMap((a) => a.steps).filter((e) => e.seq > this.lastSeq);
    this.lastSeq = Math.max(this.lastSeq, ...fresh.map((e) => e.seq));
    if (this.goal.kind !== "emergency-only") return;
    for (const e of fresh) {
      if (e.step !== "planned" && e.step !== "replanned") continue;
      const plan = e.data.plan as EpisodePlan;
      if (plan.steps.length === 0) continue;
      await this.alert("critical", `emergency-only: acting on ${plan.kind}${plan.cause ? ` (${plan.cause})` : ""} in episode ${e.id}: ${plan.reason} (steps: ${plan.steps.map((s) => s.kind).join(", ")}; tick ${r.status})`);
    }
  }

  /** Apply a requested reload if no episode is open and no transfer in flight; true when a new engine was built. */
  private async maybeReload(): Promise<boolean> {
    if (!this.reloadWanted) return false;
    const v = this.v!;
    const open = new EpisodeLog(v.journal).openIds();
    const inFlight = v.bridge.inFlight();
    if (open.length > 0 || inFlight.length > 0) {
      const why = open.length > 0 ? `episode ${open.join(", ")} is open` : `transfer ${inFlight.map((t) => t.id).join(", ")} is in flight`;
      if (why !== this.reloadWaiting) await this.alert("info", `SIGHUP: the config reload waits until ${why} (a config changes only between episodes)`);
      this.reloadWaiting = why;
      return false;
    }
    this.reloadWanted = false;
    this.reloadWaiting = undefined;
    if (!this.o.reload) {
      await this.alert("warn", "SIGHUP: this process cannot reload its config; restart it");
      return false;
    }
    let next: Config;
    try {
      next = this.o.reload();
    } catch (err) {
      await this.alert("warn", `SIGHUP: the config was not reloaded, the running one is kept: ${errorLine(err)}`);
      return false;
    }
    const changed = FIXED.filter((k) => JSON.stringify(next[k]) !== JSON.stringify(v.config[k]));
    if (changed.length > 0) {
      await this.alert("warn", `SIGHUP: the config was not reloaded: ${changed.join(", ")} changed, which needs a restart of lfa run (the running config is kept)`);
      return false;
    }
    const hash = configHash(next);
    if (hash === v.configHash) {
      await this.alert("info", `SIGHUP: the config is unchanged (${short(hash)})`);
      return false;
    }
    try {
      this.v = await this.o.build(next);
    } catch (err) {
      // The venue could not be built (a read failed): the running engine stays, and the reload is tried again.
      this.reloadWanted = true;
      await this.alert("warn", `SIGHUP: the engine could not be built on the new config, the running one is kept (retried next tick): ${errorLine(err)}`);
      return false;
    }
    this.o.log.info("daemon.reload", { from: v.configHash, to: hash });
    await this.alert("info", `SIGHUP: config reloaded (${short(v.configHash)} → ${short(hash)}); the next episode plans under it`);
    return true;
  }

  private async maybeCheckClock(): Promise<void> {
    const o = this.o;
    if (this.now() - this.lastClock < (o.clockCheckMs ?? CLOCK_CHECK_MS)) return;
    this.lastClock = this.now();
    const s = await checkSkew(this.v!.hl, o.clockSamples);
    o.log.info("daemon.clock", { ok: s.ok, skewMs: s.skewMs, reason: s.reason });
    if (!s.ok) {
      if (s.reason !== this.clockOff) await this.alert(s.critical ? "critical" : "warn", `clock: ${s.reason}`);
      this.clockOff = s.reason;
    } else if (this.clockOff) {
      this.clockOff = undefined;
      await this.alert("info", `clock: back within bounds (${s.skewMs} ms ahead of Hyperliquid's)`);
    }
  }

  /** Sleep, cut short by stop(). */
  private async pause(ms: number): Promise<void> {
    if (this.stopping) return;
    await Promise.race([this.sleep(ms), new Promise<void>((r) => (this.wake = r))]);
    this.wake = undefined;
  }

  private async alert(severity: "info" | "warn" | "critical", text: string): Promise<void> {
    try {
      await this.o.alerter.send(severity, text);
    } catch (err) {
      this.o.log.warn("daemon.alert", { error: errorLine(err) });
    }
  }
}

/** The journal's last entry number (the daemon alerts on what comes after it). */
export function lastSeq(journal: Journal): number {
  return journal.actions().reduce((m, a) => Math.max(m, a.steps.at(-1)!.seq), 0);
}
