/**
 * The daemon's loop (SERVICE-PLAN P7b, `lfa run`): one engine, ticked with goal `run` (or `emergency-only`) every
 * monitor interval, as the process's single writer of the journal. What it adds to the engine:
 *
 * - **Alerts** through monitor/alerts.ts (Telegram when configured, else the log and stdout): the engine's own on
 *   every plan, recovery, halt and abort, deduplicated (the engine re-asserts a lasting condition every tick: `build`
 *   gets the alerter to give it, dedupeAlerts over the daemon's); the daemon's own once per change of state, never
 *   deduplicated (a condition that clears and comes back is told again): under goal emergency-only, a critical one
 *   for any action at all (an emergency or a hedge restore planned: an operator watching the position must know it
 *   moved); a tick that throws, and the next that does not; the clock; SIGHUP's outcome.
 * - **SIGHUP** (requestReload) reloads the config only between episodes: while an episode is open, or a transfer is in
 *   flight, it waits (the open episode would otherwise run under another config hash, which the engine aborts to
 *   `local`). A config that does not parse, or that changes the mode, the strategy, the paths, the traded market's
 *   definition (all of it but its `rebalance`) or its chain, is refused with an alert, and the running one kept: the
 *   venue's chain client and lending market were built for the start-up's. A reload builds the engine anew on the
 *   venue (`build`), on the same journal.
 * - **The clock** against Hyperliquid's (clock.ts): measured before the first tick (refused to start when off: a
 *   Refusal keyed by the bound, which lfa run alerts once per condition across restarts) and every clockCheckMs in
 *   the background, the loop never waiting on it (alerted once per bound violated while off, and once when back).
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
import { rethrowSubmissionDenial, submissionDenial } from "../exec/admission.ts";
import { configHash, EPISODE_KIND, type Engine, type EpisodePlan, type Goal, type TickResult } from "../engine/types.ts";
import type { Logger } from "../log/logger.ts";
import { ALERT_REPEAT_MS, dedupeAlerts, type Alerter } from "../monitor/alerts.ts";
import type { KeyedHyperliquid } from "../perp/keyed.ts";
import type { Journal } from "../state/journal.ts";
import { CLOCK_CHECK_MS, checkSkew, type SkewVerdict } from "./clock.ts";
import { daemonGoal, EX_TEMPFAIL, Refusal } from "./refuse.ts";
import { withoutNumbers } from "./startup.ts";
import { sleep } from "../time.ts";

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
  /**
   * The engine on the venue for a config: at start-up, and on each reload (on the same journal). `alerter` is the one
   * to give the engine: the daemon's, deduplicated (the same for every build, so a reload keeps what was sent).
   */
  build: (config: Config, alerter: Alerter, phase: "startup" | "reload") => Promise<V>;
  /** The start-up config. */
  config: Config;
  /** SIGHUP: the config as the data directory has it now; throws when it does not load. Without it a reload is refused. */
  reload?: () => Config;
  /** The daemon's own alerts, as they are (each sent once per change of state); the engine's go through dedupeAlerts. */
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
  /** Awaited before entering the engine. A rejection terminates the loop; stop during this await skips the engine. */
  beforeTick?: (v: V) => void | Promise<void>;
  /** Always awaited after a control attempt, including refusal/failure. A returned result alone does not prove freshness or safety. */
  tickFinished?: (outcome: { attempted: boolean; result: TickResult | null }, v: V) => void | Promise<void>;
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

/**
 * What a reload must not change: the process trades one market, in one mode, from one data directory's files, on the
 * venue built at start-up (its chain client, lending market and Hyperliquid coin are the start-up market's). Of the
 * traded market only its `rebalance` (triggers, gaps, targets) may change.
 */
