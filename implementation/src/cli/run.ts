/**
 * `lfa run`: the daemon (SERVICE-PLAN P7b). The data directory's journal is held for as long as it runs (its single
 * writer: every other writer, `lfa start --execute` say, is refused meanwhile), and the engine is ticked with goal
 * `run` (planRebalance / planArrival: re-centres, relevers, arrivals, emergencies, the hedge) every
 * monitor.intervalSeconds, or with `--emergency-only` goal `emergency-only` (invariants only: emergencies and the hedge
 * restore, never a re-centre or relever; any action alerted critical). The loop is src/daemon/daemon.ts.
 *
 * The signal handlers come first (daemon/signals.ts: a SIGHUP during the start-up is kept for the daemon, never the
 * default action that ends the process). Then, before any network read: LFA_FAULTS, --drill, --overlay (and
 * LFA_OVERLAY) and acceptance's child flags refused (daemon/refuse.ts, again once the data directory's .env is loaded),
 * and daemon/startup.ts preflight: mode live, the keys, the chain's RPC, the wallet's binding, P6's start-up, the
 * journal held. Then the Hyperliquid signer acts for HL_ACCOUNT_ADDRESS (a read); this is the strategy wallet's data
 * directory (claimLive); the journal's lock; the recorded executor verified; the clock within bounds against
 * Hyperliquid's (daemon/clock.ts). It is wired as the one-shot commands are: engineVenue(ctx, liveVenue(ctx, signer,
 * { executor }), { journal }) (cli/engine-venue.ts), with no faults; the engine's alerts deduplicated, the daemon's
 * once per change of state (monitor/alerts.ts: Telegram when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set, else the
 * log and stdout). At start it alerts when Hyperliquid's free USDC puts the counted equity past capital.maxEquityUsd.
 *
 * Every exit but a clean stop is alerted critical, throttled across systemd's restarts (startup.ts RestartAlerts).
 *
 * Signals: SIGHUP reloads the config (config/local.json and LFA_CONFIG) between episodes only; SIGTERM or SIGINT stop it
 * once the tick under way is done (a second one exits at once: the journal holds what was under way, and the next start
 * resumes it by its keys; before the daemon runs, at once: nothing was sent). Exit codes: 0 stopped, 78 refused until
 * the operator changes something (systemd's RestartPreventExitStatus), 75 refused for now (the journal held, the
 * clock), 1 any other failure.
 *
 *   lfa run                  # deploy/systemd/lfa.service runs this
 *   lfa run --emergency-only # watch the position: act only on emergencies and the hedge
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { zeroAddress, type Address } from "viem";
import { errorLine, redactUrls } from "../chain/rpc.ts";
import { dataDir, existingDataDir, takeDataDirFlag } from "../config/data-dir.ts";
import { loadConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { Daemon, type DaemonOptions } from "../daemon/daemon.ts";
import { journalHolder } from "../daemon/lock.ts";
import { EX_CONFIG, EX_TEMPFAIL, Refusal, refuseDaemonInputs } from "../daemon/refuse.ts";
import { routeSignals } from "../daemon/signals.ts";
import { readThresholdProfile, thresholdDelay, ThresholdActivation } from "../daemon/thresholds.ts";
import { readThresholdSequence, ThresholdSequenceController, advanceThresholdSequence, type SequenceDocument } from "../daemon/threshold-sequence.ts";
import { capAlertText, capExcessUsd, exitCodeOf, failureKey, isAcceptanceWatcher, preflight, RestartAlerts, restartAlertsFile, restartNote } from "../daemon/startup.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { configHash, NO_FAULTS, type Goal, type TickResult } from "../engine/types.ts";
import { verifyExecutor } from "../executor/executor.ts";
import { createLogger } from "../log/logger.ts";
import { createAlerter, telegramFromEnv, type Alerter } from "../monitor/alerts.ts";
import type { Journal } from "../state/journal.ts";
import { openContext } from "./context.ts";
import { engineJournal } from "./engine-command.ts";
import { daemonJournalReporter } from "./engine-report.ts";
import { engineVenue, type EngineVenue } from "./engine-venue.ts";
import { claimLive, liveTrader, liveVenue } from "./venue.ts";

const signals = routeSignals(process, { exit: (code) => process.exit(code) });

/** What is known so far, for the alert on a failed exit. */
const known: { dir?: string; config?: Config; started?: boolean; alerts?: RestartAlerts } = {};

