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
import { join } from "node:path";
import { parseArgs } from "node:util";
import { zeroAddress, type Address } from "viem";
import { errorLine, redactUrls } from "../chain/rpc.ts";
import { dataDir, existingDataDir, takeDataDirFlag } from "../config/data-dir.ts";
import { loadConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { Daemon } from "../daemon/daemon.ts";
import { journalHolder } from "../daemon/lock.ts";
import { EX_CONFIG, EX_TEMPFAIL, Refusal, refuseDaemonInputs } from "../daemon/refuse.ts";
import { routeSignals } from "../daemon/signals.ts";
import { capAlertText, capExcessUsd, exitCodeOf, failureKey, isAcceptanceWatcher, preflight, RestartAlerts, restartAlertsFile, restartNote } from "../daemon/startup.ts";
import { EpisodeLog, NO_STAGED } from "../engine/episode.ts";
import { NO_FAULTS, type Goal, type TickResult } from "../engine/types.ts";
import { verifyExecutor } from "../executor/executor.ts";
import { createLogger } from "../log/logger.ts";
import { createAlerter, telegramFromEnv, type Alerter } from "../monitor/alerts.ts";
import type { Journal } from "../state/journal.ts";
import { openContext } from "./context.ts";
import { engineJournal } from "./engine-command.ts";
import { journalReporter } from "./engine-report.ts";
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
  try {
    const { values } = parseArgs({ options: { "emergency-only": { type: "boolean", default: false } }, strict: true, allowPositionals: false });
    goal = values["emergency-only"] ? { kind: "emergency-only" } : { kind: "run" };
  } catch (err) {
    throw new Refusal(`lfa run: ${errorLine(err)} (it takes --emergency-only and --data-dir)`);
  }
  // From the files alone (no RPC, no Hyperliquid read): the config, the .env, and what only the operator can fix.
  let loaded: ReturnType<typeof loadConfig>;
  try {
    loaded = loadConfig(dir);
  } catch (err) {
    throw new Refusal(`lfa run: the config or the .env does not load: ${errorLine(err)}`);
  }
  known.config = loaded.config;
  // Again with the data directory's .env loaded (loadConfig): LFA_FAULTS or LFA_OVERLAY set there is refused too.
  refuseDaemonInputs(process.env, process.argv);
  const { journalPath } = preflight({ dir, config: loaded.config, env: loaded.env });

  const ctx = await openContext();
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
    const state = ctx.store.load();
    const executor = state.executor as Address | undefined;
    if (executor) await verifyExecutor(ctx.chain.client, executor, signer.address);
    else console.log("No executor is recorded in this data directory: there is no position to rebalance (`lfa deploy --execute` records one, `lfa start --execute` opens the position).");
    const telegram = telegramFromEnv(ctx.env);
    // The daemon's own alerts as they are; Daemon gives the engine (build) this one deduplicated.
    const alerter: Alerter = createAlerter(ctx.log, telegram);
    const build = async (config: Config, engineAlerter: Alerter): Promise<EngineVenue> => {
      const c = { ...ctx, config, market: config.markets[config.strategy.market]! };
      const v = liveVenue(c, signer, { executor: executor ?? zeroAddress, ...(state.executorBlock !== undefined && { executorBlock: BigInt(state.executorBlock) }) });
      return engineVenue(c, v, { journal, config, faults: NO_FAULTS, alerter: engineAlerter });
    };

    // Progress from the journal (the lines the one-shot commands print), and each change of the tick's outcome.
    let reporter: { ev: EngineVenue; r: ReturnType<typeof journalReporter> } | undefined;
    let said: string | undefined;
    const onTick = async (r: TickResult, ev: EngineVenue) => {
      if (reporter?.ev !== ev) reporter = { ev, r: journalReporter({ ...ctx, config: ev.config }, ev) };
      await reporter.r.afterTick(r);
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
    const onStart = async (ev: EngineVenue) => {
      known.started = true;
      const text =
        `lfa run started (pid ${process.pid}): goal ${goal.kind}, wallet ${signer.address}, config ${ev.configHash.slice(0, 12)}, data directory ${ctx.dataDir}, alerts ${telegram ? "to Telegram" : "to the log and stdout only"}${watcher ? " (the acceptance run's watcher: its start and stop to the log only)" : ""}` +
        (open.length > 0 ? `; resuming episode ${open.join(", ")}` : "");
      await notice(text, async () => restartAlerts()?.send("info", "started", text));
      await capAlert(ev);
    };
    const daemon = new Daemon({ goal, build, config: ctx.config, reload: () => loadConfig(ctx.dataDir).config, alerter, log: ctx.log, onTick, onStart });
    signals.attach(daemon);

    const r = await daemon.run();
    const stopped = `lfa run stopped (${daemon.stopped ?? r.stopped}) after ${r.ticks} tick(s)${r.reloads > 0 ? `, ${r.reloads} config reload(s)` : ""}`;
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
      await restartAlerts()?.send("critical", failureKey(err, code), `lfa run ${known.started ? "stopped on an error" : "could not start"} (exit ${code}: ${restartNote(code)}): ${message}`);
    } catch (e) {
      console.error(`(the alert could not be sent: ${errorLine(e)})`);
    }
    process.exit(code);
  },
);