export function fixedParts(c: Config): Record<string, unknown> {
  const m = c.markets[c.strategy.market];
  const market = m && { ...m, rebalance: undefined };
  return { mode: c.mode, strategy: c.strategy, paths: c.paths, market, chain: m && c.chains[m.chain] };
}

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
  private clockOff?: SkewVerdict["bound"];
  /** The running clock check, when one is under way (at most one). */
  private clockRun?: Promise<void>;
  private lastSeq = 0;
  /**
   * While ticks fail: the condition last told (the error without its numbers: withoutNumbers), when it was told, since
   * when ticks have failed, and whether that was told as critical (past engine.maxUnhedgedSeconds).
   */
  private failing?: { key: string; toldAt: number; since: number; critical: boolean };
  /** What `build` gives the engine: the daemon's alerter, deduplicated. */
  private readonly engineAlerter: Alerter;
  private readonly beforeTick: DaemonOptions<V>["beforeTick"];
  private readonly tickFinished: DaemonOptions<V>["tickFinished"];

  constructor(private readonly o: DaemonOptions<V>) {
    this.goal = daemonGoal(o.goal);
    this.beforeTick = o.beforeTick?.bind(o);
    this.tickFinished = o.tickFinished?.bind(o);
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? sleep;
    this.engineAlerter = dedupeAlerts(o.alerter, { now: this.now, log: o.log });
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
  async run(stagesProcessed?: () => boolean): Promise<DaemonResult> {
    const o = this.o;
    // A finite caller can resume a terminal journal without running another financial tick.
    if (stagesProcessed?.()) return { ticks: 0, stopped: "until", reloads: 0 };
    this.v = await o.build(o.config, this.engineAlerter, "startup");
    const first = await checkSkew(this.v.hl, o.clockSamples);
    // Not alerted here: lfa run alerts every refusal to start, once per condition across systemd's restarts.
    if (!first.ok) throw new Refusal(`refusing to start: ${first.reason}`, EX_TEMPFAIL, `clock:${first.bound}`);
    this.lastClock = this.now();
    this.lastSeq = lastSeq(this.v.journal);
    o.log.info("daemon.start", { goal: this.goal.kind, configHash: this.v.configHash, skewMs: first.skewMs });
    await o.onStart?.(this.v);
    try {
      return await this.loop(stagesProcessed);
    } finally {
      // A clock check under way finishes before run() returns; alert delivery is independent.
      await this.clockRun;
    }
  }

  private async loop(stagesProcessed?: () => boolean): Promise<DaemonResult> {
    const o = this.o;
    let ticks = 0;
    let reloads = 0;
    let last: TickResult | undefined;
    for (;;) {
      if (this.stopping) return { ticks, last, stopped: "signal", reloads };
      if (await this.maybeReload()) reloads++;
      this.maybeCheckClock();
      const v = this.v!;
      const { attempted, result: r } = await this.controlledTick(v);
      if (attempted) ticks++;
      if (r) {
        last = r;
        await this.watch(r, v);
        await o.onTick?.(r, v);
      }
      if (this.stopping) return { ticks, last, stopped: "signal", reloads };
      if (stagesProcessed?.() || (r && o.until?.(r, v))) return { ticks, last, stopped: "until", reloads };
      if (o.maxTicks !== undefined && ticks >= o.maxTicks) return { ticks, last, stopped: "maxTicks", reloads };
      const busy = r !== undefined && (r.status === "ran" || r.status === "ended");
      await this.pause(busy ? (o.busyMs ?? 1_000) : (o.intervalMs ?? v.config.monitor.intervalSeconds * 1_000));
    }
  }

  /** Lifecycle hooks surround the real engine call, rather than only its successful onTick report. */
  private async controlledTick(v: V): Promise<{ attempted: boolean; result?: TickResult }> {
    let attempted = false, result: TickResult | undefined, failed = false, failure: unknown;
    try {
      const returned = await this.beforeTick?.(v);
      if (returned !== undefined) throw new Error("daemon:before-tick-must-return-void");
      if (this.stopping) return { attempted: false };
      attempted = true;
      result = await this.tick(v);
      return { attempted, result };
    } catch (error) { failed = true; failure = error; throw error; }
    finally {
      try {
        // Detach the result so a lifecycle/report callback cannot rewrite the daemon's own outcome.
        const returned = await this.tickFinished?.({ attempted, result: result ? structuredClone(result) : null }, v);
        if (returned !== undefined) throw new Error("daemon:tick-finished-must-return-void");
      } catch (error) {
        if (failed) throw new AggregateError([failure, error], "daemon:tick-control-and-finalization-failed",
          { cause: submissionDenial(failure) ?? submissionDenial(error) ?? failure });
        throw error;
      }
    }
  }

  /**
   * One engine tick; a throw is alerted and the loop goes on: the invariants need it. While ticks fail no emergency or
   * hedge restore runs, so the failure is told as a lasting condition: once per condition (the same error whose numbers
   * change, a StaleReadError's block, is the same condition), again every ALERT_REPEAT_MS while it lasts, and critical
   * once ticks have failed for engine.maxUnhedgedSeconds.
   */
  private async tick(v: V): Promise<TickResult | undefined> {
    try {
      const r = await v.engine.tick(this.goal);
      if (this.failing) {
        const lasted = Math.round((this.now() - this.failing.since) / 1000);
        this.failing = undefined;
        void this.alert("info", `the engine ticks again (ticks failed for ${lasted} s)`);
      }
      return r;
    } catch (err) {
      // A drill's simulated kill (tests only: the daemon runs with no faults) is the process dying, not a failed tick.
      rethrowSubmissionDenial(err);
      if (isKill(err)) throw err;
      const line = errorLine(err);
      this.o.log.error("daemon.tick", { error: line });
      const now = this.now();
      const key = withoutNumbers(line);
      const f = this.failing;
      const since = f?.since ?? now;
      const limit = v.config.engine.maxUnhedgedSeconds;
      const critical = now - since >= limit * 1000;
      if (!f || f.key !== key || critical !== f.critical || now - f.toldAt >= ALERT_REPEAT_MS) {
        const lasted = Math.round((now - since) / 1000);
        const text = critical
          ? `ticks have failed for ${lasted} s (over engine.maxUnhedgedSeconds, ${limit} s): no emergency or hedge restore runs until one succeeds: ${line}`
          : f?.key === key
            ? `ticks have failed for ${lasted} s: ${line}`
            : `a tick failed: ${line}`;
        void this.alert(critical ? "critical" : "warn", text);
        this.failing = { key, toldAt: now, since, critical };
      }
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
      void this.alert("critical", `emergency-only: acting on ${plan.kind}${plan.cause ? ` (${plan.cause})` : ""} in episode ${e.id}: ${plan.reason} (steps: ${plan.steps.map((s) => s.kind).join(", ")}; tick ${r.status})`);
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
      if (why !== this.reloadWaiting) void this.alert("info", `SIGHUP: the config reload waits until ${why} (a config changes only between episodes)`);
      this.reloadWaiting = why;
      return false;
    }
    this.reloadWanted = false;
    this.reloadWaiting = undefined;
    if (!this.o.reload) {
      void this.alert("warn", "SIGHUP: this process cannot reload its config; restart it");
      return false;
    }
    let next: Config;
    try {
      next = this.o.reload();
    } catch (err) {
      rethrowSubmissionDenial(err);
      void this.alert("warn", `SIGHUP: the config was not reloaded, the running one is kept: ${errorLine(err)}`);
      return false;
    }
    const [was, now] = [fixedParts(v.config), fixedParts(next)];
    const changed = Object.keys(was).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(was[k]));
    if (changed.length > 0) {
      const names: Record<string, string> = { market: `the market's definition (markets.${v.config.strategy.market} beyond its rebalance)`, chain: "its chain" };
      void this.alert("warn", `SIGHUP: the config was not reloaded: ${changed.map((k) => names[k] ?? k).join(", ")} changed, which needs a restart of lfa run (the running config is kept)`);
      return false;
    }
    const hash = configHash(next);
    if (hash === v.configHash) {
      void this.alert("info", `SIGHUP: the config is unchanged (${short(hash)})`);
      return false;
    }
    try {
      this.v = await this.o.build(next, this.engineAlerter, "reload");
    } catch (err) {
      // The venue could not be built (a read failed): the running engine stays, and the reload is tried again.
      rethrowSubmissionDenial(err);
      this.reloadWanted = true;
      void this.alert("warn", `SIGHUP: the engine could not be built on the new config, the running one is kept (retried next tick): ${errorLine(err)}`);
      return false;
    }
    this.o.log.info("daemon.reload", { from: v.configHash, to: hash });
    void this.alert("info", `SIGHUP: config reloaded (${short(v.configHash)} → ${short(hash)}); the next episode plans under it`);
    return true;
  }

  /**
   * Every clockCheckMs, a measurement in the background (up to SKEW_SAMPLES Hyperliquid requests of up to 10 s each):
   * the loop never waits on it, so a tick that would act on an emergency is not delayed. One at a time.
   */
  private maybeCheckClock(): void {
    if (this.clockRun || this.now() - this.lastClock < (this.o.clockCheckMs ?? CLOCK_CHECK_MS)) return;
    this.lastClock = this.now();
    this.clockRun = this.checkClock()
      .catch((err: unknown) => this.o.log.warn("daemon.clock", { error: errorLine(err) }))
      .finally(() => (this.clockRun = undefined));
  }

  /** Measure, and alert on a change of the bound violated (not of the value: 2.3 s, then 2.4 s ahead is one condition). */
  private async checkClock(): Promise<void> {
    const s = await checkSkew(this.v!.hl, this.o.clockSamples);
    this.o.log.info("daemon.clock", { ok: s.ok, skewMs: s.skewMs, reason: s.reason });
    if (!s.ok) {
      if (s.bound !== this.clockOff) void this.alert(s.critical ? "critical" : "warn", `clock: ${s.reason}`);
      this.clockOff = s.bound;
    } else if (this.clockOff) {
      this.clockOff = undefined;
      void this.alert("info", `clock: back within bounds (${s.skewMs} ms ahead of Hyperliquid's)`);
    }
  }

  /** Sleep, cut short by stop(). */
  private async pause(ms: number): Promise<void> {
    if (this.stopping) return;
    await Promise.race([this.sleep(ms), new Promise<void>((r) => (this.wake = r))]);
    this.wake = undefined;
  }

  /** Notification delivery never holds the tick loop, clock checks or configuration reloads. */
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