/** The throttled alerts, once the data directory is known (its .env read for Telegram), to its log and stdout. */
function restartAlerts(): RestartAlerts | undefined {
  if (known.alerts || !known.dir) return known.alerts;
  const env = join(known.dir, ".env");
  try {
    // Loaded already unless the start failed before loadConfig; variables already set win, as there.
    if (!known.config && existsSync(env)) process.loadEnvFile(env);
  } catch {
    // unreadable: the alert reaches stdout only
  }
  const log = createLogger({ stdout: false, ...(known.config && { dir: join(known.dir, known.config.paths.logs) }) });
  known.alerts = new RestartAlerts(restartAlertsFile(known.dir, known.config), createAlerter(log, telegramFromEnv(process.env)));
  return known.alerts;
}

async function main(): Promise<void> {
  const dir = (known.dir = existingDataDir(dataDir()));
  refuseDaemonInputs(process.env, process.argv);
  let goal: Goal;
  let thresholds: string | undefined;
  let thresholdSha256: string | undefined;
  let delaySeconds = 0;
  let checkThresholds = false;
  let sequencePath: string | undefined, sequenceSha256: string | undefined;
  let checkSequence = false;
  let stopAfterSequence = false;
  try {
    const { values } = parseArgs({ options: {
      "emergency-only": { type: "boolean", default: false },
      thresholds: { type: "string" }, "threshold-after": { type: "string" },
      "threshold-sha256": { type: "string" },
      "check-thresholds": { type: "boolean", default: false },
      "threshold-sequence": { type: "string" }, "sequence-sha256": { type: "string" },
      "check-sequence": { type: "boolean", default: false },
      "stop-after-sequence": { type: "boolean", default: false },
    }, strict: true, allowPositionals: false });
    goal = values["emergency-only"] ? { kind: "emergency-only" } : { kind: "run" };
    thresholds = values.thresholds === undefined ? undefined : resolve(values.thresholds);
    thresholdSha256 = values["threshold-sha256"];
    if (thresholdSha256 !== undefined && (!thresholds || !/^[a-f0-9]{64}$/.test(thresholdSha256)))
      throw new Error("--threshold-sha256 requires --thresholds and a lowercase SHA-256 hash");
    delaySeconds = thresholdDelay(values["threshold-after"], thresholds !== undefined);
    checkThresholds = values["check-thresholds"];
    if (checkThresholds && !thresholds) throw new Error("--check-thresholds requires --thresholds");
    if (thresholds && goal.kind === "emergency-only") throw new Error("--thresholds cannot be combined with --emergency-only");
    sequencePath = values["threshold-sequence"] === undefined ? undefined : resolve(values["threshold-sequence"]);
    sequenceSha256 = values["sequence-sha256"];
    checkSequence = values["check-sequence"];
    stopAfterSequence = values["stop-after-sequence"];
    if (sequencePath && (thresholds || values["threshold-after"] !== undefined || checkThresholds || goal.kind === "emergency-only"))
      throw new Error("--threshold-sequence cannot be combined with a single profile or --emergency-only");
    if (sequenceSha256 !== undefined && (!sequencePath || !/^[a-f0-9]{64}$/.test(sequenceSha256))) throw new Error("--sequence-sha256 requires a sequence and a lowercase SHA-256 hash");
    if (checkSequence && !sequencePath) throw new Error("--check-sequence requires --threshold-sequence");
    if (stopAfterSequence && !sequencePath) throw new Error("--stop-after-sequence requires --threshold-sequence");
  } catch (err) {
    throw new Refusal(`lfa run: ${errorLine(err)}`);
  }
  let profileActive = delaySeconds === 0;
  const profileRecords = new Map<string, { sha256: string; active: boolean; profile: unknown; baselineHash: string; profileHash: string }>();
  let initialBase: Config | undefined;
  let initialProfile: ReturnType<typeof readThresholdProfile> | undefined;
  let sequenceDocument: SequenceDocument | undefined;
  let sequence: ThresholdSequenceController | undefined;
  const readConfig = () => {
    const loaded = loadConfig(dir);
    if (sequencePath) {
      const doc = readThresholdSequence(sequencePath, loaded.config, sequenceDocument?.sha256 ?? sequenceSha256);
      if (sequenceDocument && doc.baseHash !== sequenceDocument.baseHash) throw new Error("threshold sequence baseline changed during the run");
      sequenceDocument ??= doc;
      return { ...loaded, config: sequence?.reloadConfig ?? loaded.config };
    }
    if (!thresholds) return loaded;
    const p = readThresholdProfile(thresholds, loaded.config, thresholdSha256);
    initialBase ??= loaded.config;
    initialProfile ??= p;
    const config = profileActive ? p.config : loaded.config;
    profileRecords.set(configHash(config), { sha256: p.sha256, active: profileActive, profile: p.profile,
      baselineHash: configHash(loaded.config), profileHash: configHash(p.config) });
    return { ...loaded, config };
  };
  // From the files alone (no RPC, no Hyperliquid read): the config, the .env, and what only the operator can fix.
  let loaded: ReturnType<typeof loadConfig>;
  try {
    loaded = readConfig();
  } catch (err) {
    throw new Refusal(`lfa run: the config or the .env does not load: ${errorLine(err)}`);
  }
  known.config = loaded.config;
  if (checkSequence) {
    console.log(JSON.stringify({ kind: "lfa-threshold-sequence-check.v1", sendsTransactions: false,
      sequenceSha256: sequenceDocument!.sha256, sequence: sequenceDocument!.sequence, stopAfterSequence,
      effective: sequenceDocument!.configs.map(c => c.rebalance),
      note: "Configuration validation only; stages require actual outcomes, healthy settlement and full gaps. No duration guarantee." }));
    return;
  }
  if (checkThresholds) {
    const base = loadConfig(dir).config;
    const p = readThresholdProfile(thresholds!, base, thresholdSha256);
    console.log(JSON.stringify({ kind: "lfa-threshold-profile-check.v1", sendsTransactions: false,
      market: base.strategy.market, profileSha256: p.sha256, delaySeconds,
      baseline: base.rebalance, effective: p.config.rebalance,
      note: "Configuration validation only; no wallet, liquidity, execution or readiness check." }));
    return;
  }
  // Again with the data directory's .env loaded (loadConfig): LFA_FAULTS or LFA_OVERLAY set there is refused too.
  refuseDaemonInputs(process.env, process.argv);
  const { journalPath } = preflight({ dir, config: loaded.config, env: loaded.env });

  const ctx = await openContext(loaded);
  await liveTrader(ctx).checkSigner();
  const { signer } = await claimLive(ctx);
  let journal: Journal;
  try {
    journal = engineJournal(ctx);
  } catch (err) {
    // After preflight: another writer took it meanwhile (it clears once that one stops), else what preflight refuses.
    throw new Refusal(`lfa run: ${errorLine(err)}`, journalHolder(journalPath) !== undefined ? EX_TEMPFAIL : EX_CONFIG);
  }
  try {
    if (sequencePath) {
      sequence = new ThresholdSequenceController(journal, sequencePath, loaded.config, sequenceDocument!, (event, data) => {
        ctx.log.info(`threshold_sequence.${event}`, data);
        console.log(JSON.stringify(data));
      });
      ctx.config = sequence.config;
      ctx.market = ctx.config.markets[ctx.config.strategy.market]!;
      known.config = ctx.config;
    }
    const thresholdState = thresholds ? new ThresholdActivation(journal, thresholds, configHash(initialBase!), configHash(initialProfile!.config)) : undefined;
    if (thresholdState?.active && !profileActive) {
      profileActive = true;
      ctx.config = initialProfile!.config;
      ctx.market = ctx.config.markets[ctx.config.strategy.market]!;
      known.config = ctx.config;
      profileRecords.set(configHash(ctx.config), { sha256: initialProfile!.sha256, active: true, profile: initialProfile!.profile,
        baselineHash: configHash(initialBase!), profileHash: configHash(ctx.config) });
    }
    const state = ctx.store.load();
    const executor = state.executor as Address | undefined;
    if (executor) await verifyExecutor(ctx.chain.client, executor, signer.address);
    else console.log("No executor is recorded in this data directory: there is no position to rebalance (`lfa deploy --execute` records one, `lfa start --execute` opens the position).");
    const telegram = telegramFromEnv(ctx.env);
    // The daemon's own alerts as they are; Daemon gives the engine (build) this one deduplicated.
    const alerter: Alerter = createAlerter(ctx.log, telegram);
    const build: DaemonOptions<EngineVenue>["build"] = async (config, engineAlerter, phase) => {
      const c = { ...ctx, config, market: config.markets[config.strategy.market]! };
      const v = liveVenue(c, signer, { executor: executor ?? zeroAddress, ...(state.executorBlock !== undefined && { executorBlock: BigInt(state.executorBlock) }) });
      const ev = await engineVenue(c, v, { journal, config, faults: NO_FAULTS, alerter: engineAlerter, retryMarketRead: phase === "startup" });
      if (thresholds) {
        const record = { kind: "lfa-threshold-profile-applied.v1", configHash: ev.configHash,
          ...profileRecords.get(ev.configHash), effective: config.rebalance };
        ctx.log.info("threshold_profile.applied", record);
        console.log(JSON.stringify(record));
      }
      return ev;
    };

    // Progress from the journal (the lines the one-shot commands print), and each change of the tick's outcome.
    const report = daemonJournalReporter(journal);
    let said: string | undefined;
    const onTick = (r: TickResult) => {
      const line = `${r.status}${r.episode ? ` (${r.episode})` : ""}: ${r.reason}${r.safe.safe ? "" : ` [unsafe: ${r.safe.reasons.join("; ")}]`}`;
      if (line !== said) console.log(`${new Date().toISOString()} ${line}`);
      said = line;
    };

    const open = new EpisodeLog(journal).openIds();
    // The acceptance run's watcher, started and stopped around every child: its start and stop to the log only.
    const watcher = isAcceptanceWatcher(process.env);
    const notice = async (text: string, send: () => Promise<unknown>) => {
      if (!watcher) return send();
      console.log(`${new Date().toISOString()} ${text}`);
      ctx.log.info("notice", { text });
    };
    let activation: ReturnType<typeof setTimeout> | undefined;
    const onStart = async (ev: EngineVenue) => {
      sequence?.start();
      if (sequence?.requested) daemon.requestReload();
      known.started = true;
      const text =
        `lfa run started (pid ${process.pid}): goal ${goal.kind}, wallet ${signer.address}, config ${ev.configHash.slice(0, 12)}, data directory ${ctx.dataDir}, alerts ${telegram ? "to Telegram" : "to the log and stdout only"}${watcher ? " (the acceptance run's watcher: its start and stop to the log only)" : ""}` +
        (open.length > 0 ? `; resuming episode ${open.join(", ")}` : "");
      await notice(text, async () => restartAlerts()?.send("info", "started", text));
      await capAlert(ev);
      const remainingMs = thresholdState?.arm(delaySeconds, Date.now());
      if (thresholds && !profileActive && remainingMs !== undefined) {
        activation = setTimeout(() => {
          profileActive = true;
          ctx.log.info("threshold_profile.requested", { delaySeconds, path: thresholds });
          console.log(`Threshold profile requested after ${delaySeconds}s; waiting for the ordinary config-reload boundary.`);
          daemon.requestReload();
        }, remainingMs);
        activation.unref();
      }
    };
    const beforeTick = (ev: EngineVenue) => {
      if (sequence) {
        try { readConfig(); } catch { sequence.fail("sequence-file-or-baseline-changed"); }
        sequence.beforeTick(ev.configHash);
      }
      if (!thresholdState) return;
      const record = profileRecords.get(ev.configHash);
      if (!record) throw new Error("threshold profile has no validated configuration record");
      thresholdState.applied(record.active, record.baselineHash, record.profileHash);
    };
    const daemon = new Daemon({ goal, build, config: ctx.config, reload: () => readConfig().config, alerter, log: ctx.log, onTick, onStart, beforeTick,
      tickFinished: async (outcome, ev) => {
        try {
          if (sequence && await advanceThresholdSequence(sequence, outcome, ev)) daemon.requestReload();
        } finally {
          // A failed tick or stage can still have written receipts before the failure.
          await report(ev).catch(err => ctx.log.warn("daemon.journal-report", { error: errorLine(err) }));
        }
      },
    });
    signals.attach(daemon);

    let r;
    let stoppedAfterStages = false;
    try {
      r = await daemon.run(stopAfterSequence ? () => sequence!.complete : undefined);
      stoppedAfterStages = r.stopped === "until";
    }
    finally {
      if (activation) clearTimeout(activation);
      if (sequence) {
        const summary = { ...sequence.finish(), ...(stoppedAfterStages && { stopReason: "sequence_processed" }) };
        ctx.log.info("threshold_sequence.summary", summary);
        console.log(JSON.stringify(summary));
      }
    }
    if (sequence && sequence.summary().status !== "complete") throw new Error("threshold sequence coverage incomplete; inspect its stage summary before another run");
    const stopped = `lfa run stopped (${stoppedAfterStages ? "sequence processed" : daemon.stopped ?? r.stopped}) after ${r.ticks} tick(s)${r.reloads > 0 ? `, ${r.reloads} config reload(s)` : ""}`;
    await notice(stopped, () => alerter.send("info", stopped));
    restartAlerts()?.forget("started");
  } finally {
    journal.close();
  }
}

/** At start: Hyperliquid's free USDC counted past capital.maxEquityUsd (startup.ts capExcessUsd) is alerted (once per 30 min across restarts). */
async function capAlert(ev: EngineVenue): Promise<void> {
  const cap = ev.config.capital.maxEquityUsd;
  if (cap === undefined) return;
  try {
    const p = (await ev.readRaw({ staged: NO_STAGED })).policy;
    const over = capExcessUsd(p, cap);
    if (over > 1) await restartAlerts()?.send("critical", "cap", capAlertText(cap, over, p.freeMargin));
  } catch (err) {
    console.log(`(the cap check at start could not read the position: ${errorLine(err)})`);
  }
}

// Not runCli: a refusal exits with its own code (systemd tells a refusal to restart from a failure to retry).
const start = async () => {
  takeDataDirFlag();
  await main();
};
start().then(
  () => process.exit(0),
  async (err: unknown) => {
    const code = exitCodeOf(err);
    const message = redactUrls(err instanceof Error ? err.message : String(err));
    console.error(message);
    try {
      const next = process.env.LFA_PILOT_PHASE === "run" ? "returning control to the funded pilot" : restartNote(code);
      await restartAlerts()?.send("critical", failureKey(err, code), `lfa run ${known.started ? "stopped on an error" : "could not start"} (exit ${code}: ${next}): ${message}`);
    } catch (e) {
      console.error(`(the alert could not be sent: ${errorLine(e)})`);
    }
    process.exit(code);
  },
);
